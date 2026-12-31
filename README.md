# muckdb

muckdb runs the [DuckDB](https://duckdb.org) CLI for you and adds a live web
view. Run `muckdb` exactly like you'd run `duckdb` — every argument is passed
straight through — and muckdb quietly does two extra things:

1. **Self-serves a live web view.** The first time you run it (or any time you
   run `muckdb --display`), it launches a background daemon that serves a web UI
   on **port 11000**. It binds **127.0.0.1** by default (the console exposes every
   database muckdb has touched); set `MUCKDB_BIND=0.0.0.0` on the daemon to open
   it to your LAN, where it's advertised over **mDNS** for discovery.
2. **Keeps a live ledger.** Every invocation is recorded for seven days, and whenever a command
   touches a database, the web view presents that database's tables — rows
   (with search, facets, sorting, pagination; nested LIST/STRUCT/MAP values
   render as compact chips that expand on click), a tabbed **stats** workbench
   (**per column** histograms; a directional **correlation** matrix scoring how
   well each column predicts each other; **time series** overviews with smoothed
   trendlines, a tunable distance-from-trend **outlier list**, drag-to-filter
   range selection and a time-column picker; and **junk data** detection —
   constants, all-NULLs, sparse columns, exact duplicates), schema, a SQL query
   editor, and CSV/JSON export —
   updating in real time over a WebSocket. It also hosts **sessions** (see below).

It's a drop-in for the duckdb CLI, so exit codes, the interactive shell, and
piping all behave exactly as before.

## Install

```sh
brew install nickkaltner/muckdb/muckdb
```

This taps `nickkaltner/homebrew-muckdb` and installs a prebuilt binary. The
`duckdb` CLI is pulled in as a dependency (muckdb shells out to it).

### Agent skill

muckdb bundles an agent skill that teaches coding agents how to drive it
(sessions, tiles, JSON introspection). Install it into your skills directory:

```sh
muckdb skill install     # → ~/.agents/skills/muckdb/SKILL.md (linked from ~/.claude)
muckdb skill install -f  # update it and recreate the Claude link
muckdb skill uninstall   # remove it again
```

### From source

```sh
cargo install --path .
# or
cargo build --release   # binary at target/release/muckdb
```

Requires the `duckdb` binary on your `PATH`.

## Usage

```sh
muckdb                       # interactive duckdb shell (+ starts the daemon)
muckdb mydata.db             # open a database (it appears in the web view)
muckdb mydata.db -c "SELECT 42"
muckdb -json :memory: -c "SELECT 1"

muckdb --display             # ensure the daemon is up and open the web view
muckdb --status              # is the daemon running?
muckdb --stop                # stop the daemon

muckdb ls databases          # read state back as JSON (also: tables <db>,
muckdb ls sessions           #   sessions, session <id>, history [--limit N])
```

Then open <http://localhost:11000>. (With `MUCKDB_BIND=0.0.0.0`, other devices
can find `muckdb` via mDNS: `avahi-browse _muckdb._tcp` on Linux,
`dns-sd -B _muckdb._tcp` on macOS.)

## Sessions (agent dashboards)

A **session** is a named dashboard of **tiles** (panels) that a coding agent can
post to from the CLI and update by name. Tiles are authored markdown/Mermaid or
**data views** — backed by a duckdb view or inline SQL — rendered as a chart and
explorable as a faceted search. Set `MUCKDB_SESSION` and your commands are also
grouped under that session in the ledger.

Data tiles show up to **10,000 rows** by default, for both views and inline SQL.
Pass `--limit N` to `session tile` to change a tile's positive row limit. Partial
results show a notice; use an ordered, aggregated or deliberately sampled query
when the full result would be too large to display.

On a table tile, `--accent-max revenue,orders` and `--accent-min latency` colour
the highest or lowest numeric value in each named column with the theme accent
(including ties).
Extremes update with the tile's text filter and are calculated from fetched
rows before the 20-row display cutoff. If the tile hits its row limit, the
comparison covers only that partial result.

Markdown tiles can contain live scalar SQL values:

```sh
muckdb session post analysis --name totals --db /absolute/path/report.duckdb \
  --md 'Orders: **{{sql: SELECT count(*) AS orders FROM orders}}**'
```

Expressions run read-only and must return exactly one row and one column; errors
are shown rather than silently choosing the first result. NULL renders as `—`.
Numeric aliases use database-wide column formats. Expressions in backticks or
fenced code stay literal, and query results are inserted as plain text. Use them
in prose and table cells, not link destinations. Live values and chart data
refresh after completed muckdb SQL invocations; reload after external writes.
Markdown tile databases travel with session exports. Static captions and
interpretation still need updating when conclusions change.

