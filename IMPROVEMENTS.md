# muckdb improvement review

The first priorities are consistent CLI inputs, visible tile source and settings scope, and a common path for browser database work. This review is based on static inspection of the CLI, daemon, browser UI, session storage, and archive code.

## Consistency and maintainability

1. **Resolve session targets once.** Session dispatch resolves linked conversation UUIDs for thread sync, but handlers such as `post` and `tile` slug the original argument again. A write can land in a second dashboard. Resolve once, keep names ahead of UUID matches, and preserve explicit creation and existing implicit creation by name. See [session dispatch](src/session.rs).
2. **Normalize database paths before keying formats.** The format CLI hashes the supplied path while the wrapper and tiles use absolute canonical paths. Share the path resolver and account for legacy entries where the original spelling is available. Existing registry hashes alone cannot reveal the original path. See [formats](src/formats.rs) and [path handling](src/facade.rs).
3. **Reject malformed filters.** Preview, facets, stats, and export can treat invalid JSON as an empty filter and broaden the result. Return a clear HTTP 400 and retain the empty default for an omitted filter. Malformed old requests will give an explicit error. See [API handlers](src/server.rs).
4. **Reject ambiguous tile sources and malformed app flags.** New data tiles should accept exactly one of `--view` and `--sql`. A tile with both can chart the SQL and open the view in Explore. Validate supported flags and missing values, retaining aliases and DuckDB passthrough. Keep old session files readable. See [session arguments](src/session.rs) and [tile rendering](src/assets/index.html).

## Where the model makes the UX hard to understand

- **Settings scope.** Reposting preserves trash state and display settings for the same chart kind. Presentation visibility is shared, while tile heights are browser-local. Label each scope and document repost behavior. Local sizing still suits users with different screens.
- **Tile data and drill-down.** A view has Explore and inline SQL has a different workflow. Show the database, source, and row-limit status together. Offer Inspect data for either source and distinguish chart input from the underlying relation.
- **Export scope.** Full database copies make imported dashboards explorable, but can contain tables no tile displays. Views can also depend on files outside the archive. Preview the included databases and explain the snapshot scope before export.

## Larger refactors

| Refactor | User benefit | Tradeoff and rollout |
| --- | --- | --- |
| Typed tile sources and chart-specific specs | Consistent required columns, defaults, and validation across CLI, browser, and import. | Preserve the JSON and archive contract initially. Convert the existing serialized form at load time. |
| Shared tile loading, rendering, and cleanup | Dashboard, zoom, and capture behave consistently, including on live refresh. | Extract one chart at a time and exercise all display modes with browser tests. Keep the embedded delivery model. |
| Bounded executor for browser database work | Busy analytics are less likely to stall other interactions. Provides a common place for cancellation and timeouts. | A single queue can delay cheap previews behind expensive stats. Measure mixed workloads before introducing separate budgets. |

## Additional features

| Feature | Why add it | Downside and suggested scope |
| --- | --- | --- |
| Session health check | Finds missing databases, renamed columns, and broken queries before handoffs. | Checks can be slow or contend with writes. Start on demand and distinguish temporary lock errors. |
| Results-only export | Shares a smaller reproducible snapshot of the dashboard data. | Loses live refresh and some drill-down. Show capture time and keep full export as an explicit option. |
| Dashboard-wide filters | Lets users explore a time range or environment across several tiles. | Different schemas, time zones, and aggregations make implicit mappings risky. Require opt-in mappings per tile. |
| Saved explorer views | Users can reopen named combinations of filters, sort, and visible columns. | Bookmarks can go stale after schema changes. Start with relation-scoped bookmarks that report missing columns. |
| Preview before publishing a tile | Lets users check the data, labels, and chart before updating the live dashboard. | A second authoring model would duplicate the CLI. Build preview on the same validation and rendering path as publishing. |

### Tile components in Rust and JavaScript

Rust tiles share a metadata envelope for identity, title, caption, and visibility. Serde flattens the envelope so existing session JSON and archives still load. Database-backed validation resolves a typed relation or query in [tile_data.rs](src/session/tile_data.rs). Timeline and flame validate their own typed options. Authored Markdown, Mermaid, and model architecture validation lives in [tile_content.rs](src/session/tile_content.rs).

The dashboard, expanded view, and screenshot capture use the renderer dispatch in [tile-components.js](src/assets/tile-components.js). The host resolves sources, applies row limits, loads column formats, and handles loading and errors. Each renderer receives the same render target and data context. Renderers that own resources, such as Chart.js and Leaflet, dispose of them when the target is replaced or closed. Chart.js updates compatible dashboard canvases in place, and flame owns stack aggregation and refuses to show percentages from incomplete data.

To add a renderer, give it a registry entry and keep its chart-specific options with the renderer and its Rust validator. Add a source preparation or disposal hook only when the renderer needs one.

The browser database executor retains the dashboard query endpoint’s four-worker limit and shares those slots across database-backed HTTP handlers, including queries, explorer reads, formats, exports, and writes. It admits 64 additional waiting jobs and responds with HTTP 503 and `Retry-After: 1` when full. The worker slot stays occupied until the blocking operation finishes, even if the browser disconnects. A shared queue keeps resource use predictable, but a burst of expensive work can delay lighter requests. Measure that delay before adding priorities or separate budgets.
