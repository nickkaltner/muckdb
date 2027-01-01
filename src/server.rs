//! The daemon's HTTP + WebSocket server, its database-introspection API, mDNS
//! advertisement, and the file watcher that pushes live updates to browsers.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::mpsc;
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::Duration;

use anyhow::{Context, Result};
use axum::Json;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRef, Query, State};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Router, http::StatusCode, http::header};
use notify::event::ModifyKind;
use notify::{EventKind, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{Semaphore, broadcast};

use crate::facade;
use crate::{identity, introspect, paths, session, store, update};

const PREVIEW_LIMIT: u32 = 25;
const HISTORY_TRIM_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const WATCH_BATCH_INTERVAL: Duration = Duration::from_millis(120);
const DATABASE_WORKERS: usize = 4;
const DATABASE_QUEUE_CAPACITY: usize = 64;

#[derive(Clone)]
struct AppState {
    tx: broadcast::Sender<String>,
    update: Arc<RwLock<update::Status>>,
    database: DatabaseExecutor,
    identity: identity::Identity,
    database_refreshes: Arc<Mutex<DatabaseRefreshes>>,
}

/// Shared budget for blocking database work initiated by HTTP requests.
#[derive(Clone)]
struct DatabaseExecutor {
    workers: Arc<Semaphore>,
    admitted: Arc<Semaphore>,
}

#[derive(Debug)]
enum DatabaseWorkError {
    Busy,
    Failed(anyhow::Error),
}

impl IntoResponse for DatabaseWorkError {
    fn into_response(self) -> Response {
        match self {
            Self::Busy => (
                StatusCode::SERVICE_UNAVAILABLE,
                [(header::RETRY_AFTER, "1")],
                Json(json!({ "error": "database work queue is full; retry shortly" })),
            )
                .into_response(),
            Self::Failed(error) => error_json(&error),
        }
    }
}

impl FromRef<AppState> for DatabaseExecutor {
    fn from_ref(state: &AppState) -> Self {
        state.database.clone()
    }
}

impl DatabaseExecutor {
    fn new(workers: usize, queue_capacity: usize) -> Self {
        Self {
            workers: Arc::new(Semaphore::new(workers)),
            admitted: Arc::new(Semaphore::new(workers + queue_capacity)),
        }
    }

    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T, DatabaseWorkError> {
        let admission = self
            .admitted
            .clone()
            .try_acquire_owned()
            .map_err(|_| DatabaseWorkError::Busy)?;
        let worker = self
            .workers
            .clone()
            .acquire_owned()
            .await
            .context("database worker is unavailable")
            .map_err(DatabaseWorkError::Failed)?;
        // Keep both permits with the blocking job. Disconnecting a client
        // frees a queued request, but cannot free a worker that's still running.
        tokio::task::spawn_blocking(move || {
            let (_admission, _worker) = (admission, worker);
            work()
        })
        .await
        .context("database task failed")
        .and_then(|result| result)
        .map_err(DatabaseWorkError::Failed)
    }

    async fn json<T: Serialize + Send + 'static>(
        &self,
        work: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Response {
        match self.run(work).await {
            Ok(value) => Json(value).into_response(),
            Err(error) => error.into_response(),
        }
    }
}

#[derive(Default)]
struct DatabaseRefreshes {
    revisions: BTreeMap<String, u64>,
    recent: HashSet<(String, u64)>,
    order: VecDeque<(String, u64)>,
}

impl DatabaseRefreshes {
    fn record(&mut self, db: String, invocation: u64) -> bool {
        let key = (db.clone(), invocation);
        if !self.recent.insert(key.clone()) {
            return false;
        }
        self.order.push_back(key);
        if self.order.len() > 1024 {
            self.recent.remove(&self.order.pop_front().unwrap());
        }
        *self.revisions.entry(db).or_default() += 1;
        true
    }
}

/// Entry point for the daemon: start mDNS, the file watcher, and the server.
pub async fn run() -> Result<()> {
    // Bound the ledger before the first browser snapshot, then repeat daily in
    // the background for daemons that stay up continuously.
    let expired = store::trim_history(store::now_millis()).context("trimming ledger history")?;
    if expired > 0 {
        eprintln!("muckdb: trimmed {expired} expired ledger records on startup");
    }

    let (tx, _rx) = broadcast::channel::<String>(64);
    let update = Arc::new(RwLock::new(update::cached_status()?));

    let _mdns = match register_mdns() {
        Ok(handle) => Some(handle),
        Err(e) => {
            eprintln!("muckdb: mDNS advertisement failed (continuing): {e:#}");
            None
        }
    };

    let state = AppState {
        tx,
        update,
        database: DatabaseExecutor::new(DATABASE_WORKERS, DATABASE_QUEUE_CAPACITY),
        identity: identity::current(facade::resolved_port())?,
        database_refreshes: Arc::new(Mutex::new(DatabaseRefreshes::default())),
    };
    spawn_watcher(state.clone())?;
    spawn_update_checker(state.clone());
    spawn_history_trimmer();

    let app = Router::new()
        .route("/", get(index))
        .route("/api/version", get(api_version))
        .route("/api/status", get(api_status))
        .route("/api/state", get(api_state))
        .route("/api/databases", get(api_databases))
        .route("/api/database/refresh", post(api_database_refresh))
        .route("/api/tables", get(api_tables))
        .route("/api/preview", get(api_preview))
        .route("/api/stats", get(api_stats))
        .route("/api/predict", get(api_predict))
        .route("/api/junk", get(api_junk))
        .route("/api/facets", get(api_facets))
        .route("/api/facet-values", get(api_facet_values))
        .route("/api/export", get(api_export))
        .route("/api/schema", get(api_schema))
        .route("/api/formats", get(api_formats))
        .route("/api/editor-schema", get(api_editor_schema))
        .route("/api/query", get(api_query))
        .route("/api/image", get(api_image))
        .route("/api/query/export", get(api_query_export))
        .route("/api/view", post(api_save_view))
        .route("/api/sessions", get(api_sessions))
        .route("/api/session", get(api_session))
        .route("/api/session/export", get(api_session_export))
        .route("/api/session/mermaid", post(api_session_mermaid))
        .route("/api/session/todo", post(api_session_todo))
        .route("/api/session/settings", post(api_session_settings))
        .route("/api/session/presentation", post(api_session_presentation))
        .route("/api/session/move", post(api_session_move))
        // Axum's default body limit is 2 MB — far too small for archives that
        // carry full database snapshots.
        .route(
            "/api/session/import",
            post(api_session_import)
                .layer(axum::extract::DefaultBodyLimit::max(4 * 1024 * 1024 * 1024)),
        )
        .route("/api/shot", get(api_shot))
        .route("/api/session/rm", post(api_session_rm))
        .route("/api/forget", post(api_forget))
        .route("/api/trash", post(api_trash))
        .route("/api/activity", post(api_activity))
        .route("/chart.js", get(chart_js))
        .route("/mermaid.js", get(mermaid_js))
        .route("/chart-adapter.js", get(chart_adapter_js))
        .route("/html2canvas.js", get(html2canvas_js))
        .route("/timeline-route.js", get(timeline_route_js))
        .route("/sql-formatter.js", get(sql_formatter_js))
        .route("/web-tree-sitter.js", get(web_tree_sitter_js))
        .route("/web-tree-sitter.wasm", get(web_tree_sitter_wasm))
        .route("/tree-sitter-sql.wasm", get(tree_sitter_sql_wasm))
        .route("/favicon.ico", get(favicon_ico))
        .route("/favicon.svg", get(favicon_svg))
        .route("/worldmap.svg", get(worldmap_svg))
        .route("/worldmap.geojson", get(worldmap_geojson))
        .route("/sea-static.mp4", get(sea_static_mp4))
        .route("/leaflet.js", get(leaflet_js))
        .route("/leaflet.css", get(leaflet_css))
        .route("/leaflet.markercluster.js", get(leaflet_markercluster_js))
        .route("/MarkerCluster.css", get(markercluster_css))
        .route("/MarkerCluster.Default.css", get(markercluster_default_css))
        .route("/ws", get(ws_handler))
        // SPA fallback: client-routed paths like /db/<name>/<table> serve the app.
        .fallback(get(index))
        .with_state(state);

    let bind = bind_addr();
    let port = facade::resolved_port();
    if let Some(w) = public_bind_warning() {
        eprintln!("{w}");
    }
    let addr = SocketAddr::from((bind, port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .with_context(|| format!("binding {addr}"))?;
    println!("muckdb daemon listening on http://localhost:{port}");
    axum::serve(listener, app).await.context("server error")?;
    Ok(())
}

/// The address the daemon binds to: `MUCKDB_BIND` if set and parseable, else
/// loopback. Loopback by default because the console exposes every database
/// muckdb has touched; it shouldn't be on the LAN unless deliberately opened up
/// (`MUCKDB_BIND=0.0.0.0`, or any specific interface address).
pub fn bind_addr() -> std::net::IpAddr {
    std::env::var("MUCKDB_BIND")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| std::net::IpAddr::from([127, 0, 0, 1]))
}

/// A one-line warning when the daemon is (or is about to be) reachable beyond
/// loopback, so both the spawning CLI and the daemon log flag the exposure.
pub fn public_bind_warning() -> Option<String> {
    let addr = bind_addr();
    (!addr.is_loopback()).then(|| {
        format!(
            "muckdb: WARNING binding to {addr} exposes every database muckdb has touched to the network — use a loopback address unless this is deliberate"
        )
    })
}

/// Register `_muckdb._tcp.local.` over mDNS. The returned daemon must be kept
/// alive for the advertisement to persist.
fn register_mdns() -> Result<mdns_sd::ServiceDaemon> {
    use mdns_sd::{ServiceDaemon, ServiceInfo};
    let mdns = ServiceDaemon::new().context("creating mDNS daemon")?;
    let service = ServiceInfo::new(
        "_muckdb._tcp.local.",
        "muckdb",
        "muckdb.local.",
        "",
        facade::resolved_port(),
        &[("path", "/")][..],
    )
    .context("building mDNS service info")?
    .enable_addr_auto();
    mdns.register(service).context("registering mDNS service")?;
    Ok(mdns)
}

/// The full snapshot pushed to browsers: history + databases + session summaries.
fn snapshot_json(app: &AppState) -> Option<String> {
    // Refresh notifications must still reach dashboards if ledger storage is
    // unavailable. Sessions and database revisions are independent of it.
    let state = store::load_state().unwrap_or_default();
    let sessions: Vec<_> = session::list()
        .unwrap_or_default()
        .into_iter()
        .map(|s| json!({ "id": s.id, "title": s.title, "updated": s.updated, "tiles": s.tiles.len() }))
        .collect();
    serde_json::to_string(&json!({
        "history": state.history,
        "databases": state.databases,
        "database_revisions": app.database_refreshes.lock().ok()?.revisions,
        "sessions": sessions,
        // Fingerprint of the column-format registry: a `muckdb format` write
        // lands in the watched data dir, and this field is what makes the
        // snapshot differ so the change is actually broadcast.
        "formats_rev": crate::formats::registry_rev(),
        // This daemon instance's boot stamp. A page that reconnects and sees a
        // different value is running JS from a previous build — it reloads
        // itself so open tabs can never go stale across an upgrade/restart.
        "boot": boot_stamp(),
        "update": app.update.read().ok()?.clone(),
    }))
    .ok()
}

#[derive(Deserialize)]
struct DatabaseRefreshParams {
    db: String,
    invocation: u64,
}

async fn api_database_refresh(
    State(state): State<AppState>,
    Json(p): Json<DatabaseRefreshParams>,
) -> Response {
    let db = match crate::paths::resolve_db_path(&p.db) {
        Ok(db) => db,
        Err(error) => return error_json(&error),
    };
    let changed = match state.database_refreshes.lock() {
        Ok(mut refreshes) => refreshes.record(db, p.invocation),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    if changed && let Some(snapshot) = snapshot_json(&state) {
        let _ = state.tx.send(snapshot);
    }
    Json(json!({ "ok": true })).into_response()
}

/// Millisecond timestamp captured once per daemon process — pages compare it
/// across reconnects to detect that the daemon (and its baked-in UI) changed.
fn boot_stamp() -> u64 {
    static BOOT: std::sync::LazyLock<u64> = std::sync::LazyLock::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    });
    *BOOT
}

/// Watch the history store and session files; broadcast fresh state on changes.
fn spawn_watcher(state: AppState) -> Result<()> {
    let data_dir = paths::data_dir()?;
    let sessions_dir = session::sessions_dir()?;
    let (raw_tx, raw_rx) = mpsc::channel();

    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        // Only react to events that can change the store's *contents*. Reads of
        // the watched file (which load_state performs below) emit Access and
        // Metadata/atime events — reacting to those would feed back into the
        // watcher forever. Real appends emit Modify(Data).
        if let Ok(event) = res {
            let relevant = match event.kind {
                EventKind::Create(_) | EventKind::Remove(_) => true,
                EventKind::Modify(ModifyKind::Metadata(_)) => false,
                EventKind::Modify(_) => true,
                _ => false,
            };
            if relevant {
                let _ = raw_tx.send(());
            }
        }
    })
    .context("creating file watcher")?;
    watcher
        .watch(&data_dir, RecursiveMode::NonRecursive)
        .with_context(|| format!("watching {data_dir:?}"))?;
    watcher
        .watch(&sessions_dir, RecursiveMode::NonRecursive)
        .with_context(|| format!("watching {sessions_dir:?}"))?;

    thread::spawn(move || {
        // The watcher is moved in so it lives as long as this thread.
        let _watcher = watcher;
        // Dedupe: only broadcast when the snapshot actually changed, so a stray
        // filesystem event never turns into a client-side refresh storm.
        let mut last_sent = String::new();
        while raw_rx.recv().is_ok() {
            // A CLI invocation writes a start and end record, and posting several
            // tiles creates several file events. Collapse the events arriving in
            // this short window into one snapshot while still publishing at least
            // once per interval during sustained activity.
            thread::sleep(WATCH_BATCH_INTERVAL);
            while raw_rx.try_recv().is_ok() {}
            if let Some(s) = snapshot_json(&state)
                && s != last_sent
            {
                last_sent.clone_from(&s);
                let _ = state.tx.send(s);
            }
        }
    });
    Ok(())
}