Markdown tiles can also render one image per read-only SQL result:

```sh
muckdb session post analysis --name preview --db /absolute/path/report.duckdb --md - <<'MD'
![Latest widget preview]({{image: SELECT image_blob FROM widget_images ORDER BY captured_at DESC LIMIT 1}})
MD
```

The image query must return exactly one row and one column. It may return an
image `BLOB` (PNG, JPEG, GIF, WebP, BMP, AVIF, or SVG), an `http(s)` image URL,
or a base64 `data:image/...` URI. Image queries are read-only and are kept out
of raw HTML, so database content cannot inject markup into the dashboard.

```sh
muckdb session create analysis --title "Pond analysis" \
  --agent-session "$CODEX_THREAD_ID"

# durable datasource provenance and agent handoff (Markdown; read before edits)
muckdb session context analysis read
muckdb session context analysis save --md "# Data sources\n\n- mydb.db: local analysis database."

# a markdown panel (text or - for stdin)
muckdb session post analysis --name notes --title Notes \
  --md "# Findings\n\n- pH trends **down** over time"

# authored structure stays in its natural Mermaid form (file or stdin)
muckdb session mermaid analysis --name architecture --title Architecture \
  --source architecture.mmd --caption "Service topology and dependencies."

# a model diagram with a repeated block, residual paths and side modules
muckdb session ml-architecture analysis --name model --title "Qwen3 8B" \
  --source examples/ml-architecture-qwen3-8b.json \
  --caption "Bottom-to-top token path; one transformer block represents 36 repeats."

# a data panel from a duckdb view, charted as a bar; --trend overlays a
# smoothed trendline (single-series bar/line/area/scatter)
muckdb mydb.db -c "CREATE VIEW by_species AS SELECT species, count(*) n FROM readings GROUP BY 1"
muckdb session tile analysis --name species --db mydb.db --view by_species \
  --chart bar --x species --y n --title "By species" --trend

# a line chart can shade an interval between lower/upper confidence columns;
# keep those columns out of --y so they are not also drawn as boundary lines
muckdb session tile analysis --name forecast --db mydb.db --view forecast_series \
  --chart line --x day --y actual,forecast --band lower_90,upper_90 \
  --title "Forecast with confidence band"

# or straight from inline SQL, as a scatter
muckdb session tile analysis --name temp --db mydb.db \
  --sql "SELECT temp_c, ph FROM readings" --chart scatter --x temp_c --y ph

# a collaborative todo list uses an updateable table with the fixed columns
# item_description, full_description, status, and completed_at
muckdb session tile analysis --name todos --db mydb.db \
  --view collaborative_todos --chart todo --title "Todo"

muckdb session list
muckdb session hide analysis --tile temp   # restore with --restore
muckdb session rm analysis --tile temp     # or: rm analysis (whole session)

# capture the dashboard (or one tile) as a PNG — lets an agent *see* the result
muckdb session screenshot analysis --tile species --out species.png

# move a dashboard between machines: a .muckdb is a zip of the session plus
# full snapshots of every database its tiles reference (and their formats)
muckdb session export analysis                # writes ./analysis.muckdb
muckdb session import analysis.muckdb        # imports; name collisions get -2
```

`--agent-session` records the creating agent's conversation/thread UUID and
returns it as `agent_session` from `muckdb ls session <id>`. Set
`MUCKDB_SESSION=analysis` while working: muckdb updates the session's neutral
`thread_id` and its `thread_provider` from `MUCKDB_THREAD_ID` +
`MUCKDB_THREAD_PROVIDER`, Codex's `CODEX_THREAD_ID`, or Claude Code's
`CLAUDE_CODE_SESSION_ID` on every command, so integrations can address the
conversation currently working on the dashboard without guessing an ID format.

Re-running `post`/`mermaid`/`ml-architecture`/`tile` with the same `--name` updates that tile in place; the
dashboard updates live. Charts: `bar | line | area | scatter | pie | table |
heatmap | todo` (a todo is a collaborative checklist backed by an updateable
table; hover an item to set pending, skipped, success, or failure). A heatmap takes two categorical axes — `--x` and `--y` — plus a
`--value` column, one row per pair, and shades each cell by value —
`--no-values` colours cells without printing the figures). `box` draws one
box-and-whisker per row on a shared scale: `--x` labels each box, `--y` takes
five columns in order `min,q1,median,q3,max`, and `--desc` adds a per-box note.
`probability` estimates one density curve per `--x` group on a shared scale,
without assuming a normal shape. Pass exactly one raw numeric observation
column in `--y` (one row per sample); skew, tails, and multiple peaks remain
visible. `--desc` adds a per-distribution note. Use `box` when you only have
five-number summaries instead.
Table tiles show the first 20 rows and carry a filter box in their title bar —
typing narrows the rows to those containing the text in visible columns.

