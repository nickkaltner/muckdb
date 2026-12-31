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

Give each tile family a common envelope for identity, title, caption, and visibility. In Rust, keep the serialized session shape stable and convert it into a typed source and tile-specific options at the validation boundary. Put database-backed tile validation beside its source definition, and keep authored Markdown, Mermaid, and model architecture validation with those tile kinds. A match over typed variants keeps the supported strategies visible to the compiler. A separate trait is useful only if multiple tile kinds need the same operation and have meaningfully different implementations.

In the browser, give each renderer the same inputs and lifecycle. The dashboard host resolves the data source, owns loading and error states, and hands the renderer rows, formats, and a render target. Each renderer owns its chart or DOM, interaction bindings, and cleanup. Use the same dispatch in the dashboard, expanded view, and capture. Start with a conventional chart and one custom renderer such as flame. They exercise both Chart.js cleanup and a custom mount without requiring a simultaneous rewrite of every tile.

The shared contract should cover source selection, row limits, errors, formatting, and cleanup. Keep options such as flame stack weights and timeline lane placement with their respective strategies. The cost is a small interface and an adapter for the persisted data. In return, a new tile has a clear implementation path and fewer chances to behave differently across display modes.

The browser database executor retains the dashboard query endpoint’s four-worker limit and shares those slots across database-backed HTTP handlers, including queries, explorer reads, formats, exports, and writes. It admits 64 additional waiting jobs and responds with HTTP 503 and `Retry-After: 1` when full. The worker slot stays occupied until the blocking operation finishes, even if the browser disconnects. A shared queue keeps resource use predictable, but a burst of expensive work can delay lighter requests. Measure that delay before adding priorities or separate budgets.