/// Check on daemon boot when the daily cache is stale, then sleep until the
/// next due time. The slow network request never occupies an HTTP worker.
fn spawn_update_checker(state: AppState) {
    thread::spawn(move || {
        loop {
            match update::check_if_due() {
                Ok(Some(status)) => {
                    if let Ok(mut current) = state.update.write() {
                        *current = status;
                    }
                    if let Some(snapshot) = snapshot_json(&state) {
                        let _ = state.tx.send(snapshot);
                    }
                }
                Ok(None) => {}
                Err(e) => eprintln!("muckdb: could not persist update check: {e:#}"),
            }
            // Waking hourly gives a long-running daemon a timely daily refresh,
            // while the persistent last_checked_at value still enforces the cap.
            thread::sleep(Duration::from_secs(60 * 60));
        }
    });
}

/// Retain one week of ledger records for the lifetime of a running daemon.
/// Startup already performed the first trim, so the worker waits one full day
/// before its first pass rather than immediately rewriting twice.
fn spawn_history_trimmer() {
    thread::spawn(move || {
        loop {
            thread::sleep(HISTORY_TRIM_INTERVAL);
            match store::trim_history(store::now_millis()) {
                Ok(removed) if removed > 0 => {
                    eprintln!("muckdb: trimmed {removed} expired ledger records")
                }
                Ok(_) => {}
                Err(e) => eprintln!("muckdb: could not trim ledger history: {e:#}"),
            }
        }
    });
}