Use the **Tile settings** gear to show, hide, or reorder table columns, or to
reorder chart keys and pin them to theme palette slots. The modal previews your
changes before saving them to the session.

```sh
muckdb session settings analysis --tile widgets
muckdb session settings analysis --tile widgets --patch '{"hidden_columns":["id"],"column_order":["name","amount"]}'
muckdb session settings analysis --tile forecast --patch '{"key_order":["p99","p50"],"palette_slots":{"p99":3}}'
muckdb session settings analysis --tile forecast --reset
```

A patch changes only the fields supplied. Lists replace their previous values.
Keys absent from an order list follow in their natural order. Palette slots
range from 1 to 8. Use `null` for a key's slot to return it to automatic colour.
Settings survive reposts of the same chart type.
Each data tile has an **explore** button that opens the view in the faceted
table explorer, and every panel has a **copy-image** button that puts a PNG of
the rendered panel on the clipboard, plus an **✕** that hides it into a *trash*
section of the contents sidebar. Hidden panels stay hidden across viewers and
reposts. Restore one from the sidebar, or use
`muckdb session hide analysis --tile temp --restore` from the CLI.

On wide screens, open **contents** and drag an entry to reorder its panel.
Focus an entry and press **↑ / ↓** to reorder with the keyboard. Click an
entry or press **Enter** to jump to its panel. The saved order updates the main dashboard and other viewers, and
survives reloads. Section headings move individually; hidden panels stay in trash.

Mermaid tiles store authored diagram source directly in the session JSON. Use
them when the information is naturally structural—flowcharts, trees, state
machines, architecture sketches, or hand-authored sequences—rather than rows to
query. Their **edit** button opens a source workspace with validated live preview;
save writes the source back to the session. Rendering uses a bundled Mermaid
runtime in strict mode and works offline. Keep relational/generated sequences as
DuckDB-backed `--chart sequence` tiles so they remain explorable and refreshable.

`--chart topology` turns an edge-list view into a stable, transit-style network
map. Bind node IDs with `--from`/`--to`, node names and types with
`--from-label`/`--to-label` and `--from-type`/`--to-type`, and connection text
with `--label`, `--from-port`, and `--to-port`. Nested containment uses
`--from-within`/`--to-within` (for example `country,region,metro,dc`); independent
attributes such as availability zone or diversity domain use
`--from-mark`/`--to-mark`. See the installed skill for the full schema and
layout controls. Topology tiles default to **Wide**, placing local services left
of externally connected services and independent areas side by side. Connected
chains of areas also run horizontally, with separate internal wiring. Switch to
**1 column** or **2 columns** at the top of the tile; the browser remembers the
choice. Connections are bidirectional, without arrowheads, and label colours
stay matched to their lines when hovered.

Numeric x columns on `line` and `area` charts use a linear axis, preserving
spacing between values with readable ticks. Dense categorical line charts skip
crowded labels while retaining all points.

`session screenshot` renders through a local headless
Chromium — install chromium/chrome/brave/edge, or point `MUCKDB_BROWSER` at a
browser binary. The image auto-fits the rendered content height. Use
`session screenshot analysis --theme paper` to choose a capture theme; the API
accepts `&theme=paper` too. Without a theme, captures use the default `hearth`.

**Try it:** `./demo.sh` seeds sample data (sales, a regular sensor series, and an
irregular event stream) and builds a demo dashboard, then prints the URL.

## Column formats (units, timezones, links)

Attach a display format to a column and it applies everywhere that column
appears — tables, facets, stats, charts, session tiles. Formats live in a
muckdb-side registry (works on read-only databases) or in a DuckDB column
comment (`COMMENT ON COLUMN t.c IS 'muckdb:{"prefix":"$","decimals":2}'`),
with the registry winning. The schema view shows each column's format.

```sh
muckdb format mydb.db revenue --currency USD        # → $1,234.56 USD
muckdb format mydb.db latency --suffix ' ms' --decimals 0
muckdb format mydb.db created_at --tz Australia/Brisbane   # or local / utc
muckdb format mydb.db ts_ms --epoch ms              # numeric epoch → timestamp
muckdb format mydb.db revenue --clear
muckdb format list [mydb.db]
```

### Link columns

