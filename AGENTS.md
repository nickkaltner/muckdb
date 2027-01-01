# Using muckdb (guide for coding agents)

please keep the latest version running whenever possible.

`muckdb` is a drop-in wrapper around the `duckdb` CLI that also runs a live web
UI (default <http://localhost:11000>). Anything you'd run with `duckdb`, run with
`muckdb` instead — same arguments, same stdout/exit codes — and it additionally:

- records every invocation in a live **ledger**,
- lets you browse any database it has touched (rows, search, facets, sorting,
  stats with histograms — plus correlation, time-series and junk-data tabs,
  schema, a SQL query editor, CSV/JSON export), and
- hosts **sessions**: named dashboards of panels you build from the CLI to
  present results to the human.

The first `muckdb` call starts the background server automatically. You don't
need to manage it (`muckdb start` / `--status` / `--stop` / `--display` exist if needed).

**Port.** The daemon defaults to 11000. Override it with `--port <N>` (recorded
in `MUCKDB_PORT` so the spawned daemon and every later CLI call in the same
environment agree), or by setting `MUCKDB_PORT` directly — useful for running an
isolated second instance. (The bind address is set via the `MUCKDB_BIND` env var,
loopback by default; a non-loopback bind exposes every database muckdb has touched
and prints a one-line stderr warning.)
<!-- Keep --port / MUCKDB_PORT documented HERE ONLY (agent-facing). Do NOT add it
to README.md or the installed skill (src/assets/skill/SKILL.md) — it's an
internal/testing knob, not something end users or the skill should reach for. -->

## When to use it

When you've analysed data in duckdb and want to **show the human the result**,
build a session dashboard instead of dumping text. They open one URL and get
live, interactive charts + notes that update as you post more.

## The core workflow

```sh
# 1. Tag your work so commands are grouped under a session in the ledger.
export MUCKDB_SESSION=pond-analysis

# 2. Create the session (optional --title).
muckdb session create pond-analysis --title "Pond analysis"

# 3. Do your duckdb work as normal, creating VIEWS for anything you want to chart
#    or let the human explore. (muckdb == duckdb here.)
muckdb ~/data/ponds.duckdb -c "
  CREATE OR REPLACE VIEW by_species AS
    SELECT species, count(*) AS n FROM readings GROUP BY 1 ORDER BY n DESC;
"

# 4. Post panels. Re-run with the same --name to UPDATE a panel in place.
muckdb session post pond-analysis --name summary --title Summary \
  --md "# Pond analysis\n\n**5 species**, ~240 readings. pH trends **down**."

muckdb session tile pond-analysis --name species --title "By species" \
  --db ~/data/ponds.duckdb --view by_species --chart bar --x species --y n

# 5. Tell the human to open the dashboard:
#    http://localhost:11000/session/pond-analysis/
```

## Command reference

```
muckdb session create <name> [--title T] [--agent-session UUID]
muckdb session list
muckdb session post <name> --md <text|->  [--name TILE] [--title T]
muckdb session mermaid <name> --name TILE (--source FILE|- | --mmd TEXT|-) [--title T] [--caption C]
muckdb session section <name> --name TILE --title HEADING
muckdb session context <name> <read|save> [--md <text|->]
muckdb session settings <name> --tile TILE [--patch JSON|- | --reset]
muckdb session move <name> --tile TILE (--up | --down | --to N | --before TILE | --after TILE)
muckdb session tile <name> --name TILE --db <db> (--view V | --sql "SQL")
        [--chart bar|stacked|line|area|scatter|pie|table|heatmap|box|map|timeline|sequence|topology|flame|todo] [--x COL] [--y C1,C2] [--title T] [--caption C]
        [--value COL]  (heatmap: the cell value; --x/--y name the two axes)
        [--no-values]  (heatmap: colour cells only — hover shows the figure)
        [--lat COL] [--lon COL]  (map: latitude/longitude columns; auto-detected from lat/latitude & lon/lng/longitude if omitted)
        [--from-lat COL --from-lon COL --to-lat COL --to-lon COL]  (map: draw each row as a connection/arc between two points)
        [--from-label COL --to-label COL]  (map connections: name each endpoint marker — the place at each end — shown on marker hover; auto-detects from_city/to_city etc.)
        [--label COL]  (map: per-point label in the hover tooltip; for a connections map, the arc's label; timeline: the text drawn in each bar; sequence: the message text)
        [--desc COL]   (box: a per-box note column; --y is min,q1,median,q3,max)
        [--lane COL]   (timeline: the horizontal lane/row each bar belongs to)
        [--start COL] [--end COL] [--duration COL]  (timeline: bar start, and its end OR a numeric-seconds duration)
        [--color COL]  (timeline: colour bars by this category value, adds a legend)
        [--id COL] [--depends-on COL]  (timeline: unique bar id + comma-separated parent id(s) → dependency connectors)
        [--from COL] [--to COL]  (sequence: source/destination participant; --from == --to is a self-message; message text = --label)
        [--message-type COL]  (sequence: sync (default) | reply | async | lost)
        [--from-type COL] [--to-type COL]  (sequence: participant (default) | actor | database | boundary)
        [--group COL]  (sequence: 'kind:label' — loop|opt|alt|par; contiguous equal values = one frame)
        [--group-branch COL]  (sequence: else/and compartment label within a frame)
        [--autonumber]  (sequence: number the messages)
        [--from-within C1,C2] [--to-within C1,C2]  (topology: outermost-to-innermost containment columns)
        [--from-mark C1,C2] [--to-mark C1,C2]  (topology: AZ/diversity/trust/owner badges)
        [--from-port COL] [--to-port COL]  (topology: connection-end labels)
        [--direction right|down] [--routing orthogonal|metro] [--spacing compact|comfortable]
        [--stack COL]  (flame: folded stack 'root;child;leaf' or a LIST column; --value weights each row, --direction down = icicle)
        [--skip-presentation | --include-presentation]  (todo: omit/include in presentation mode; omitted preserves the current setting)
        [--xlabel L] [--ylabel L] [--bars gradient|solid]
        [--target 'VAL|label'] [--threshold 'VAL|label'] [--event 'X|label'] [--trend]
muckdb session screenshot <name> [--tile TILE] [--theme NAME] [--out FILE.png] [--width W] [--height H]
muckdb session export <name> [--out FILE.muckdb]
muckdb session import <file.muckdb>
muckdb session hide <name> --tile TILE [--restore]
muckdb session rm <name> [--tile TILE]
```

- **Link the session to your conversation** with `--agent-session "$CODEX_THREAD_ID"`
  on `create`. The UUID is shown at the top of the session view and returned by
  `muckdb ls session <id>` (`agent_session`).
- **Tiles are keyed by `--name`** within a session — re-posting the same name
  replaces that panel (upsert). Use stable names so updates land in place.
- **Lay the report out, and keep it laid out.** Tiles render in post order;
  `session move` reorders one (`--up`/`--down`, `--to N` for a 1-based position,
  or `--before`/`--after TILE`). The human can also drag an entry in the
  contents sidebar, or focus an entry and use ↑ / ↓. These edits persist to the
  session and update all viewers; read back the current order before reorganising.
  `session section --name S --title "Heading"` adds
  a heading-only tile that renders as a divider in the dashboard and as a section
  header in the contents, grouping the panels after it. A dashboard is a document,
  not an append-only log: **each time you add tiles, re-evaluate the section
  structure and reorganise** (does it need a new section? are related tiles
  adjacent? is the order still a sensible narrative?) with `session section` and
  `session move`, so readability holds as the report grows.
- **Posts are validated against the database.** A missing view, unparseable
  `--sql`, or a `--x`/`--y` that isn't a column of the result fails immediately
  with a "did you mean" suggestion and the available names — fix and re-post.
  `--no-validate` skips the check (e.g. posting before the view exists).
- `--md -` reads the markdown from stdin (good for long/heredoc content). An
  inline `--md "..."` honours `\n`/`\t` escapes (shells leave them literal
  inside double quotes), so `--md "# Title\n\nBody"` renders as real lines.
- A tile is a **view** (`--view`, references a named duckdb view) or **inline
  SQL** (`--sql`). Prefer `--view` for anything the human should be able to drill
  into — view tiles get an **explore** button that opens the faceted table
  explorer; inline-SQL tiles get a **sql** button that shows the formatted query.
- Chart kinds: `bar | stacked | line | area | scatter | pie | table | heatmap | box | map | timeline | sequence | topology | flame | todo`. For
  `bar`/`line`/etc, put aggregation in the view/SQL (one row per x). If the `--x`
  column is a date/timestamp, the chart uses a real time axis automatically, drawn
  on a **UTC wall-clock** so daily/hourly buckets stay on their boundaries (a
  `DATE` day won't skew by the viewer's timezone).
- **Numeric line/area axes** use actual x values and a linear scale, with sparse
  ticks. Use them for optimizer steps, sample counts or frequency sweeps;
  irregular intervals keep their proportional spacing. Dense categorical
  line/area charts skip crowded tick labels while retaining every point.
- **Axis labels**: `--xlabel`/`--ylabel` set the x/y axis titles on any chart.
- **Pick the chart that packs in the most information** — don't default everything
  to single-series bars. `stacked` bars show a total *and* its composition in one
  panel; `area` (and stacked areas with multiple `--y`) show volume and how parts
  evolve over time; `line` is the go-to for **temporal data** (carries trend,
  seasonality, and multiple series on one time axis — prefer it over bars when x is
  continuous time and the *shape* matters); `scatter` shows every raw point;
  `heatmap` crosses two categorical columns and shades each cell by a value
  column — the densest way to show a metric over every (x, y) combination
  (e.g. sites per country x port speed). Shape the view with one row per pair
  (`GROUP BY x, y`) and control axis order with ORDER BY (axes follow row
  order of appearance); `box` draws one box-and-whisker per row on a shared
  scale — the way to compare distributions across groups. `--x` labels each
  box, `--y` takes exactly five columns in order `min,q1,median,q3,max`
  (aggregate in the view: `min(v), quantile_cont(v,0.25), median(v),
  quantile_cont(v,0.75), max(v)`), and `--desc` names a text column whose
  note renders under each label so every box explains itself. `map` plots
  geographic points on a compact ASCII world map: give it `--lat`/`--lon`
  columns (or name them lat/latitude & lon/lng/longitude and they're
  auto-detected), one row per point. Each grid cell with data gets a coloured
  `x` shaded by how many points fall in it, or by the average of `--value` when
  given. Don't pre-aggregate — pass the raw points (one row each); the tile bins
  them into cells itself. `--label COL` names each point in a rich hover tooltip
  (coords, count, value, and the labels of the points in that cell). A toggle at
  the top of the tile switches between the ASCII map and a **hi-fi** SVG world map
  (faded, labelled countries with the same points overlaid); the choice is
  remembered per browser. Both share the same equirectangular projection, so a
  point lands on the same coastline in either mode. **Connections/flows:** give a
  map four endpoint columns (`--from-lat`/`--from-lon`/`--to-lat`/`--to-lon`,
  one connection per row) and each row is drawn as a fluid semi-transparent arc
  between two markers — the same data overlay (markers + arcs + labels) is drawn
  over the ASCII backdrop or the hi-fi world map (whose sea has a subtle animated
  shimmer). Each arc stops just short of its markers (a small margin), takes the
  shorter way round the globe (wrapping the date line when that's closer), and its
  opacity scales with `--value` (line width is uniform). `--label` names each arc;
  labels render on a top layer with a subtle rounded pill and shift vertically to
  avoid overlapping (a leader line is drawn when one is moved). Hovering an arc or
  its label shows the same tooltip. Name each endpoint **marker** (the place at
  each end — a distinct thing from the arc's `--label`) with `--from-label`/
  `--to-label`; hovering a marker then shows that place name (they auto-detect
  `from_city`/`to_city` etc. when the flags are omitted). Themes control the arc look (opacity, connect-
  gap, arc-vs-straight, label-pill fill) — see the `arcOpacity`/`arcGap`/
  `roundLinks`/`labelBg` theme keys.
- **`timeline`** lays each view row out as a **bar** on a shared time axis, grouped
  into labelled **lanes** — muckdb's Gantt / OpenTelemetry-trace / incident view.
  One row = one bar; lane order follows first appearance (control with `ORDER BY`).
  Required: `--lane` (the row/resource, labelled in the left gutter), `--label`
  (text in the bar), `--start`, and exactly one of `--end`/`--duration`
  (`--duration` is numeric **seconds**). Optional: `--color COL` colours bars by a
  category and adds a legend (default is one palette colour per lane); `--id` +
  `--depends-on` (comma-separated parent ids) draw right-angle dependency
  connectors that cross lanes; `--event 'X|label'` adds dashed markers.
  **The axis is auto-detected:** numeric start/end → a relative-seconds axis
  (`0s`, `2m 15s`); timestamp/date → an absolute axis. **Naive timestamps are
  UTC and the axis shows the UTC wall-clock by default — not auto-local.** Set
  `muckdb format <db> <startcol> --tz local` (or an IANA zone) to shift the axis to
  that zone; the hover readout then also shows the UTC instant. The bottom axis
  draws tick marks on regular round intervals sized to the width and drops any
  label that would overlap. Overlapping bars in a lane stack into **sublanes**
  automatically. Markers show their labels in a band **above** the lanes (with a
  small triangle at the top of each), stacked if they'd collide, and are a distinct
  colour from the orange hover cursor (theme via the `--tl-marker-color/-width/-dash/-opacity`
  CSS vars). Hover anywhere for a cursor + time (local **and** UTC when `--tz` is
  set); hover a bar for a tooltip with label/lane/start→end/duration/category
  **plus every other row column** through its format — so a `--link` on an
  id/reference column becomes a clickable link in the tooltip. Supports the
  full-width toggle like tables. Shape the view as one row per bar; put a
  `--color` category, `--id`/`--depends-on`, and any extra tooltip columns in the
  SELECT.
- **`sequence`** shows **interactions between microservices** as a UML
  sequence diagram — one row per message, drawn as an arrow between two
  participant lifelines. Required: `--from`/`--to` (source/destination
  participant; `--from == --to` is a self-message) and `--label` (the message
  text). Optional: `--message-type` (`sync` default | `reply` | `async` |
  `lost`); `--from-type`/`--to-type` (`participant` default | `actor` |
  `database` | `boundary`); `--group 'kind:label'` (`loop`/`opt`/`alt`/`par` —
  contiguous rows with the same value become one frame) plus `--group-branch`
  for an else/and compartment inside that frame (groups are single-level, no
  nesting); `--autonumber` numbers the messages. Message order follows row
  order (`ORDER BY`); participant order follows first appearance, and a
  participant's type is fixed by the type on the row where it first appears.
  Every sequence tile gets a **mermaid** button that copies a mermaid.js
  `sequenceDiagram` to the clipboard — since mermaid has no database/boundary
  shape, those export as `participant` with a preceding `%% database`/
  `%% boundary` comment (`actor` exports as `actor`). Keep to **~6
  participants** (fixed-width columns); split a larger flow into several tiles.
- **`topology`** draws networks and service architecture as a nested transit
  schematic. One row is one connection: `--from` is required, `--to` may be
  NULL for an isolated node; `--from-label`/`--to-label` name nodes,
  `--label` names the connection, and `--from-port`/`--to-port` label its ends.
  Multiple node types may be comma-separated in `--from-type`/`--to-type`.
  `--from-within`/`--to-within` take successive outermost-to-innermost columns
  such as `country,region,metro,dc` or `zone,dmz`. Keep orthogonal metadata out
  of that tree: `--from-mark`/`--to-mark` accept arbitrary badge columns such as
  availability zone, diversity domain, owner, or trust boundary. `--color`
  colours connection classes. Services stack vertically within each group by
  default, in first-appearance order. Use an explicit `--direction right` for
  horizontal service chains, or `--direction down` for downward flow with peer
  groups beside one another. Enclosures contain their internal wiring. Hovering
  a link or its label highlights both; displaced labels have attachment leaders.
  Compact labels avoid tracks and are included in the diagram bounds.
  Layout controls are `--direction right|down`,
  `--routing orthogonal|metro`, and `--spacing compact|comfortable`.
- **`flame`** draws a flame graph from root-first stacks. Prefer a
  `VARCHAR[]` LIST column (`['main','run','a']`) for `--stack`: frame names
  remain exact, including spaces and semicolons. Folded VARCHAR strings
  (`main;run;a`) remain supported for imports, but cannot represent semicolons
  inside a frame name. Use qualified names (module/function/source location)
  when different functions share a display name; frames merge by exact name
  within the same parent.
  `--value` is the positive **exclusive weight of that exact stack**, default
  one sample per row. The chart adds descendants automatically: stacks
  `['main','run','a']=60`, `['main','run','b']=30`, and `['main','run']=30`
  make `run` total 120, with self weight 30 and a gap above that part of its box.
  Do not supply 120 for the parent row: that would count the children twice.
  For trace spans, use exclusive duration, not inclusive span duration.
  Duplicate stacks are summed in DuckDB before the distinct-stack `--limit`
  (default 10000). If that limit is exceeded, the chart asks you to increase
  it or filter the source; it does not display partial percentages.
  Keep raw timestamp/thread/profile observations if you need those filters
  later, and expose stacks plus weights through a view. For example:
  `SELECT stack, count(*) AS samples FROM profile_samples GROUP BY stack`.
  Root is at the bottom by default; `--direction down` draws an icicle.
  Click frames or breadcrumbs to zoom; **reset zoom** restores the overview.
  Small branches are hidden only in the current layout and can be revealed
  by zooming into their parent. Hover shows total, self, percentage of all,
  and percentage of parent through the weight column's display format.
- **Bar fill**: `--bars solid` gives each bar its own palette colour — use it for
  categorical x (methods, status codes, regions). `--bars gradient` (default for a
  single series) suits continuous/over-time data. Colours come from the theme.
- **Show values on bars** when a chart has a small number of bars and readers
  need exact values at a glance. Leave labels off on dense charts or when the
  shape is the main point. Hover tooltips still show the values. For bar charts,
  use **Tile settings → Show values on bars**, or run
  `muckdb session settings <session> --tile <tile> --patch '{"bar_values":true}'`.
  Labels use the column's display format. They move inside a bar when space
  outside it is tight, and may be skipped where they would overlap.
- **Caption every chart** with `--caption` (required, not optional) — one line on
  what it shows and the so-what. Pair with `--title` and `--xlabel`/`--ylabel` so
  the panel is self-explanatory; add an adjacent markdown panel for a longer
  description.
- **Daily reporting from timestamps**: bucket to a `DATE` in the view (e.g.
  `ts::DATE AS day` or `date_trunc('week', ts)::DATE`) so there's one row per day
  and bars land on day boundaries — don't plot raw timestamps for per-day charts.
- **Event markers update live**: re-post a tile with the same `--name` plus new
  `--event`/`--target` flags to add or change its markers in place.
- **Sessions are portable**: `session export` bundles the dashboard, full
  snapshots of every database its tiles reference, and their column formats
  into `<name>.muckdb` (a zip); `session import` loads one on any machine (db
  copies land under the data dir in `imports/<id>/`; a name collision gets a
  `-2` suffix). The web UI has an **export** button on the session view and an
  **import** button in the top header.
- `stacked` is a stacked bar: pass multiple `--y` columns (one per series) and
  one row per `--x`; the series stack into each bar's total. Shape the view so
  each series is its own column (e.g. `sum(amount) FILTER (category = 'X')`).
- **Reference lines & markers — use them to draw the eye.** `--target`/`--threshold`
  draw horizontal lines at a y-value (anchor a series against an SLA/budget/limit);
  `--event` draws a vertical line at an x-position (timestamp or category) and is
  the best way to flag an important moment — a deploy, incident, or campaign. Add
  one to essentially every time series. Each is `VALUE` or `VALUE|label`, e.g.
  `--threshold '30|max'`.
- **Y-axis range:** Keep zero for bar charts when bar lengths compare absolute
  magnitudes. Use `--y-range tight` (or tile settings → **Y-axis range → Fit to
  data**) to reveal small differences in rates or measurements, and state in the
  caption that the baseline is truncated. Reference lines remain in range.
- **Trendline — `--trend`** overlays a smoothed trendline (locally-weighted
  regression) on a single-series `bar`/`line`/`area`/`scatter` tile — add it by
  default to records/metric-over-time charts. Ignored on stacked/multi-series tiles.

## Column display formats — set them, always

**Format every numeric column that has a unit.** A bare `4343.33` makes the human
guess (dollars? ms? a count?); `$4,343.33 USD` answers it. Make it a standard step
right after you build your views and before posting tiles — one command per column,
applies everywhere it appears.

Attach a unit/currency/decimal format to a column so facets, charts, stats and
tables render it nicely (e.g. `$4,343.33 USD`):

```
muckdb format <db> <column> [--table T] [--currency USD | --prefix $ --suffix ' USD' --decimals N --thousands --percent] [--tz local|utc|Area/City] [--epoch s|ms|us] [--link URL] [--link-title T] [--clear]
muckdb format list [<db>]
```

A registry entry keyed by column name applies wherever that column appears
(including derived view columns charts plot); `--table` scopes it to one
relation — use the name a tile actually queries (the **view** you post, not the
base table under it). Formats also read from a DuckDB column comment
(`COMMENT ON COLUMN t.c IS 'muckdb:{"prefix":"$","decimals":2,"group":true}'`),
which travels with the database; the registry overrides the comment.

**Timestamps.** Naive DB timestamps are treated as UTC instants. `--tz local`
(or `utc`, or an IANA zone like `Australia/Brisbane`) shows a timestamp column
in that zone in tables, facets and stats — and a chart with that column on x
draws its time axis in the same zone. Without a `--tz`, time axes render the
UTC wall clock so daily/hourly buckets stay on their boundaries. `--epoch
s|ms|us` marks a numeric column as an epoch so it displays and charts as time
(columns with time-ish names and plausible epoch values are auto-detected).
Time axes are granularity-aware: DATE or midnight-truncated columns never show
hour ticks, first-of-month data ticks monthly, and hourly axes get a bold date
label at each day boundary.

**Links — `--link` / `--link-title`.** Turn a column's cells into hyperlinks
(rendered in the rows view, query results and session `table` tiles; visible in
the schema tab's format column). **Add a link to every column where it makes
sense, as routinely as you format numeric columns** — any id/uuid/slug/reference
that maps to an admin portal, ticket, repo, PR, dashboard or object store turns a
flat table into a launchpad. Both flags take a **template** with the same
substitution system:

```sh
muckdb format app.db user_uuid \
  --link 'https://admin.example.com/companies/{company_uuid}/users/{value}' \
  --link-title 'user {value}'
```

- `{value}` — this column's value; `{any_column}` — the value of **any other
  column in the same row** (e.g. inject a company uuid *and* a user uuid into
  one URL, as above).
- **Encoding**: in `--link` every substitution is percent-encoded by default —
  append `:raw` (`{path:raw}`) to inject verbatim (a column that already holds
  a path/query fragment). In `--link-title` substitutions are verbatim by
  default — append `:url` (`{q:url}`) to percent-encode. Both modifiers work
  in both templates.
- A `{name}` matching no column is left as literal text; NULLs substitute as
  empty strings. `--link-title` is optional — the link text defaults to the
  column's (formatted) value, so `--currency USD --link ...` shows a clickable
  `$1,234.56 USD`.
- As a column comment: `muckdb:{"link":"https://…/{value}","link_title":"open {name}"}`.

## Inspecting state (read it back as JSON)

To understand what muckdb is currently showing — without starting the server —
use the read-only `ls` commands. They print JSON, so you can parse them:

```
muckdb ls databases          # [{id, path, exists}] for every db muckdb has seen
muckdb ls tables <db>         # tables + views in a database ({name, is_view, ...})
muckdb ls sessions           # every session with its tiles
muckdb ls session <id>       # one session (tiles: names, types, charts, views)
muckdb ls history [--limit N]  # the command ledger (args, exit codes, session tag)
```

Use these to check a session's current tiles before updating one, to find a
database's `id` (for building a `/db/<id>/…` link), or to see what the human has
been running.

**See what the human actually looks at.** Session JSON from `ls sessions` /
`ls session <id>` includes an `activity` block recorded from the web UI:
per-session `views`/`last_viewed`, and per-tile `zooms`/`explores`/`last`.
Use it to adapt: a session with many views is worth keeping polished; a tile
the human zooms or explores repeatedly deserves more depth; a tile with zero
interactions across many views is a hint to present that data differently.

## Screenshots — see what you built

`muckdb session screenshot <name> [--tile TILE] [--theme NAME] [--out F.png]` renders the
session (or one tile) exactly as the web UI shows it and writes a PNG — read the
file to check your dashboard looks right. Pass `--theme paper` (or another theme name)
to choose the capture theme; `/api/shot` accepts the same name as `&theme=paper`.
Omit `--tile` for the whole dashboard;
the height auto-fits the content. Needs a Chromium-based browser (chromium/
chrome/brave/edge, or `MUCKDB_BROWSER=/path`). The same render is available as
`GET /api/shot?session=<id>&tile=<name>` (`image/png`) and behind the copy-image
button on every panel in the web UI. The web UI header also has a **poster**
button that downloads a single PNG of the whole dashboard (rendered in-browser),
and **table tiles have a full-width toggle** (the horizontal-expand icon) that
breaks the tile out of the centred column so every column is visible.

## Good habits

- **Keep session databases somewhere durable.** Tiles keep pointing at the
  `--db` path they were posted with; a db created under `/tmp` or a session
  scratchpad breaks the dashboard ("database does not exist") when that dir is
  cleaned. Use the project dir or a stable data dir (e.g.
  `~/.local/share/muckdb/data/`) — `session tile` warns on temp paths.
- **Aggregate in SQL, not in the chart.** A tile plots rows as-is, so write the
  view to return exactly the series you want (`GROUP BY`, `ORDER BY`, a sensible
  `LIMIT`).
- **Order columns most-filterable first, view-only last.** The explorer shows and
  facets columns in `SELECT` order, so lead with the dimensions a human actually
  filters on (status, category, region, name, dates, amounts) and push columns
  that can't be meaningfully filtered to the end — `latitude`/`longitude` (only
  useful on a map) and bare `id`/`uuid` (for viewing/linking, not filtering). Order
  as *filter dimensions → measures → id/coords last*, not `id` first out of habit.
- **Caption and label every tile.** Always pass `--caption`, and on charts
  `--title`/`--xlabel`/`--ylabel` — an unlabelled panel isn't done.
- **Format numeric columns before posting tiles.** Set a `muckdb format` for every
  money/duration/rate/count column a panel will show — see "Column display formats".
- **Link id/reference columns** in the same pass — add a `--link` to every column
  that identifies or references something openable (uuid → admin portal, ticket →
  tracker, repo/PR, object key → storage), so its cells are clickable.
- **Markdown for narrative, charts for data.** Lead with a markdown summary tile
  (prose + a markdown table of the key figures), then supporting chart tiles.
  Never dump raw rows into chat — summarise in a markdown panel and put the data
  in a chart or explorable view tile beside it.
- **Update, don't duplicate.** Keep `--name`s stable across a task; the dashboard
  updates live (WebSocket) each time you post.
- **Hide panels that retain historical context.** When a panel is no longer
  relevant to the current report but preserves useful historical context, hide
  it with `muckdb session hide <session> --tile <name>` so it can be restored
  later. Use `--restore` to bring it back when relevant again.
- **Respect the trash.** The human can trash a panel in the UI; the flag persists
  on the tile (`trashed: true` in `muckdb ls session`) and survives re-posts —
  updating a trashed tile does not resurface it. Hide with
  `muckdb session hide <session> --tile <name>`; add `--restore`
  to bring it back. Delete for real with
  `muckdb session rm <session> --tile <name>`.
- **Todos are collaborative with the human.** A `--chart todo` tile must use an
  updateable `--view` table with `item_description VARCHAR PRIMARY KEY`, nullable
  `full_description VARCHAR`, `status VARCHAR`, and nullable
  `completed_at TIMESTAMP`. Status is `pending`, `skipped`, `success`, or
  `failure`. Check the list regularly—before work, after user interaction, and
  before reporting completion. `full_description` is an optional agent-only
  acceptance instruction (not rendered in the UI); only mark success when it is
  satisfied. Hovering an item exposes all four status controls and records or
  clears its completion time. Its top-right toggle omits the todo tile from
  presentation mode while keeping it on the working dashboard.
- **Use the built-in sequence chart for sequence diagrams.** Put each message
  in a table or view row and post it with `--chart sequence`, including when
  the flow is authored for the dashboard. Use `session mermaid` for a sequence
  only when the user specifically asks for Mermaid. Sequence tiles can export
  Mermaid from their toolbar.
- **Use Mermaid tiles for other authored structure.** Flowcharts, trees, state
  machines, and architecture sketches can live in the session JSON without
  being flattened into artificial DuckDB rows. Post a file with `session
  mermaid ... --source diagram.mmd`, pipe stdin with `--source -`, or pass short
  source with `--mmd`. The dashboard's edit button provides a validated live
  preview and saves changes back to the session.
- **Look at what you built.** `muckdb session screenshot <id> [--tile T]` gives
  you a PNG of the rendered dashboard — read it and check the charts say what
  you think they say before telling the human it's done.
- **Give the human the link.** `http://localhost:11000/session/<id>/` — deep-links
  to a specific table/view/query also work, e.g.
  `/db/<id>/<table>/?view=stats` (stats tabs: `&tab=correlation|timeseries|junk`).
- Queries the daemon runs (introspection, tiles, the editor) are **read-only**.

## Where state lives

Sessions are JSON files under the muckdb data dir
(`~/.local/share/muckdb/sessions/` on Linux,
`~/Library/Application Support/muckdb/sessions/` on macOS); the command ledger is
`history.jsonl` beside it. The CLI writes; the daemon watches and pushes updates.

## Developing muckdb (keep CI green)

CI (`.github/workflows/ci.yml`) runs, in order, on every push/PR across
ubuntu + macos: `cargo fmt --check` → `cargo clippy --all-targets -- -D warnings`
→ `cargo test --locked --verbose` → the timeline router unit tests. The Rust
integration tests build the normal CLI binary too, so a separate `cargo build`
is unnecessary. `fmt --check` is strict and is the most common cause of red —
committing code that hasn't been run through `cargo fmt` fails the whole job.

On `main`, CI also populates the macOS release dependency cache. E2E populates
the Linux cache with the same explicit target and `release-<target>` shared key
used by the release workflow. Keep their Cargo environment, target, and profile
aligned: new release tags can restore caches from `main`, not from earlier tags.

**Before committing any Rust change, always run these and only commit once they
pass clean:**

```sh
cargo fmt              # not --check — actually format the tree
cargo clippy --all-targets -- -D warnings
cargo test
```

A tracked pre-commit hook (`.githooks/pre-commit`) runs `cargo fmt` and re-stages
any reformatted `.rs` files so the format check can't go red. `core.hooksPath` is
per-clone local config, so enable it once after cloning:

```sh
git config core.hooksPath .githooks
```

## Cutting a release (binaries + Homebrew)

### Delegate release execution

When the user authorizes a release, delegate its execution and pipeline
monitoring to one lower-cost sub-agent so routine release logs stay out of the
main conversation's context. Use `collaboration.spawn_agent` with
`model: "gpt-5.6-luna"`, `reasoning_effort: "medium"`, and `fork_turns: "none"`.
Do not fork the full conversation. If that model or delegation is unavailable,
use an available lower-cost model or complete the release locally.

Before handing off, finish the implementation and required checks. Give the
release agent a short, self-contained task containing the repository path,
the user's release authorization and scope, target branch/commit, requested
version bump (default patch), checks already passed, and any dirty/untracked
files to preserve. Tell it to read this `AGENTS.md` and follow the release
procedure below. The parent must not concurrently change the release branch,
tags, version files, or local daemon.

The release agent owns the remaining authorized commits, version bump, tag and
push, CI/E2E/release monitoring, and local daemon update. If the bundled skill
changed, it also reinstalls it with the rebuilt binary (`muckdb skill install -f`).
It must verify all pipelines for the published commit/tag finish successfully,
including binary uploads and the Homebrew formula update. Preserve unrelated
files; use an isolated checkout if they prevent a clean release. Diagnose failed
jobs and fix release-scoped issues within the user's authorization; report any
blocker requiring a broader change to the parent.

Return only a concise handoff: commit and tag, release URL, final pipeline
results/links, local daemon/skill status, and any unresolved blocker. Send brief
milestone updates instead of raw logs. The parent relays progress to the user
and reports completion only after receiving verified results.

**Plain pushes to `main` do NOT build a release** — they only run CI. The release
workflow (`.github/workflows/release.yml`: build macOS+Linux binaries → create the
GitHub release → bump the Homebrew tap formula) fires **only on a pushed `v*`
tag**. So after merging changes you want to ship, you must cut a tagged release —
it won't happen on its own.

Use **`cargo release`** (the `cargo-release` crate, configured by `release.toml`).
It does the whole flow in one command — bump `Cargo.toml` + `Cargo.lock`, make the
`chore: release X.Y.Z` commit, tag it `vX.Y.Z`, and push the branch + tag (which is
what fires `release.yml`). `release.toml` sets `publish = false` so it never
touches crates.io.

```sh
cargo install cargo-release      # one-time, if not already installed

# Working tree must be clean first (cargo release refuses with uncommitted changes).
cargo release patch              # dry-run: shows the plan, changes nothing
cargo release patch --execute --no-confirm  # actually bump + commit + tag + push
#            ^ patch | minor | major, or an exact version e.g. `cargo release 0.2.0`
```

Then confirm the build started with `gh run list --workflow=release.yml`.

**After every release, update the installed CLI and local daemon too.**
`cargo release` updates the source version and remote tag, but not the binary in
`~/.cargo/bin` or the already-running daemon. Install from this checkout, then
restart it so `http://localhost:11000` serves the released version:

```sh
cargo install --path . --locked --force
muckdb --stop
muckdb start
muckdb --status
```

Use the same install and restart sequence after local changes that need to run
in the daemon. `--locked` uses the checked-in dependency versions, and `--force`
replaces an installed binary even when the package version has not changed. If
`--stop` reports that no daemon is running, continue with `start` anyway.

The convention is **one bump commit per release, and that commit is what gets
tagged** (the `vX.Y.Z` tag points at the commit that sets `version = "X.Y.Z"`) —
`cargo release` produces exactly that. Commit any other changes *before* releasing
so the release commit contains only the version bump.

Manual fallback (if `cargo release` is unavailable) — same end result:

```sh
# 1. Bump the version in BOTH Cargo.toml and Cargo.lock (the [[package]] muckdb entry).
git commit -am "chore: release X.Y.Z"        # 2. commit just the bump
git tag vX.Y.Z && git push origin main && git push origin vX.Y.Z   # 3. tag + push
```

`git push` alone does not push tags — push the tag explicitly. Check the latest
released version with `git tag --sort=-creatordate | head` (and `git describe
--tags` shows how many commits HEAD is ahead of the last tag).