async fn index() -> Response {
    // The app is a static asset except for the build version (shown in the
    // credits card) — stamp it once and serve the cached result. `worldmap.svg`
    // is hard-cached by the browser, so its fetch URL is also stamped with a hash
    // of the SVG's content (__WORLDMAP_REV__) — any edit to the file busts that
    // cache on the next build, without waiting for a version bump.
    static PAGE: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        include_str!("assets/worldmap.svg").hash(&mut h);
        let rev = format!("{:x}", h.finish());
        let mut gh = std::collections::hash_map::DefaultHasher::new();
        include_str!("assets/worldmap.geojson").hash(&mut gh);
        let geo_rev = format!("{:x}", gh.finish());
        include_str!("assets/index.html")
            .replace(
                "__MUCKDB_TILE_COMPONENTS__",
                include_str!("assets/tile-components.js"),
            )
            .replace("__MUCKDB_VERSION__", env!("CARGO_PKG_VERSION"))
            .replace("__WORLDMAP_REV__", &rev)
            .replace("__WORLDMAP_GEO_REV__", &geo_rev)
    });
    // Always revalidate the HTML so a rebuilt app (new asset stamps) is picked up
    // on the next load rather than served from the browser's heuristic cache.
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        Html(PAGE.as_str()),
    )
        .into_response()
}

async fn api_version() -> Json<serde_json::Value> {
    Json(json!({ "version": env!("CARGO_PKG_VERSION") }))
}

async fn api_status(State(state): State<AppState>) -> Json<identity::Identity> {
    Json(state.identity)
}

/// Serialize the current derived state, or an error response.
async fn api_state(State(state): State<AppState>) -> Response {
    snapshot_json(&state)
        .map(|snapshot| ([(header::CONTENT_TYPE, "application/json")], snapshot).into_response())
        .unwrap_or_else(|| error_json(&anyhow::anyhow!("loading daemon state")))
}

async fn api_databases() -> Response {
    match store::load_state() {
        Ok(state) => {
            let dbs: Vec<_> = state
                .databases
                .into_iter()
                .map(|p| {
                    let exists = Path::new(&p).exists();
                    json!({ "id": store::db_id(&p), "path": p, "exists": exists })
                })
                .collect();
            Json(json!({ "databases": dbs })).into_response()
        }
        Err(e) => error_json(&e),
    }
}

