//! Validation of database-backed tile sources and chart options.
use anyhow::{Context, Result, bail};
use serde_json::Value;

use super::Chart;
use crate::introspect;

#[derive(Clone, Copy)]
pub(super) enum TileSource<'a> {
    Relation(&'a str),
    Query(&'a str),
}

impl<'a> TileSource<'a> {
    pub(super) fn from_fields(view: Option<&'a str>, sql: Option<&'a str>) -> Result<Self> {
        match (view, sql) {
            (Some(view), None) if !view.trim().is_empty() => Ok(Self::Relation(view)),
            (None, Some(sql)) if !sql.trim().is_empty() => Ok(Self::Query(sql)),
            (Some(_), None) | (None, Some(_)) => {
                bail!("--view and --sql require a nonempty source")
            }
            _ => bail!("a data tile needs exactly one of --view <name> or --sql <query>"),
        }
    }

    fn describe_sql(self) -> String {
        match self {
            Self::Relation(name) => format!("DESCRIBE {}", introspect::quote_ident(name)),
            Self::Query(sql) => format!("DESCRIBE {}", sql.trim().trim_end_matches(';')),
        }
    }
}

fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut cur = vec![i + 1];
        for (j, cb) in b.iter().enumerate() {
            let sub = prev[j] + usize::from(ca != cb);
            cur.push(sub.min(prev[j + 1] + 1).min(cur[j] + 1));
        }
        prev = cur;
    }
    prev[b.len()]
}

/// The closest of `options` to `target` (case-insensitive, distance ≤ 2).
pub(super) fn closest<'a>(target: &str, options: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    options
        .map(|o| (edit_distance(&target.to_lowercase(), &o.to_lowercase()), o))
        .filter(|(d, _)| *d <= 2)
        .min_by_key(|(d, _)| *d)
        .map(|(_, o)| o)
}

/// Validate a data tile against its database before saving, so a typo'd view
/// or column fails loudly at post time instead of rendering an empty panel.
/// A db that exists but can't be queried right now (e.g. lock-held) only
/// warns — a busy database shouldn't block a dashboard update.
/// True for paths that get cleaned out from under a dashboard (system temp
/// dirs, agent session scratchpads) — a tile that references one will show
/// "database does not exist" as soon as the dir is reaped.
pub(super) fn is_volatile_path(db: &str) -> bool {
    let temp = std::env::temp_dir().display().to_string();
    db.starts_with(&temp) || db.starts_with("/tmp/") || db.starts_with("/var/tmp/")
}