`--link` turns a column's cells into hyperlinks (rows view, query results,
session `table` tiles). The URL and the optional `--link-title` are
**templates**: `{value}` is this column's value and `{any_column}` pulls any
other column of the same row — so one URL can carry, say, a company uuid *and*
a user uuid:

```sh
muckdb format app.db user_uuid \
  --link 'https://admin.example.com/companies/{company_uuid}/users/{value}' \
  --link-title 'user {value}'
```

Substitutions in the URL are percent-encoded by default (`{name:raw}` injects
verbatim); in the title they're verbatim by default (`{name:url}`
percent-encodes). A `{name}` matching no column is left as literal text, and
NULLs substitute as empty strings. Without `--link-title` the link text is the
column's formatted value, so `--currency USD --link …` renders a clickable
`$1,234.56 USD`. Comment form:
`muckdb:{"link":"https://…/{value}","link_title":"open {name}"}`.

## How it works

- **CLI role** (the default): muckdb ensures the daemon is running, appends a
  record of the invocation to a shared on-disk log, then runs `duckdb` with your
  arguments, inheriting stdin/stdout/stderr.
- **Daemon role**: a detached background process (`nohup`-style) running an
  [axum](https://github.com/tokio-rs/axum) HTTP + WebSocket server, advertising
  itself over mDNS, watching the log file, and pushing updates to the browser.
- **Shared store**: an append-only JSONL file under your data directory
  (`~/.local/share/muckdb/history.jsonl` on Linux,
  `~/Library/Application Support/muckdb/` on macOS). The CLI and daemon are
  decoupled — the CLI never talks to the daemon directly. The daemon trims
  records older than seven days on startup and once per day while running.
- **Database views**: the daemon reads databases by shelling out to
  `duckdb -readonly -json`, so reads go through the same CLI you'd use by hand.
- **Database coordination**: muckdb commands and UI operations share a per-database
  advisory lock in a persistent `<database>.muckdb.lock` sidecar beside the
  database. Keep that file in place; deleting it can break coordination. Existing
  lock files can be opened read-only; creating one requires a writable database
  directory. Read-only operations can run together; read-write operations wait
  until other operations finish. Pass `-readonly` for CLI queries that only read.
  An interactive read-write shell holds its lock until you exit. Direct `duckdb`
  clients, older muckdb builds, and databases attached inside arbitrary SQL do
  not participate; DuckDB lock errors remain possible for those accesses.
- **Restricted environments**: ordinary CLI database commands continue with a
  warning if the daemon cannot be reached or started, its binary differs, or the
  history ledger cannot be written. Database locking and DuckDB errors still
  apply. Commands without writable history are not recorded in the live ledger;
  explicit dashboard and daemon commands still report failures.

### API

The daemon also exposes JSON endpoints (handy for other mDNS clients):

| Endpoint | Description |
|----------|-------------|
| `GET /api/state` | history + known databases |
| `GET /api/databases` | databases with ids + existence flags |
| `GET /api/tables?db=PATH` | tables/views in a database |
| `GET /api/preview?db&table&limit&offset&q&filter&sort&dir` | a page of rows (filtered/sorted) |
| `GET /api/facets?db&table&q&filter` | per-column facets (values, numeric range, date range) |
| `GET /api/stats?db&table` | per-column stats + histograms |
| `GET /api/predict?db&table&q&filter` | pairwise column-prediction scores (Spearman ρ², Theil's U, adjusted η²) |
| `GET /api/junk?db&table&q&filter` | column health metrics + exact-duplicate column pairs |
| `GET /api/schema?db&table` | column definitions |
| `GET /api/query?db&sql` | run a read-only query |
| `GET /api/query/export?db&sql&format=csv\|json` | download a query result |
| `GET /api/export?db&table&format=csv\|json&q&filter` | download the filtered set |
| `GET /api/sessions` | session dashboards (summaries) |
| `GET /api/session?id=ID` | one session with its tiles |
| `GET /api/session/export?id=ID` | download a session as a `.muckdb` archive (session + db snapshots) |
| `POST /api/session/import` | install a `.muckdb` archive (raw zip body) |
| `GET /api/shot?session=ID&tile=NAME&theme=NAME&width=W&height=H` | render a session (or one tile) to PNG via headless Chromium |
| `GET /ws` | WebSocket; pushes history + databases + sessions on every change |

The web UI deep-links via clean paths like `/db/<id>/<table>/?view=stats&sort=...`;
the stats tabs deep-link too: `?view=stats&tab=correlation|timeseries|junk`.

## Development

```sh
cargo build
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt --check
```

## License

MIT © Nick Kaltner