#[derive(Deserialize)]
struct TablesParams {
    db: String,
}

async fn api_tables(State(db): State<DatabaseExecutor>, Query(p): Query<TablesParams>) -> Response {
    db.json(move || introspect::list_tables(&p.db).map(|tables| json!({ "tables": tables })))
        .await
}

#[derive(Deserialize)]
struct PreviewParams {
    db: String,
    table: String,
    limit: Option<u32>,
    offset: Option<u32>,
    /// Free-text search across all columns.
    q: Option<String>,
    /// JSON array of `{ "column": .., "value": .. }` facet filters.
    filter: Option<String>,
    sort: Option<String>,
    dir: Option<String>,
}

/// An omitted filter means all rows. Invalid filters must fail the request.
fn parse_filters(raw: Option<&str>) -> Result<Vec<introspect::Filter>, serde_json::Error> {
    raw.map(serde_json::from_str)
        .transpose()
        .map(Option::unwrap_or_default)
}

fn invalid_filter(error: serde_json::Error) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": format!("invalid filter: {error}") })),
    )
        .into_response()
}

async fn api_preview(
    State(db): State<DatabaseExecutor>,
    Query(p): Query<PreviewParams>,
) -> Response {
    let limit = p.limit.unwrap_or(PREVIEW_LIMIT).min(1000);
    let offset = p.offset.unwrap_or(0);
    let filters = match parse_filters(p.filter.as_deref()) {
        Ok(filters) => filters,
        Err(error) => return invalid_filter(error),
    };
    db.json(move || {
        introspect::preview(
            &p.db,
            &p.table,
            limit,
            offset,
            p.q.as_deref(),
            &filters,
            p.sort.as_deref(),
            p.dir.as_deref(),
        )
    })
    .await
}

#[derive(Deserialize)]
struct StatsParams {
    db: String,
    table: String,
    // Active search + facet filters (ignored by schema, which reuses this type).
    q: Option<String>,
    filter: Option<String>,
}

async fn api_stats(State(db): State<DatabaseExecutor>, Query(p): Query<StatsParams>) -> Response {
    let filters = match parse_filters(p.filter.as_deref()) {
        Ok(filters) => filters,
        Err(error) => return invalid_filter(error),
    };
    db.json(move || introspect::stats(&p.db, &p.table, p.q.as_deref(), &filters))
        .await
}

/// Pairwise prediction matrix — heavier than stats (one big duckdb script),
/// so it runs on the blocking pool instead of a tokio worker.
async fn api_predict(State(db): State<DatabaseExecutor>, Query(p): Query<StatsParams>) -> Response {
    let filters = match parse_filters(p.filter.as_deref()) {
        Ok(filters) => filters,
        Err(error) => return invalid_filter(error),
    };
    db.json(move || crate::predict::predict(&p.db, &p.table, p.q.as_deref(), &filters))
        .await
}

/// Column-health metrics for the junk-data tab (same params as /api/stats).
async fn api_junk(State(db): State<DatabaseExecutor>, Query(p): Query<StatsParams>) -> Response {
    let filters = match parse_filters(p.filter.as_deref()) {
        Ok(filters) => filters,
        Err(error) => return invalid_filter(error),
    };
    db.json(move || crate::predict::junk(&p.db, &p.table, p.q.as_deref(), &filters))
        .await
}

#[derive(Deserialize)]
struct FacetsParams {
    db: String,
    table: String,
    q: Option<String>,
    filter: Option<String>,
}

#[derive(Deserialize)]
struct DbParam {
    db: String,
}

/// Merged column display formats (comments + registry) for a database.
async fn api_formats(State(db): State<DatabaseExecutor>, Query(p): Query<DbParam>) -> Response {
    db.json(move || Ok(crate::formats::merged_for(&p.db))).await
}

