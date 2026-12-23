import { execFileSync } from 'node:child_process';
// Run one `muckdb` command with the isolated env; throws on failure.
function run(binary: string, env: NodeJS.ProcessEnv, port: number, args: string[]): void {
  execFileSync(binary, ['--port', String(port), ...args], {
    env,
    stdio: 'pipe',
  });
}

const CREATE_SQL = `
CREATE TABLE widgets AS
SELECT i AS id,
       (['Alpha','Beta','Gamma','Delta','Epsilon'])[(i % 5) + 1] AS category,
       (['US','EU','APAC'])[(i % 3) + 1]                        AS region,
       round((i * 7) % 100 + 0.5, 2)                            AS price,
       TIMESTAMP '2026-01-01 00:00:00' + (i * INTERVAL 6 HOUR)  AS created,
       -- an array column with a unit format; every 4th row is empty, to cover
       -- empty-list rendering (must show "—", not a bare unit suffix).
       CASE WHEN i % 4 = 0 THEN CAST([] AS INTEGER[]) WHEN i = 1 THEN [10, 100, 1000, 10000] ELSE [10, 100] END AS sizes,
       -- lat/long jittered around three cities, for a map tile.
       round(([-33.87, 51.51, 40.71])[(i % 3) + 1] + ((i % 7) - 3) * 0.4, 4)   AS latitude,
       round(([151.21, -0.13, -74.01])[(i % 3) + 1] + ((i % 5) - 2) * 0.4, 4)  AS longitude
FROM range(200) t(i);
CREATE VIEW widgets_all AS SELECT * FROM widgets;
CREATE TABLE collaborative_todos(item_description VARCHAR PRIMARY KEY, full_description VARCHAR, status VARCHAR, completed_at TIMESTAMP);
INSERT INTO collaborative_todos VALUES
  ('Review the dashboard', 'Success means every chart has a useful title and caption.', 'pending', NULL),
  ('Confirm source data', 'Success means source paths and assumptions are recorded.', 'success', TIMESTAMP '2026-01-02 03:04:05'),
  ('Retire obsolete panel', NULL, 'skipped', TIMESTAMP '2026-01-03 04:05:06'),
  ('Resolve broken export', 'Success means an exported archive imports cleanly.', 'failure', TIMESTAMP '2026-01-04 05:06:07');
CREATE VIEW by_category AS SELECT category, count(*) AS n FROM widgets GROUP BY 1 ORDER BY n DESC;
CREATE VIEW long_category_labels AS SELECT * FROM (VALUES
  ('Customer success and account retention', 31),
  ('Enterprise platform reliability engineering', 27),
  ('International partnerships and expansion', 24),
  ('Product research and usability testing', 19),
  ('Revenue operations and sales enablement', 16)
) l(category, n);
CREATE VIEW stack_by_category AS SELECT * FROM (VALUES
  ('Alpha', 2, NULL, 400),
  ('Beta', 12, 3, 40)
) s(category, us, eu, apac);
CREATE VIEW quadrant_items AS SELECT * FROM (VALUES
  (-0.62, 0.62, 'Fast fix'),
  (-0.54, 0.54, 'Quick win'),
  (-0.46, 0.46, 'Near-term work'),
  (0.58, 0.58, 'Strategic bet')
) q(effort, impact, initiative);
CREATE VIEW by_day AS SELECT created::DATE AS day, count(*) AS n FROM widgets GROUP BY 1 ORDER BY 1;
CREATE VIEW widget_map AS SELECT id, category, latitude, longitude FROM widgets;
-- A box tile with two complete summaries and one incomplete one. The incomplete
-- row must not be coerced into a zero-valued box or widen the shared axis.
CREATE VIEW box_ranges AS SELECT * FROM (VALUES
  ('Narrow distribution', 40.0, 45.0, 50.0, 55.0, 60.0),
  ('Upper distribution',  70.0, 75.0, 80.0, 85.0, 90.0),
  ('Incomplete summary',  NULL, NULL, NULL, NULL, NULL)
) b(group_name, min_value, q1, median, q3, max_value);
-- Raw samples for the probability tile. These deliberately include a long
-- right tail and an uneven shape: the tile must estimate the actual density,
-- rather than imposing a normal curve from summary statistics.
CREATE VIEW probability_samples AS SELECT * FROM (VALUES
  ('Fast path',     'Short right tail', 43.0), ('Fast path',     'Short right tail', 44.0), ('Fast path',     'Short right tail', 45.0),
  ('Fast path',     'Short right tail', 45.0), ('Fast path',     'Short right tail', 46.0), ('Fast path',     'Short right tail', 47.0), ('Fast path',     'Short right tail', 55.0),
  ('Standard path', 'Broad middle',     53.0), ('Standard path', 'Broad middle',     55.0), ('Standard path', 'Broad middle',     57.0),
  ('Standard path', 'Broad middle',     59.0), ('Standard path', 'Broad middle',     62.0), ('Standard path', 'Broad middle',     65.0), ('Standard path', 'Broad middle',     67.0),
  ('Slow path',     'Long right tail',  62.0), ('Slow path',     'Long right tail',  63.0), ('Slow path',     'Long right tail',  64.0),
  ('Slow path',     'Long right tail',  65.0), ('Slow path',     'Long right tail',  67.0), ('Slow path',     'Long right tail',  74.0), ('Slow path',     'Long right tail',  88.0)
) p(group_name, note, observed_value);
-- A connections/flows view: each row is an arc between two fixed cities, for
-- the map tile's connection rendering (arcs + labels).
CREATE VIEW widget_flows AS SELECT * FROM (VALUES
  (-33.87, 151.21, 51.51, -0.13,  'Sydney',   'London',   'Sydney → London',   120),
  (51.51,  -0.13,  40.71, -74.01, 'London',   'New York', 'London → New York', 200),
  (40.71,  -74.01, -33.87, 151.21,'New York', 'Sydney',   'New York → Sydney', 90)
) f(from_lat, from_lon, to_lat, to_lon, from_city, to_city, label, gbps);
-- Timeline (Gantt) fixture: a small deploy pipeline on a relative-seconds axis
-- with two lanes, an overlap (→ sublane), a colour category, and a dependency.
CREATE VIEW deploy_timeline AS SELECT * FROM (VALUES
  ('build worker with an extraordinarily verbose name used for wrapping', 'compile', 0.0, 40.0, 'ok', 's1', NULL),
  ('build worker with an extraordinarily verbose name used for wrapping', 'lint',    5.0, 30.0, 'ok', 's2', NULL), -- overlaps compile → sublane
  ('deploy', 'push',     40.0,  70.0, 'ok',     's3', 's1'),
  ('deploy', 'migrate',  70.0,  95.0, 'failed', 's4', 's1,s3') -- fan-in; s1 also fans out to push
) t(lane, task, t0, t1, status, sid, parent);

-- An absolute-time timeline (UTC in the db); a --tz local format shifts its axis
-- to local time, and the hover readout then also shows the UTC instant.
CREATE VIEW ts_timeline AS SELECT * FROM (VALUES
  ('api', 'outage',   TIMESTAMP '2026-05-01 14:00:00', TIMESTAMP '2026-05-01 14:30:00'),
  ('db',  'failover', TIMESTAMP '2026-05-01 14:10:00', TIMESTAMP '2026-05-01 14:25:00')
) t(sys, phase, started, ended);

-- Incident narrative fixture: intentionally unordered so the tile's chronological
-- ordering, date changes, optional description, and severity legend are covered.
CREATE VIEW incident_events AS SELECT * FROM (VALUES
  (TIMESTAMP '2026-05-02 00:08:00', 'Mitigation verified', 'Error rate returned to baseline.', 'resolved'),
  (TIMESTAMP '2026-05-01 23:59:00', 'Incident declared', 'On-call began coordinating the response.', 'critical'),
  (TIMESTAMP '2026-05-02 00:03:00', 'Traffic shifted', NULL, 'mitigating')
) t(occurred_at, event_name, narrative, severity);

-- Flame graph fixture: folded stacks (root first, ';'-separated) with a sample
-- weight per stack. main → {run → {a, b}, init} gives a three-level tree.
CREATE VIEW flame_stacks AS SELECT * FROM (VALUES
  ('main;run;a', 60),
  ('main;run;b', 30),
  ('main;init', 10)
) t(stack, samples);

-- Lists preserve frame boundaries; parent rows carry exclusive weight only.
CREATE VIEW flame_list_stacks AS SELECT * FROM (VALUES
  (['main','run','a'], 60), (['main','run','b'], 30), (['main','run'], 30)
) t(stack, samples);
CREATE VIEW flame_raw_samples AS SELECT ['main','run'] AS stack FROM range(12001);
CREATE VIEW flame_distinct_stacks AS SELECT ['main', 'frame-' || i::VARCHAR] AS stack FROM range(4) t(i);
CREATE VIEW flame_rare_stacks AS SELECT * FROM (VALUES
  (['main','big'], 9990), (['main','small','common'], 9), (['main','small','rare'], 1)
) t(stack, samples);
CREATE VIEW flame_exact_names AS SELECT * FROM (VALUES
  (['main','name;with;semicolons'], 1), (['main',' padded '], 1), (['main','padded'], 1)
) t(stack, samples);

-- Sequence diagram fixture: one row per message, each participant type, all four
-- arrow kinds, a self-message, and an alt/else group. 'trace' carries a --link
-- format (tooltip-link coverage); 'note' carries a hostile value (XSS coverage).
CREATE VIEW messages AS SELECT * FROM (VALUES
  (1,'user','gateway','GET /orders','sync','actor','participant',NULL,NULL,'t-1','<img src=x onerror=alert(1)>'),
  (2,'gateway','auth','verify an intentionally long token-validation request with enough detail to wrap inside the alt group instead of colliding with the sequence arrow or overflowing its frame','sync','participant','boundary','alt:token valid','valid','t-2','ok'),
  (3,'auth','db','SELECT session','sync','boundary','database','alt:token valid','valid','t-3','ok'),
  (4,'gateway','user','401','reply','participant','actor','alt:token valid','expired','t-4','denied'),
  (5,'orders','orders','retry','async','participant','participant',NULL,NULL,'t-5','backoff'),
  (6,'gateway','cache','ping','lost','participant','participant',NULL,NULL,'t-6','timeout')
) t(seq,src,dst,msg,mtype,st,dt,grp,branch,trace,note)
ORDER BY seq;

-- A loop-group fixture whose --group-branch CHANGES within the frame — regression
-- coverage for the seqToMermaid bug where a loop/opt frame incorrectly emitted an
-- alt/par-only 'else'/'and' compartment line on a branch change (invalid mermaid).
CREATE VIEW msgs_loop AS SELECT * FROM (VALUES
  (1,'client','server','attempt','loop:retry','try1'),
  (2,'client','server','attempt','loop:retry','try2'),
  (3,'client','server','attempt','loop:retry','try3')
) t(seq,src,dst,msg,grp,branch)
ORDER BY seq;

-- Nested network/service topology. Containment (country→region→metro→DC) is
-- independent of AZ/diversity markup, and the application hop crosses a DMZ.
CREATE VIEW topology_links AS SELECT * FROM (VALUES
  ('edge-a','lb-a','Edge A','Public LB','router,device','load balancer','BGP','xe-0/0','443','AU','east','Brisbane','dc-1','AU','east','Brisbane','dc-1','az-a','power-a','az-a','power-b','network'),
  ('edge-b','lb-b','Edge B','Public LB standby','router,device','load balancer','BGP','xe-0/0','443','AU','east','Brisbane','dc-2','AU','east','Brisbane','dc-2','az-b','power-b','az-b','power-a','network'),
  ('lb-a','api-a','Public LB','Orders API','load balancer','application,service','HTTPS','443','8443','AU','east','Brisbane','dc-1','AU','east','Brisbane','dc-1','az-a','power-b','az-b','power-a','request'),
  ('lb-b','api-a','Public LB standby','Orders API','load balancer','application,service','HTTPS','443','8443','AU','east','Brisbane','dc-2','AU','east','Brisbane','dc-1','az-b','power-a','az-b','power-a','request'),
  ('api-a','db-a','Orders API','Orders DB','application,service','database','SQL','5432','5432','AU','east','Brisbane','dc-1','AU','east','Sydney','dc-3','az-b','power-a','az-c','power-c','data'),
  ('observer',NULL,'Topology observer',NULL,'service',NULL,NULL,NULL,NULL,'AU','east','Brisbane','dc-2',NULL,NULL,NULL,NULL,'az-b','power-a',NULL,NULL,NULL)
) t(src,dst,src_name,dst_name,src_type,dst_type,link_label,src_port,dst_port,
    src_country,src_region,src_metro,src_dc,dst_country,dst_region,dst_metro,dst_dc,
    src_az,src_diversity,dst_az,dst_diversity,traffic_class);
`;