pub(super) fn validate_tile(db: &str, source: TileSource<'_>, chart: &Chart) -> Result<()> {
    if !std::path::Path::new(db).exists() {
        bail!("database not found: {db}");
    }
    if is_volatile_path(db) {
        eprintln!(
            "warning: --db {db} lives in a temp directory — the dashboard will break when it's \
             cleaned. Keep session databases somewhere durable (e.g. the project dir or \
             ~/.local/share/muckdb/data/)."
        );
    }
    // Resolve the columns the tile will plot.
    let described = crate::introspect::query_json(db, &source.describe_sql());
    let rows = match described {
        Ok(rows) => rows,
        Err(e) => {
            // Distinguish "the relation/SQL is wrong" from "the db is unreadable".
            match crate::introspect::list_tables(db) {
                Err(_) => {
                    eprintln!("warning: could not validate tile ({e:#}); posting anyway");
                    return Ok(());
                }
                Ok(rels) => {
                    if let TileSource::Relation(v) = source {
                        let names: Vec<String> = rels.iter().map(|r| r.name.clone()).collect();
                        let hint = closest(v, names.iter().map(String::as_str))
                            .map(|c| format!(" — did you mean '{c}'?"))
                            .unwrap_or_default();
                        bail!(
                            "view '{v}' not found in {db}{hint}\navailable: {}\n(use --no-validate to skip this check)",
                            names.join(", ")
                        );
                    }
                    bail!("--sql failed to parse: {e:#}\n(use --no-validate to skip this check)");
                }
            }
        }
    };
    let cols: Vec<String> = rows
        .iter()
        .filter_map(|r| {
            r.get("column_name")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    let check = |what: &str, c: &str| -> Result<()> {
        if !cols.iter().any(|x| x == c) {
            let hint = closest(c, cols.iter().map(String::as_str))
                .map(|m| format!(" — did you mean '{m}'?"))
                .unwrap_or_default();
            bail!(
                "{what} '{c}' is not a column of the tile's data{hint}\ncolumns: {}\n(use --no-validate to skip this check)",
                cols.join(", ")
            );
        }
        Ok(())
    };
    if let Some(x) = &chart.x {
        check("--x", x)?;
    }
    for y in &chart.y {
        check("--y", y)?;
    }
    for (flag, columns) in [
        ("--accent-max", &chart.accent_max),
        ("--accent-min", &chart.accent_min),
    ] {
        if !columns.is_empty() && chart.kind != "table" {
            bail!("{flag} is only supported with --chart table");
        }
        for column in columns {
            check(flag, column)?;
            let ty = rows
                .iter()
                .find(|r| r.get("column_name").and_then(Value::as_str) == Some(column))
                .and_then(|r| r.get("column_type").and_then(Value::as_str))
                .unwrap_or("")
                .to_ascii_uppercase();
            if !crate::introspect::is_numeric(&ty) {
                bail!("{flag} column '{column}' must be numeric (got {ty})");
            }
        }
    }
    if let Some(v) = &chart.value {
        check("--value", v)?;
    }
    if let Some(d) = &chart.desc {
        check("--desc", d)?;
    }
    if let Some(l) = &chart.lat {
        check("--lat", l)?;
    }
    if let Some(l) = &chart.lon {
        check("--lon", l)?;
    }
    if let Some(l) = &chart.label {
        check("--label", l)?;
    }
    for (flag, col) in [
        ("--from-lat", &chart.from_lat),
        ("--from-lon", &chart.from_lon),
        ("--to-lat", &chart.to_lat),
        ("--to-lon", &chart.to_lon),
        ("--from-label", &chart.from_label),
        ("--to-label", &chart.to_label),
    ] {
        if let Some(c) = col {
            check(flag, c)?;
        }
    }
    if chart.kind == "todo" {
        if !matches!(source, TileSource::Relation(_)) {
            bail!("todo tiles require an updateable --view table (inline --sql is read-only)");
        }
        for required in [
            "item_description",
            "full_description",
            "status",
            "completed_at",
        ] {
            check("todo column", required)?;
        }
    }
    if let Some([lower, upper]) = &chart.band {
        check("--band", lower)?;
        check("--band", upper)?;
        if chart.kind != "line" {
            bail!("--band is only supported with --chart line");
        }
    }
    if chart.kind == "map" {
        // A map needs latitude and longitude: explicit --lat/--lon, else a
        // column named lat/latitude and lon/lng/long/longitude (case-insensitive).
        let auto = |explicit: &Option<String>, cands: &[&str]| -> bool {
            explicit.is_some()
                || cols
                    .iter()
                    .any(|c| cands.iter().any(|n| c.eq_ignore_ascii_case(n)))
        };
        let has_points = auto(&chart.lat, &["lat", "latitude"])
            && auto(&chart.lon, &["lon", "lng", "long", "longitude"]);
        // A connections map instead takes four endpoint columns.
        let has_conns = auto(&chart.from_lat, &["from_lat", "src_lat", "origin_lat"])
            && auto(&chart.from_lon, &["from_lon", "src_lon", "origin_lon"])
            && auto(&chart.to_lat, &["to_lat", "dst_lat", "dest_lat"])
            && auto(&chart.to_lon, &["to_lon", "dst_lon", "dest_lon"]);
        if !has_points && !has_conns {
            bail!(
                "--chart map needs point columns (--lat COL --lon COL, or lat/latitude & lon/lng/longitude) or connection columns (--from-lat --from-lon --to-lat --to-lon)\ncolumns: {}",
                cols.join(", ")
            );
        }
    }
    if chart.kind == "heatmap" && (chart.x.is_none() || chart.y.is_empty()) {
        bail!("--chart heatmap needs --x and --y (the two axes; --value for the cell value)");
    }
    if chart.kind == "box" && (chart.x.is_none() || chart.y.len() != 5) {
        bail!(
            "--chart box needs --x (the box label) and --y with exactly five columns, in order: min,q1,median,q3,max (aggregate in the view, e.g. min(v), quantile_cont(v,0.25), median(v), quantile_cont(v,0.75), max(v))"
        );
    }
    if chart.kind == "probability" && (chart.x.is_none() || chart.y.len() != 1) {
        bail!(
            "--chart probability needs --x (the distribution label) and exactly one observed-value column in --y (one row per observation)"
        );
    }
    if chart.kind == "quadrant" {
        let x = chart
            .x
            .as_deref()
            .context("--chart quadrant needs --x <column> (effort, from -1 to 1)")?;
        check("--x", x)?;
        if chart.y.len() != 1 {
            bail!("--chart quadrant needs exactly one --y <column> (impact, from -1 to 1)");
        }
        chart
            .label
            .as_deref()
            .context("--chart quadrant needs --label <column> (the item label)")?;
        // (--label column existence is validated generically above.)
        for (flag, name) in [("--x", x), ("--y", chart.y[0].as_str())] {
            let ty = rows
                .iter()
                .find(|r| r.get("column_name").and_then(Value::as_str) == Some(name))
                .and_then(|r| r.get("column_type").and_then(Value::as_str))
                .unwrap_or("")
                .to_ascii_uppercase();
            let numeric = [
                "INT", "DEC", "DOUBLE", "FLOAT", "REAL", "HUGEINT", "NUMERIC", "BIGINT",
            ]
            .iter()
            .any(|needle| ty.contains(needle));
            if !numeric {
                bail!("--chart quadrant: {flag} ({name}: {ty}) must be numeric");
            }
        }
    }
    if chart.kind == "incident" {
        chart
            .label
            .as_deref()
            .context("--chart incident needs --label <column> (the event name)")?;
        let start = chart
            .start
            .as_deref()
            .context("--chart incident needs --start <column> (the event time)")?;
        check("--start", start)?;
        for (flag, col) in [("--color", &chart.color), ("--id", &chart.id)] {
            if let Some(c) = col {
                check(flag, c)?;
            }
        }
    }
    if chart.kind == "sequence" {
        // One row per message: --from, --to and --label (the message text) are
        // required; every optional column flag must exist if named.
        let from = chart
            .from_participant
            .as_deref()
            .context("--chart sequence needs --from <column> (the source participant)")?;
        check("--from", from)?;
        let to = chart
            .to_participant
            .as_deref()
            .context("--chart sequence needs --to <column> (the destination participant)")?;
        check("--to", to)?;
        chart
            .label
            .as_deref()
            .context("--chart sequence needs --label <column> (the message text)")?;
        // (--label column existence is validated generically above.)
        for (flag, col) in [
            ("--message-type", &chart.message_type),
            ("--from-type", &chart.from_type),
            ("--to-type", &chart.to_type),
            ("--group", &chart.group),
            ("--group-branch", &chart.group_branch),
        ] {
            if let Some(c) = col {
                check(flag, c)?;
            }
        }
    }
    if chart.kind == "topology" {
        let from = chart
            .from_participant
            .as_deref()
            .context("--chart topology needs --from <column> (the source node id)")?;
        check("--from", from)?;
        if let Some(to) = chart.to_participant.as_deref() {
            check("--to", to)?;
        }
        for (flag, col) in [
            ("--from-type", &chart.from_type),
            ("--to-type", &chart.to_type),
            ("--from-port", &chart.from_port),
            ("--to-port", &chart.to_port),
            ("--color", &chart.color),
        ] {
            if let Some(c) = col {
                check(flag, c)?;
            }
        }
        for (flag, columns) in [
            ("--from-within", &chart.from_within),
            ("--to-within", &chart.to_within),
            ("--from-mark", &chart.from_marks),
            ("--to-mark", &chart.to_marks),
        ] {
            for column in columns {
                check(flag, column)?;
            }
        }
        if chart.to_participant.is_none()
            && (chart.label.is_some() || chart.to_port.is_some() || chart.to_type.is_some())
        {
            bail!("--chart topology needs --to when connection or destination fields are used");
        }
        if let Some(value) = chart.direction.as_deref()
            && !matches!(value, "right" | "down")
        {
            bail!("--direction must be 'right' or 'down' (got '{value}')");
        }
        if let Some(value) = chart.routing.as_deref()
            && !matches!(value, "orthogonal" | "metro")
        {
            bail!("--routing must be 'orthogonal' or 'metro' (got '{value}')");
        }
        if let Some(value) = chart.spacing.as_deref()
            && !matches!(value, "compact" | "comfortable")
        {
            bail!("--spacing must be 'compact' or 'comfortable' (got '{value}')");
        }
    }
    let options = ChartOptions::from(chart);
    let column_type = |name: &str| {
        rows.iter().find_map(|row| {
            (row.get("column_name").and_then(Value::as_str) == Some(name))
                .then(|| row.get("column_type").and_then(Value::as_str))
                .flatten()
                .map(str::to_ascii_uppercase)
        })
    };
    match options {
        ChartOptions::Timeline(options) => options.validate(&check, &column_type),
        ChartOptions::Flame(options) => options.validate(&check, &column_type),
        ChartOptions::Other => Ok(()),
    }
}

/// Typed views over wire options whose validation has a distinct contract.
enum ChartOptions<'a> {
    Timeline(TimelineOptions<'a>),
    Flame(FlameOptions<'a>),
    Other,
}

impl<'a> From<&'a Chart> for ChartOptions<'a> {
    fn from(chart: &'a Chart) -> Self {
        match chart.kind.as_str() {
            "timeline" => Self::Timeline(TimelineOptions {
                lane: chart.lane.as_deref(),
                label: chart.label.as_deref(),
                start: chart.start.as_deref(),
                end: chart.end.as_deref(),
                duration: chart.duration.as_deref(),
                color: chart.color.as_deref(),
                id: chart.id.as_deref(),
                depends_on: chart.depends_on.as_deref(),
            }),
            "flame" => Self::Flame(FlameOptions {
                stack: chart.stack.as_deref(),
                weight: chart.value.as_deref(),
                direction: chart.direction.as_deref(),
            }),
            _ => Self::Other,
        }
    }
}

enum TimelineExtent<'a> {
    End(&'a str),
    Duration(&'a str),
}

struct TimelineOptions<'a> {
    lane: Option<&'a str>,
    label: Option<&'a str>,
    start: Option<&'a str>,
    end: Option<&'a str>,
    duration: Option<&'a str>,
    color: Option<&'a str>,
    id: Option<&'a str>,
    depends_on: Option<&'a str>,
}

impl TimelineOptions<'_> {
    fn validate(
        &self,
        check: &impl Fn(&str, &str) -> Result<()>,
        column_type: &impl Fn(&str) -> Option<String>,
    ) -> Result<()> {
        // Core columns must be named and must exist.
        let lane = self
            .lane
            .context("--chart timeline needs --lane <column> (the row / resource label)")?;
        check("--lane", lane)?;
        self.label
            .context("--chart timeline needs --label <column> (the bar text)")?;
        // (--label column existence is validated generically above.)
        let start = self
            .start
            .context("--chart timeline needs --start <column>")?;
        check("--start", start)?;
        let extent = match (self.end, self.duration) {
            (Some(_), Some(_)) => {
                bail!("--chart timeline takes either --end or --duration, not both")
            }
            (None, None) => bail!(
                "--chart timeline needs --end <column> or --duration <column> (numeric seconds)"
            ),
            (Some(e), None) => TimelineExtent::End(e),
            (None, Some(d)) => TimelineExtent::Duration(d),
        };
        match extent {
            TimelineExtent::End(end) => check("--end", end)?,
            TimelineExtent::Duration(duration) => check("--duration", duration)?,
        }
        for (flag, col) in [
            ("--color", self.color),
            ("--id", self.id),
            ("--depends-on", self.depends_on),
        ] {
            if let Some(c) = col {
                check(flag, c)?;
            }
        }
        let is_temporal =
            |t: &str| t.contains("TIMESTAMP") || t.contains("DATE") || t.contains("TIME");
        let is_numeric = |t: &str| {
            [
                "INT", "DEC", "DOUBLE", "FLOAT", "REAL", "HUGEINT", "NUMERIC", "BIGINT",
            ]
            .iter()
            .any(|k| t.contains(k))
        };
        if let TimelineExtent::End(end) = extent
            && let (Some(st), Some(et)) = (column_type(start), column_type(end))
        {
            let st_temporal = is_temporal(&st) && !is_numeric(&st);
            let et_temporal = is_temporal(&et) && !is_numeric(&et);
            if st_temporal != et_temporal {
                bail!(
                    "--chart timeline: --start ({start}: {st}) and --end ({end}: {et}) must both be \
                     numeric (relative seconds) or both be timestamps"
                );
            }
        }
        // --duration is numeric seconds — a temporal column would silently render
        // every bar empty (Number(timestamp) is NaN), so reject it up front.
        if let TimelineExtent::Duration(dur) = extent
            && let Some(dt) = column_type(dur)
            && is_temporal(&dt)
            && !is_numeric(&dt)
        {
            bail!(
                "--chart timeline: --duration ({dur}: {dt}) must be numeric seconds, not a timestamp"
            );
        }
        Ok(())
    }
}

struct FlameOptions<'a> {
    stack: Option<&'a str>,
    weight: Option<&'a str>,
    direction: Option<&'a str>,
}

impl FlameOptions<'_> {
    fn validate(
        &self,
        check: &impl Fn(&str, &str) -> Result<()>,
        column_type: &impl Fn(&str) -> Option<String>,
    ) -> Result<()> {
        let stack = self.stack.context(
            "--chart flame needs --stack <column> (a ';'-separated stack, root first, or a LIST column)",
        )?;
        check("--stack", stack)?;
        let st = column_type(stack).unwrap_or_default();
        if !matches!(st.as_str(), "VARCHAR" | "TEXT" | "VARCHAR[]" | "TEXT[]") {
            bail!(
                "--chart flame: --stack ({stack}: {st}) must be a ';'-separated VARCHAR or a VARCHAR[] list"
            );
        }
        if let Some(v) = self.weight {
            let vt = column_type(v).unwrap_or_default();
            if !crate::introspect::is_numeric(&vt) {
                bail!(
                    "--chart flame: --value ({v}: {vt}) must be numeric (the sample count/weight)"
                );
            }
        }
        if let Some(value) = self.direction
            && !matches!(value, "up" | "down")
        {
            bail!(
                "--chart flame: --direction must be 'up' (flame) or 'down' (icicle), got '{value}'"
            );
        }
        Ok(())
    }
}