/// The query editor needs the selected database's real identifiers, rather
/// than a static SQL schema: tables/views, their fields, and DuckDB's current
/// keyword catalogue all feed completion and highlighting.
async fn api_editor_schema(
    State(db): State<DatabaseExecutor>,
    Query(p): Query<DbParam>,
) -> Response {
    db.json(move || -> Result<_> {
        let tables = introspect::list_tables(&p.db)?;
        let mut relations = Vec::with_capacity(tables.len());
        for table in tables {
            let columns = introspect::schema(&p.db, &table.name)?;
            relations.push(json!({
                "schema": table.schema,
                "name": table.name,
                "is_view": table.is_view,
                "columns": columns,
            }));
        }
        let keywords = introspect::query_json(
            &p.db,
            "SELECT keyword_name FROM duckdb_keywords() ORDER BY keyword_name",
        )?
        .into_iter()
        .filter_map(|row| {
            row.get("keyword_name")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
        .collect::<Vec<_>>();
        let functions = introspect::query_json(
            &p.db,
            "SELECT DISTINCT function_name FROM duckdb_functions() \
             WHERE function_type IN ('scalar', 'aggregate') ORDER BY function_name",
        )?
        .into_iter()
        .filter_map(|row| {
            row.get("function_name")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
        .collect::<Vec<_>>();
        Ok(json!({ "tables": relations, "keywords": keywords, "functions": functions }))
    })
    .await
}

async fn api_facets(State(db): State<DatabaseExecutor>, Query(p): Query<FacetsParams>) -> Response {
    let filters = match parse_filters(p.filter.as_deref()) {
        Ok(filters) => filters,
        Err(error) => return invalid_filter(error),
    };
    db.json(move || {
        introspect::facets(&p.db, &p.table, p.q.as_deref(), &filters)
            .map(|facets| json!({ "facets": facets }))
    })
    .await
}

#[derive(Deserialize)]
struct FacetValuesParams {
    db: String,
    table: String,
    column: String,
    q: Option<String>,
    filter: Option<String>,
}

/// Every distinct value of one column, for the facet "show all" modal.
async fn api_facet_values(
    State(db): State<DatabaseExecutor>,
    Query(p): Query<FacetValuesParams>,
) -> Response {
    let filters = match parse_filters(p.filter.as_deref()) {
        Ok(filters) => filters,
        Err(error) => return invalid_filter(error),
    };
    db.json(move || introspect::facet_values(&p.db, &p.table, &p.column, p.q.as_deref(), &filters))
        .await
}

#[derive(Deserialize)]
struct ExportParams {
    db: String,
    table: String,
    format: Option<String>,
    q: Option<String>,
    filter: Option<String>,
    /// JSON array of column names to exclude (facet eyes the user closed).
    hide: Option<String>,
}

/// Keep a table name safe to drop into a Content-Disposition filename.
fn safe_filename(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

async fn api_export(State(db): State<DatabaseExecutor>, Query(p): Query<ExportParams>) -> Response {
    let fmt = p.format.as_deref().unwrap_or("csv").to_ascii_lowercase();
    let filters = match parse_filters(p.filter.as_deref()) {
        Ok(filters) => filters,
        Err(error) => return invalid_filter(error),
    };
    let hidden: Vec<String> = p
        .hide
        .as_deref()
        .and_then(|h| serde_json::from_str(h).ok())
        .unwrap_or_default();
    match db
        .run(move || {
            let body =
                introspect::export(&p.db, &p.table, &fmt, p.q.as_deref(), &filters, &hidden)?;
            let filename = safe_filename(&p.table);
            Ok((body, fmt, filename))
        })
        .await
    {
        Ok((body, fmt, filename)) => {
            let (ctype, ext) = if fmt == "json" {
                ("application/json", "json")
            } else {
                ("text/csv", "csv")
            };
            let disposition = format!("attachment; filename=\"{filename}.{ext}\"");
            (
                [
                    (header::CONTENT_TYPE, ctype.to_string()),
                    (header::CONTENT_DISPOSITION, disposition),
                ],
                body,
            )
                .into_response()
        }
        Err(error) => error.into_response(),
    }
}

async fn api_schema(State(db): State<DatabaseExecutor>, Query(p): Query<StatsParams>) -> Response {
    db.json(move || {
        let columns = introspect::schema(&p.db, &p.table)?;
        let sql = introspect::view_sql(&p.db, &p.table).ok().flatten();
        Ok(json!({ "columns": columns, "sql": sql }))
    })
    .await
}

#[derive(Deserialize)]
struct QueryParams {
    db: String,
    sql: String,
    #[serde(default)]
    scalar: bool,
}

async fn api_query(State(db): State<DatabaseExecutor>, Query(p): Query<QueryParams>) -> Response {
    db.json(move || {
        if p.scalar {
            introspect::query_scalar(&p.db, &p.sql)
        } else {
            introspect::query(&p.db, &p.sql)
        }
    })
    .await
}

/// Resolve one database-backed Markdown image. URL-valued images redirect so
/// the browser fetches them directly; BLOB/data images are served as bytes.
async fn api_image(State(db): State<DatabaseExecutor>, Query(p): Query<QueryParams>) -> Response {
    let result = db.run(move || introspect::query_image(&p.db, &p.sql)).await;
    match result {
        Ok(introspect::ImageSource::Url(url)) => Redirect::temporary(&url).into_response(),
        Ok(introspect::ImageSource::Bytes { mime, data }) => (
            [
                (header::CONTENT_TYPE, mime),
                (header::CACHE_CONTROL, "no-store"),
            ],
            data,
        )
            .into_response(),
        Err(error) => error.into_response(),
    }
}

#[derive(Deserialize)]
struct QueryExportParams {
    db: String,
    sql: String,
    format: Option<String>,
}

async fn api_query_export(
    State(db): State<DatabaseExecutor>,
    Query(p): Query<QueryExportParams>,
) -> Response {
    let fmt = p.format.as_deref().unwrap_or("csv").to_ascii_lowercase();
    match db
        .run(move || {
            let body = introspect::export_query(&p.db, &p.sql, &fmt)?;
            Ok((body, fmt))
        })
        .await
    {
        Ok((body, fmt)) => {
            let (ctype, ext) = if fmt == "json" {
                ("application/json", "json")
            } else {
                ("text/csv", "csv")
            };
            (
                [
                    (header::CONTENT_TYPE, ctype.to_string()),
                    (
                        header::CONTENT_DISPOSITION,
                        format!("attachment; filename=\"query.{ext}\""),
                    ),
                ],
                body,
            )
                .into_response()
        }
        Err(error) => error.into_response(),
    }
}

#[derive(Deserialize)]
struct SaveViewParams {
    db: String,
    name: String,
    sql: String,
    #[serde(default)]
    overwrite: bool,
}

async fn api_save_view(
    State(db): State<DatabaseExecutor>,
    axum::extract::Json(p): axum::extract::Json<SaveViewParams>,
) -> Response {
    db.json(move || {
        introspect::save_view(&p.db, &p.name, &p.sql, p.overwrite)?;
        Ok(json!({ "ok": true }))
    })
    .await
}

async fn api_sessions() -> Response {
    match session::list() {
        Ok(sessions) => {
            let out: Vec<_> = sessions
                .into_iter()
                .map(|s| json!({ "id": s.id, "title": s.title, "updated": s.updated, "tiles": s.tiles.len() }))
                .collect();
            Json(json!({ "sessions": out })).into_response()
        }
        Err(e) => error_json(&e),
    }
}

#[derive(Deserialize)]
struct SessionParams {
    id: String,
}

async fn api_session(Query(p): Query<SessionParams>) -> Response {
    match session::load(&p.id) {
        Ok(Some(s)) => Json(s).into_response(),
        Ok(None) => (StatusCode::OK, Json(json!({ "error": "no such session" }))).into_response(),
        Err(e) => error_json(&e),
    }
}

#[derive(Deserialize)]
struct TileSettingsParams {
    session: String,
    tile: String,
    patch: serde_json::Value,
    #[serde(default)]
    reset: bool,
}

async fn api_session_settings(Json(p): Json<TileSettingsParams>) -> Response {
    let id = session::slug(&p.session);
    match tokio::task::spawn_blocking(move || {
        session::tile_display(&id, &p.tile, Some(p.patch), p.reset)
    })
    .await
    {
        Ok(Ok(display)) => Json(json!({ "display": display })).into_response(),
        Ok(Err(e)) => error_json(&e),
        Err(e) => error_json(&anyhow::anyhow!("saving tile settings failed: {e}")),
    }
}

#[derive(Deserialize)]
struct SaveMermaidParams {
    session: String,
    tile: String,
    source: String,
}

/// Save authored Mermaid source from the dashboard editor. Diagram parsing is
/// performed by the same vendored Mermaid renderer in the browser before this
/// endpoint is called; the source remains editable if a later Mermaid version
/// reports it differently.
async fn api_session_mermaid(
    axum::extract::Json(p): axum::extract::Json<SaveMermaidParams>,
) -> Response {
    if p.source.len() > 1024 * 1024 {
        return error_json(&anyhow::anyhow!("Mermaid source exceeds the 1 MiB limit"));
    }
    let id = session::slug(&p.session);
    let result =
        tokio::task::spawn_blocking(move || session::set_mermaid_source(&id, &p.tile, p.source))
            .await;
    match result {
        Ok(Ok(true)) => Json(json!({ "ok": true })).into_response(),
        Ok(Ok(false)) => error_json(&anyhow::anyhow!("no such Mermaid tile")),
        Ok(Err(e)) => error_json(&e),
        Err(e) => error_json(&anyhow::anyhow!("saving Mermaid source failed: {e}")),
    }
}

#[derive(Deserialize)]
struct TodoStatusParams {
    session: String,
    tile: String,
    item: String,
    status: String,
}

async fn api_session_todo(
    State(state): State<AppState>,
    axum::extract::Json(p): axum::extract::Json<TodoStatusParams>,
) -> Response {
    let id = session::slug(&p.session);
    let event_id = id.clone();
    let touch_id = id.clone();
    let event_tile = p.tile.clone();
    let result = state
        .database
        .run(move || session::set_todo_status(&id, &p.tile, &p.item, &p.status))
        .await;
    match result {
        Ok(true) => {
            // Tell open dashboards to refresh the one tile before touching the
            // session JSON. The subsequent watcher snapshot then only updates
            // its revision instead of replacing every panel node.
            let _ = state.tx.send(
                json!({ "tile_refresh": { "session": event_id, "tile": event_tile } }).to_string(),
            );
            match tokio::task::spawn_blocking(move || session::touch(&touch_id)).await {
                Ok(Ok(updated)) => Json(json!({ "ok": true, "updated": updated })).into_response(),
                Ok(Err(e)) => error_json(&e),
                Err(e) => error_json(&anyhow::anyhow!("touching todo session failed: {e}")),
            }
        }
        Ok(false) => error_json(&anyhow::anyhow!("no such updateable todo tile")),
        Err(error) => error.into_response(),
    }
}

#[derive(Deserialize)]
struct PresentationParams {
    session: String,
    tile: String,
    skip: bool,
}

async fn api_session_presentation(
    axum::extract::Json(p): axum::extract::Json<PresentationParams>,
) -> Response {
    let id = session::slug(&p.session);
    let result = tokio::task::spawn_blocking(move || {
        session::set_tile_skip_presentation(&id, &p.tile, p.skip)
    })
    .await;
    match result {
        Ok(Ok(true)) => Json(json!({ "ok": true })).into_response(),
        Ok(Ok(false)) => error_json(&anyhow::anyhow!("no such data tile")),
        Ok(Err(e)) => error_json(&e),
        Err(e) => error_json(&anyhow::anyhow!("presentation toggle failed: {e}")),
    }
}

#[derive(Deserialize)]
struct MoveParams {
    session: String,
    tile: String,
    before: Option<String>,
    after: Option<String>,
}

async fn api_session_move(axum::extract::Json(p): axum::extract::Json<MoveParams>) -> Response {
    if !matches!((&p.before, &p.after), (Some(_), None) | (None, Some(_))) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "provide exactly one of before or after" })),
        )
            .into_response();
    }
    let result = tokio::task::spawn_blocking(move || {
        let id = session::slug(&p.session);
        let movement = match (&p.before, &p.after) {
            (Some(anchor), None) => session::Move::Before(anchor),
            (None, Some(anchor)) => session::Move::After(anchor),
            _ => unreachable!("validated above"),
        };
        session::move_tile(&id, &p.tile, movement)
    })
    .await;
    match result {
        Ok(Ok(true)) => Json(json!({ "ok": true })).into_response(),
        Ok(Ok(false)) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "no such session, tile, or destination" })),
        )
            .into_response(),
        Ok(Err(e)) => error_json(&e),
        Err(e) => error_json(&anyhow::anyhow!("moving session tile failed: {e}")),
    }
}