// Build the seed database + session. `dbPath` must live under the run's temp dir.
export function seed(env: NodeJS.ProcessEnv, binary: string, dbPath: string, port: number): void {
  // 1. Build the database (this also registers it in the ledger so the daemon can browse it).
  run(binary, env, port, [dbPath, '-c', CREATE_SQL]);

  // Unit format on the array column, so empty vs non-empty rendering is exercised.
  run(binary, env, port, ['format', dbPath, 'sizes', '--suffix', ' Gbps', '--thousands']);

  // A link + link_title on the timeline's `sid` column, scoped to deploy_timeline,
  // with a deliberately hostile link_title — regression coverage for the tlTip()
  // XSS fix (the tooltip must render this as escaped text, never as a live <img>).
  run(binary, env, port, [
    'format', dbPath, 'sid', '--table', 'deploy_timeline',
    '--link', 'https://example.test/{value}',
    '--link-title', '<img src=x onerror=alert(1)>',
  ]);

  // 2. Build the dashboard session.
  run(binary, env, port, [
    'session', 'create', 'e2e', '--title', 'E2E fixtures',
    '--agent-session', '11111111-2222-4333-8444-555555555555',
  ]);
  run(binary, env, port, ['session', 'post', 'e2e', '--name', 'summary', '--title', 'Summary',
    '--md', '# E2E\n\n**200 widgets**, 5 categories.']);
  run(binary, env, port, ['session', 'section', 'e2e', '--name', 'analysis', '--title', 'Data tour']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'by-cat', '--title', 'By category',
    '--db', dbPath, '--view', 'by_category', '--chart', 'bar', '--x', 'category', '--y', 'n',
    '--caption', 'Widgets per category (deterministic: 40 each).']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'long-labels', '--title', 'Long category labels',
    '--db', dbPath, '--view', 'long_category_labels', '--chart', 'bar', '--x', 'category', '--y', 'n',
    '--caption', 'Long category names rotate only when needed, keeping every bar labelled.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'by-day', '--title', 'By day',
    '--db', dbPath, '--view', 'by_day', '--chart', 'line', '--x', 'day', '--y', 'n',
    '--caption', 'Widgets created per day.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'boxes', '--title', 'Box ranges',
    '--db', dbPath, '--view', 'box_ranges', '--chart', 'box', '--x', 'group_name',
    '--y', 'min_value,q1,median,q3,max_value',
    '--caption', 'Two complete distributions share a 40–90 range; an incomplete summary is ignored.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'probability', '--title', 'Probability ranges',
    '--db', dbPath, '--view', 'probability_samples', '--chart', 'probability', '--x', 'group_name',
    '--y', 'observed_value', '--desc', 'note',
    '--caption', 'Density estimates from raw samples; skew and tails remain visible.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'map', '--title', 'Widget map',
    '--db', dbPath, '--view', 'widget_map', '--chart', 'map',
    '--lat', 'latitude', '--lon', 'longitude', '--label', 'category',
    '--caption', 'Widgets by lat/long — hover a marker for its category.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'flows', '--title', 'Flows',
    '--db', dbPath, '--view', 'widget_flows', '--chart', 'map',
    '--from-lat', 'from_lat', '--from-lon', 'from_lon', '--to-lat', 'to_lat', '--to-lon', 'to_lon',
    '--from-label', 'from_city', '--to-label', 'to_city',
    '--label', 'label', '--value', 'gbps',
    '--caption', 'Connections drawn as arcs between city pairs.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'timeline', '--title', 'Deploy timeline',
    '--db', dbPath, '--view', 'deploy_timeline', '--chart', 'timeline',
    '--lane', 'lane', '--label', 'task', '--start', 't0', '--end', 't1',
    '--color', 'status', '--id', 'sid', '--depends-on', 'parent',
    '--event', '50|cutover',
    '--caption', 'A Gantt-style timeline: lanes stack overlapping bars into sublanes; colour = status.']);
  // An absolute-time timeline in local zone — regression coverage for the UTC
  // hover readout and the tz-aware axis.
  run(binary, env, port, ['format', dbPath, 'started', '--table', 'ts_timeline', '--tz', 'local']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'timeline-ts', '--title', 'Incident (local tz)',
    '--db', dbPath, '--view', 'ts_timeline', '--chart', 'timeline',
    '--lane', 'sys', '--label', 'phase', '--start', 'started', '--end', 'ended',
    '--event', '2026-05-01 14:15|escalated',
    '--caption', 'Absolute-time timeline shown in local zone; hover shows UTC too.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'incident', '--title', 'Incident narrative',
    '--db', dbPath, '--view', 'incident_events', '--chart', 'incident',
    '--start', 'occurred_at', '--label', 'event_name', '--desc', 'narrative', '--color', 'severity',
    '--caption', 'Chronological incident milestones; colour indicates severity and descriptions add response context.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'flame', '--title', 'CPU profile',
    '--db', dbPath, '--view', 'flame_stacks', '--chart', 'flame', '--stack', 'stack', '--value', 'samples',
    '--caption', 'A flame graph: merged folded stacks, width = share of samples.']);
  for (const [name, view, value, limit] of [
    ['flame-list', 'flame_list_stacks', 'samples', null],
    ['flame-raw', 'flame_raw_samples', null, null],
    ['flame-limit', 'flame_distinct_stacks', null, '2'],
    ['flame-rare', 'flame_rare_stacks', 'samples', null],
    ['flame-names', 'flame_exact_names', 'samples', null],
  ]) {
    run(binary, env, port, ['session', 'tile', 'e2e', '--name', name!, '--title', name!,
      '--db', dbPath, '--view', view!, '--chart', 'flame', '--stack', 'stack',
      ...(value ? ['--value', value] : []), ...(limit ? ['--limit', limit] : []),
      '--caption', 'Flamegraph correctness fixture.']);
  }
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'all', '--title', 'All widgets',
    '--db', dbPath, '--view', 'widgets_all', '--chart', 'table',
    '--caption', 'The full flattened list.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'todos', '--title', 'Collaborative checklist',
    '--db', dbPath, '--view', 'collaborative_todos', '--chart', 'todo',
    '--caption', 'A shared checklist whose state can be changed by the user or agent.']);

  // A --link format on the sequence fixture's `trace` column, scoped to `messages`
  // — tooltip-link coverage. `note` (seeded above with a hostile value) has no
  // format, so it renders as plain escaped text (XSS coverage).
  run(binary, env, port, [
    'format', dbPath, 'trace', '--table', 'messages',
    '--link', 'https://trace.example.test/{value}',
  ]);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'sequence', '--title', 'Service comms',
    '--db', dbPath, '--view', 'messages', '--chart', 'sequence',
    '--from', 'src', '--to', 'dst', '--label', 'msg', '--message-type', 'mtype',
    '--from-type', 'st', '--to-type', 'dt', '--group', 'grp', '--group-branch', 'branch',
    '--autonumber',
    '--caption', 'A sequence diagram: participant types, arrow kinds, a self-message, an alt group.']);

  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'sequence-loop', '--title', 'Retry loop',
    '--db', dbPath, '--view', 'msgs_loop', '--chart', 'sequence',
    '--from', 'src', '--to', 'dst', '--label', 'msg', '--group', 'grp', '--group-branch', 'branch',
    '--caption', 'A loop frame whose group-branch changes mid-frame — must export valid mermaid (no else/and).']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'topology', '--title', 'Edge to data topology',
    '--db', dbPath, '--view', 'topology_links', '--chart', 'topology',
    '--from', 'src', '--to', 'dst', '--from-label', 'src_name', '--to-label', 'dst_name',
    '--from-type', 'src_type', '--to-type', 'dst_type', '--label', 'link_label',
    '--from-port', 'src_port', '--to-port', 'dst_port',
    '--from-within', 'src_country,src_region,src_metro,src_dc',
    '--to-within', 'dst_country,dst_region,dst_metro,dst_dc',
    '--from-mark', 'src_az,src_diversity', '--to-mark', 'dst_az,dst_diversity',
    '--color', 'traffic_class', '--routing', 'metro', '--spacing', 'comfortable',
    '--caption', 'Transit-style service paths nested by physical location; badges show AZ and power diversity.']);
  run(binary, env, port, ['session', 'mermaid', 'e2e', '--name', 'authored-tree', '--title', 'Authored service tree',
    '--mmd', 'flowchart TD\n  app[Application] --> api[API]\n  api --> jobs[Workers]\n  api --> db[(DuckDB)]',
    '--caption', 'Tree-shaped architecture stored directly as Mermaid source.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'by-day-multi', '--title', 'Multiple daily series',
    '--db', dbPath, '--view', 'by_day', '--chart', 'line', '--x', 'day', '--y', 'n,n',
    '--caption', 'Two line series sharing an x-axis.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'trend', '--title', 'Smoothed history',
    '--db', dbPath, '--view', 'by_day', '--chart', 'line', '--x', 'day', '--y', 'n', '--trend',
    '--caption', 'A source series and its fitted trend share hover values.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'stack', '--title', 'Category by region',
    '--db', dbPath, '--view', 'stack_by_category', '--chart', 'stacked', '--x', 'category', '--y', 'us,eu,apac',
    '--caption', 'Each category total is split into US, EU, and APAC segments.']);
  run(binary, env, port, ['session', 'tile', 'e2e', '--name', 'quadrant', '--title', 'Initiative priority',
    '--db', dbPath, '--view', 'quadrant_items', '--chart', 'quadrant', '--x', 'effort', '--y', 'impact', '--label', 'initiative',
    '--xlabel', 'Effort', '--ylabel', 'Impact',
    '--caption', 'Initiatives positioned by relative effort and impact.']);
}