/// Bundle a session into a `.muckdb` zip download (the export button).
async fn api_session_export(
    State(db): State<DatabaseExecutor>,
    Query(p): Query<SessionParams>,
) -> Response {
    let id = session::slug(&p.id);
    let result = db
        .run(move || crate::export::export_session_bytes(&id))
        .await;
    match result {
        Ok((name, bytes)) => (
            [
                (header::CONTENT_TYPE, "application/zip".to_string()),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"{}.muckdb\"", safe_filename(&name)),
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(error) => error.into_response(),
    }
}

/// Install an uploaded `.muckdb` archive (the header import button). The
/// session save lands in the watched sessions dir, so every viewer's session
/// list updates on its own.
async fn api_session_import(
    State(db): State<DatabaseExecutor>,
    body: axum::body::Bytes,
) -> Response {
    let result = db
        .run(move || crate::export::import_and_install(&body))
        .await;
    match result {
        Ok(imported) => Json(json!({ "ok": true, "id": imported.session.id })).into_response(),
        Err(error) => error.into_response(),
    }
}

/// Delete a session (the dashboard's armed delete button). The watcher sees
/// the file vanish and refreshes every viewer's session list.
async fn api_session_rm(Query(p): Query<SessionParams>) -> Response {
    let id = session::slug(&p.id);
    match session::remove(&id) {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => error_json(&anyhow::anyhow!("no such session '{id}'")),
        Err(e) => error_json(&e),
    }
}

#[derive(Deserialize)]
struct ForgetParams {
    db: String,
}

/// Append a "forget this database" tombstone (the error card's "remove this
/// db" button). Using the db again resurfaces it; the history watcher pushes
/// the shrunken list to every viewer.
async fn api_forget(Query(p): Query<ForgetParams>) -> Response {
    match store::forget_db(&p.db) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => error_json(&e),
    }
}

#[derive(Deserialize)]
struct TrashParams {
    session: String,
    tile: String,
    /// "1" to trash, "0" to restore.
    on: String,
}

/// The one write endpoint: flip a tile's trashed flag in the session JSON.
/// The file watcher sees the save and pushes the update to every viewer.
async fn api_trash(Query(p): Query<TrashParams>) -> Response {
    let on = p.on != "0";
    // On the blocking pool: set_tile_trashed takes a per-session advisory lock,
    // which must not block a tokio worker.
    let result =
        tokio::task::spawn_blocking(move || session::set_tile_trashed(&p.session, &p.tile, on))
            .await;
    match result {
        Ok(Ok(true)) => Json(json!({ "ok": true })).into_response(),
        Ok(Ok(false)) => (
            StatusCode::OK,
            Json(json!({ "error": "no such session or tile" })),
        )
            .into_response(),
        Ok(Err(e)) => error_json(&e),
        Err(e) => error_json(&anyhow::anyhow!("trash task failed: {e}")),
    }
}

#[derive(Deserialize)]
struct ActivityParams {
    session: String,
    tile: Option<String>,
    /// "view" (no tile) | "zoom" | "explore".
    #[serde(default)]
    action: String,
}

/// Record a human interaction (session open, panel zoom, explore click) in
/// activity.json — read back by `muckdb ls session(s)` so agents can see what
/// the human actually looks at. Writes outside the watched sessions dir, so
/// this never triggers a re-render.
async fn api_activity(Query(p): Query<ActivityParams>) -> Response {
    // On the blocking pool: record_activity serializes writers under a mutex.
    let result = tokio::task::spawn_blocking(move || {
        session::record_activity(&p.session, p.tile.as_deref(), &p.action)
    })
    .await;
    match result {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err(e)) => error_json(&e),
        Err(e) => error_json(&anyhow::anyhow!("activity task failed: {e}")),
    }
}

#[derive(Deserialize)]
struct ShotParams {
    session: String,
    tile: Option<String>,
    theme: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
}

/// Render a session (or one tile) to PNG via a local headless Chromium — the
/// backend for the copy-image button and for `curl`-able panel captures.
async fn api_shot(Query(p): Query<ShotParams>) -> Response {
    // Validate up front so a bad name is a JSON error, not a PNG of one.
    let id = session::slug(&p.session);
    match session::load(&id) {
        Ok(Some(s)) => {
            if let Some(t) = &p.tile
                && !s.tiles.iter().any(|x| x.name() == t.as_str())
            {
                return error_json(&anyhow::anyhow!("no tile '{t}' in session {id}"));
            }
        }
        Ok(None) => return error_json(&anyhow::anyhow!("no such session '{id}'")),
        Err(e) => return error_json(&e),
    }
    // One capture at a time — each spawns a browser.
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.lock().await;
    let width = p.width.unwrap_or(crate::shot::DEFAULT_WIDTH);
    let result = tokio::task::spawn_blocking(move || {
        crate::shot::capture_png(&id, p.tile.as_deref(), p.theme.as_deref(), width, p.height)
    })
    .await;
    match result {
        Ok(Ok(png)) => ([(header::CONTENT_TYPE, "image/png")], png).into_response(),
        Ok(Err(e)) => error_json(&e),
        Err(e) => error_json(&anyhow::anyhow!("screenshot task failed: {e}")),
    }
}

/// Serve the vendored Chart.js for the session dashboards.
async fn chart_js() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript")],
        include_str!("assets/chart.umd.min.js"),
    )
        .into_response()
}

/// Vendored Mermaid renderer: authored diagrams work offline and source never
/// leaves the local muckdb process.
async fn mermaid_js() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript")],
        include_str!("assets/mermaid.min.js"),
    )
        .into_response()
}

/// Serve the vendored Chart.js date adapter (enables time-axis charts).
async fn chart_adapter_js() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript")],
        include_str!("assets/chart-adapter.js"),
    )
        .into_response()
}

/// Serve the vendored html2canvas — the web UI's copy-image button renders a
/// panel to PNG in the browser with it (no headless-Chromium round-trip). The
/// CLI `session screenshot` / `/api/shot` still use the backend renderer.
async fn html2canvas_js() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript")],
        include_str!("assets/html2canvas.min.js"),
    )
        .into_response()
}

/// Serve the small, DOM-free timeline dependency router. It is a separate
/// asset so its geometry can be covered by fast Node unit tests.
async fn timeline_route_js() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript")],
        include_str!("assets/timeline-route.js"),
    )
        .into_response()
}

/// DuckDB-aware formatter for the interactive query editor.
async fn sql_formatter_js() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript")],
        include_str!("assets/sql-formatter.min.js"),
    )
        .into_response()
}

/// Tree-sitter's browser runtime and the compiled SQL grammar are kept local so
/// the query editor works offline and never sends source text to a CDN.
async fn web_tree_sitter_js() -> Response {
    (
        [(header::CONTENT_TYPE, "application/javascript")],
        include_str!("assets/web-tree-sitter.js"),
    )
        .into_response()
}

async fn web_tree_sitter_wasm() -> Response {
    (
        [(header::CONTENT_TYPE, "application/wasm")],
        include_bytes!("assets/web-tree-sitter.wasm").as_slice(),
    )
        .into_response()
}

async fn tree_sitter_sql_wasm() -> Response {
    (
        [(header::CONTENT_TYPE, "application/wasm")],
        include_bytes!("assets/tree-sitter-sql.wasm").as_slice(),
    )
        .into_response()
}

/// The tab favicon (a muckdb flower). Cached hard — it changes only on upgrade.
async fn favicon_ico() -> Response {
    (
        [
            (header::CONTENT_TYPE, "image/x-icon"),
            (header::CACHE_CONTROL, "public, max-age=604800"),
        ],
        include_bytes!("assets/favicon.ico").as_slice(),
    )
        .into_response()
}

/// The same flower as a crisp SVG favicon (modern browsers prefer it).
async fn favicon_svg() -> Response {
    (
        [
            (header::CONTENT_TYPE, "image/svg+xml"),
            (header::CACHE_CONTROL, "public, max-age=604800"),
        ],
        include_str!("assets/favicon.svg"),
    )
        .into_response()
}

/// The hi-fidelity world map (amCharts "worldLow" equirectangular export) that
/// the map tile's "hi-fi" toggle overlays points onto. Fetched once on demand;
/// the client versions the URL (?v=<version>) to bust this long cache on change.
async fn worldmap_svg() -> Response {
    (
        [
            (header::CONTENT_TYPE, "image/svg+xml"),
            (header::CACHE_CONTROL, "public, max-age=604800"),
        ],
        include_str!("assets/worldmap.svg"),
    )
        .into_response()
}

/// Natural Earth country polygons used by Leaflet's local, correctly
/// georeferenced zoomed mode. No viewport or point data leaves the machine.
async fn worldmap_geojson() -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/geo+json"),
            (header::CACHE_CONTROL, "public, max-age=604800"),
        ],
        include_str!("assets/worldmap.geojson"),
    )
        .into_response()
}

/// A short looping VHS/TV-static clip used as the sea texture behind the ASCII map.
async fn sea_static_mp4() -> Response {
    (
        [
            (header::CONTENT_TYPE, "video/mp4"),
            (header::CACHE_CONTROL, "public, max-age=604800"),
        ],
        include_bytes!("assets/sea-static.mp4").as_slice(),
    )
        .into_response()
}

macro_rules! static_text_asset {
    ($name:ident, $mime:literal, $path:literal) => {
        async fn $name() -> Response {
            (
                [
                    (header::CONTENT_TYPE, $mime),
                    (header::CACHE_CONTROL, "public, max-age=604800"),
                ],
                include_str!($path),
            )
                .into_response()
        }
    };
}

static_text_asset!(
    leaflet_js,
    "text/javascript; charset=utf-8",
    "assets/leaflet.js"
);
static_text_asset!(leaflet_css, "text/css; charset=utf-8", "assets/leaflet.css");
static_text_asset!(
    leaflet_markercluster_js,
    "text/javascript; charset=utf-8",
    "assets/leaflet.markercluster.js"
);
static_text_asset!(
    markercluster_css,
    "text/css; charset=utf-8",
    "assets/MarkerCluster.css"
);
static_text_asset!(
    markercluster_default_css,
    "text/css; charset=utf-8",
    "assets/MarkerCluster.Default.css"
);

fn error_json(e: &anyhow::Error) -> Response {
    (StatusCode::OK, Json(json!({ "error": format!("{e:#}") }))).into_response()
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> Response {
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(mut socket: WebSocket, state: AppState) {
    // Subscribe first so a completion between the snapshot and subscription
    // cannot disappear. Repeated revisions are harmless to clients.
    let mut rx = state.tx.subscribe();
    // Send the current snapshot immediately so a fresh client is populated.
    if let Some(s) = snapshot_json(&state)
        && socket.send(Message::Text(s.into())).await.is_err()
    {
        return;
    }

    loop {
        tokio::select! {
            msg = rx.recv() => match msg {
                Ok(s) => {
                    if socket.send(Message::Text(s.into())).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    if let Some(s) = snapshot_json(&state)
                        && socket.send(Message::Text(s.into())).await.is_err()
                    {
                        break;
                    }
                },
                Err(broadcast::error::RecvError::Closed) => break,
            },
            incoming = socket.recv() => match incoming {
                Some(Ok(_)) => {}        // ignore client messages for now
                _ => break,              // closed or errored
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn database_executor_bounds_waiting_and_running_work() {
        use std::future::{Future, poll_fn};
        use std::task::Poll;

        let executor = DatabaseExecutor::new(1, 1);
        let (started, running) = tokio::sync::oneshot::channel();
        let (release, finish) = mpsc::channel();

        let worker = executor.clone();
        let request = tokio::spawn(async move {
            worker
                .run(move || {
                    started.send(()).unwrap();
                    finish.recv().unwrap();
                    Ok(())
                })
                .await
        });
        running.await.unwrap();

        let mut queued = Box::pin(executor.run(|| Ok("queued")));
        assert!(
            poll_fn(|cx| Poll::Ready(queued.as_mut().poll(cx)))
                .await
                .is_pending()
        );

        let response = executor.run(|| Ok(())).await.unwrap_err().into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()[header::RETRY_AFTER], "1");

        drop(queued);
        let mut queued = Box::pin(executor.run(|| Ok("replacement")));
        assert!(
            poll_fn(|cx| Poll::Ready(queued.as_mut().poll(cx)))
                .await
                .is_pending()
        );

        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        assert!(
            poll_fn(|cx| Poll::Ready(queued.as_mut().poll(cx)))
                .await
                .is_pending()
        );

        release.send(()).unwrap();
        assert_eq!(queued.await.unwrap(), "replacement");
    }

    #[tokio::test]
    async fn malformed_filters_do_not_reach_preview_or_export() {
        assert!(parse_filters(None).unwrap().is_empty());
        assert!(parse_filters(Some("[]")).unwrap().is_empty());
        assert!(parse_filters(Some("null")).is_err());

        let db = DatabaseExecutor::new(1, 0);
        let response = api_preview(
            State(db.clone()),
            Query(PreviewParams {
                db: "missing.duckdb".into(),
                table: "items".into(),
                limit: None,
                offset: None,
                q: None,
                filter: Some("[".into()),
                sort: None,
                dir: None,
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);

        let response = api_export(
            State(db),
            Query(ExportParams {
                db: "missing.duckdb".into(),
                table: "items".into(),
                format: None,
                q: None,
                filter: Some("[{}]".into()),
                hide: None,
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
}
