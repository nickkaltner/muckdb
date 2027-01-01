  // Embedded in the console script so the tile host shares its format registry
  // and existing chart primitives without adding a separate browser bundle.
  function tileRowLimit(t) { return Number.isInteger(t.limit) && t.limit > 0 ? t.limit : 10000; }
  function flameLimitHtml(t) {
    return `<div class="note err">Flame graph exceeds the ${tileRowLimit(t).toLocaleString()} distinct-stack limit. Increase --limit or filter the source view. No percentages are shown for an incomplete profile.</div>`;
  }
  function tileQuerySql(t, renderer) {
    const source = t.sql ? t.sql.trim().replace(/;+\s*$/, "") : `SELECT * FROM ${quoteId(t.view || "")}`;
    if (renderer.prepareSource) return renderer.prepareSource(t, source);
    return `SELECT * FROM (\n${source}\n) AS muckdb_tile LIMIT ${tileRowLimit(t) + 1}`;
  }
  function flameSource(t, source) {
    // Fold duplicate stacks in DuckDB before applying the distinct-stack cap.
    // Weights describe only this exact stack, never an inclusive parent total.
    const stack = quoteId(t.chart.stack), value = t.chart.value ? quoteId(t.chart.value) : "1";
    const weight = quoteId(t.chart.value || "__muckdb_flame_weight");
    return `SELECT ${stack}, sum(${value}) AS ${weight} FROM (\n${source}\n) AS muckdb_tile WHERE ${value} > 0 AND isfinite(CAST(${value} AS DOUBLE)) GROUP BY ${stack} LIMIT ${tileRowLimit(t) + 1}`;
  }
  async function queryTile(t, signal) {
    const data = await (await fetch("/api/query?" + new URLSearchParams({ db: t.db, sql: tileQuerySql(t, dataTileRenderer(t)) }), { signal })).json();
    if (data.error) throw new Error(data.error);
    return data;
  }
  const authoredTileRenderers = new Map([
    ["markdown", { target: ".md", render: loadMarkdown }],
    ["mermaid", { target: ".mermaid-host", render(t, slot, layer) {
      if (layer) {
        slot.classList.add("mermaid-zoom");
        slot.innerHTML = `<div class="mermaid-host" aria-label="${attr(t.title || t.name)} diagram">rendering diagram…</div>`;
        slot = slot.querySelector(".mermaid-host");
      }
      return renderMermaidSource(t.source || "", slot);
    } }],
    ["mlarchitecture", { target: ".ml-architecture-host", render(t, slot, layer) {
      const svg = mlArchitectureSvg(t.spec, t.name + (layer ? "-zoom" : ""));
      slot.innerHTML = layer ? `<div class="ml-architecture-host">${svg}</div>` : svg;
    } }],
  ]);

  // A render target owns its pending read and its mounted renderer.
  const tileRequests = new WeakMap();
  const mountedTileRenderers = new WeakMap();
  function clearTileRenderer(slot) {
    const renderer = mountedTileRenderers.get(slot);
    mountedTileRenderers.delete(slot);
    renderer?.dispose?.(slot);
  }
  function disposeTileTarget(slot) {
    if (!slot) return;
    tileRequests.get(slot)?.abort();
    tileRequests.delete(slot);
    clearTileRenderer(slot);
  }
  function tileNotice(slot, html) {
    clearTileRenderer(slot);
    if (slot.closest(".panel")) slot.style.height = "auto";
    slot.innerHTML = html;
  }
  function renderTile(t, slot, { layer } = {}) {
    if (!slot) return;
    if (t.type === "view") return renderDataTile(t, slot, layer);
    return authoredTileRenderers.get(t.type)?.render(t, slot, layer);
  }

  function renderTileTableData({ slot, t, cols, rows, db, table, spec, layer }) {
    if (layer) {
      slot.innerHTML = miniTable(cols, rows, db, table, false, 100, false,
        tableExtremes(cols, rows, spec), tableDisplayIndices(cols, spec.display));
      hydrateTableScrollbars(slot);
    } else {
      tileData[t.name] = { cols, rows, db, table, chart: spec };
      renderTileTable(t.name);
    }
  }
  function htmlTileRenderer(html, { fit = true, hydrate, resize = false } = {}) {
    return { fit, render({ slot, t, cols, rows, spec, db, table, layer }) {
      slot.innerHTML = html(cols, rows, spec, db, table);
      hydrate?.(slot);
      if (resize && !layer) applyTileHeight(t.name);
    } };
  }
  const chartJsRenderer = { render: renderChartJs, dispose: disposeChartJs, updates: true };
  const dataTileRenderers = new Map([
    ["table", { render: renderTileTableData, dispose(slot) {
      const panel = slot.closest(".panel");
      if (panel) delete tileData[panel.dataset.tile];
    } }],
    ["todo", { fit: true, render({ slot, cols, rows, t }) { slot.innerHTML = todoHtml(cols, rows, t); } }],
    ["heatmap", htmlTileRenderer(heatmapHtml)],
    ["box", htmlTileRenderer(boxTileHtml)],
    ["probability", htmlTileRenderer(probabilityTileHtml, { resize: true })],
    ["quadrant", htmlTileRenderer(quadrantHtml)],
    ["timeline", htmlTileRenderer(timelineHtml, { hydrate: hydrateTimelines })],
    ["incident", htmlTileRenderer(incidentHtml)],
    ["sequence", htmlTileRenderer(sequenceHtml)],
    ["map", { render({ slot, layer, cols, rows, spec, db, table }) {
      if (layer) {
        layer.classList.add("mapzoom");
        layer.querySelector(".zoom-box").classList.add("mapzoom");
        layer.querySelector(".zoom-actions").insertAdjacentHTML("afterbegin", mapModeToggle());
      }
      slot.innerHTML = mapHtml(cols, rows, spec, db, table);
      hydrateMaps(slot); hydrateAsciiArcs(slot); hydrateZoomMaps(slot);
    }, dispose(slot) {
      for (const host of slot.querySelectorAll(".wm-zoom-host")) {
        host._leafletMap?.remove();
        delete host._leafletMap;
      }
    } }],
    ["topology", { fit: true, render({ slot, layer, t, cols, rows, spec, db, table }) {
      const automatic = topologyAutomaticLayout(db, table, t.name);
      if (layer) layer.querySelector(".zoom-actions").insertAdjacentHTML("afterbegin",
        topologyLayoutControls(topologyLayoutMode(db, table, t.name), ["one", "two", "wide"], automatic));
      const view = [cols, rows, spec, db, table, t.name];
      slot.innerHTML = topologyHtml(...view);
      fitTopologyLayout(slot, view, automatic);
    } }],
    ["flame", { fit: true, prepareSource: flameSource, limitError: flameLimitHtml,
      render({ slot, cols, rows, spec, db, table }) { mountFlame(slot, cols, rows, spec, db, table); } }],
  ]);
  function dataTileRenderer(t) {
    return dataTileRenderers.get(t.chart?.kind || "table") || chartJsRenderer;
  }
  async function renderDataTile(t, slot, layer) {
    tileRequests.get(slot)?.abort();
    const request = new AbortController();
    tileRequests.set(slot, request);
    const current = () => slot.isConnected && !request.signal.aborted;
    const panel = layer ? null : slot.closest(".panel");
    const renderer = dataTileRenderer(t), limit = tileRowLimit(t);
    if (renderer.fit && layer) layer.querySelector(".zoom-box").classList.add("fit");
    if (!slot.hasChildNodes()) slot.innerHTML = '<div class="note">loading…</div>';
    try {
      const data = await queryTile(t, request.signal);
      if (!current()) return;
      const cols = data.columns || [], rows = data.rows || [];
      const truncated = rows.length > limit;
      await ensureFormats(t.db);
      if (!current()) return;
      const oldNote = (panel || slot.parentElement).querySelector(".tile-limit-note");
      oldNote?.remove();
      if (truncated && renderer.limitError) {
        tileNotice(slot, renderer.limitError(t));
        return;
      }
      if (truncated) {
        rows.length = limit;
        const note = document.createElement("div");
        note.className = "note tile-limit-note";
        note.textContent = `Showing first ${limit.toLocaleString()} rows. This is a partial result.${t.view && !t.sql ? " Explore the view for all rows." : ""}`;
        slot.before(note);
      }
      if (!rows.length) {
        tileNotice(slot, '<div class="note">no rows.</div>');
        return;
      }
      if (!renderer.updates || mountedTileRenderers.get(slot) !== renderer) clearTileRenderer(slot);
      if (!renderer.updates && panel) slot.style.height = "auto";
      mountedTileRenderers.set(slot, renderer);
      renderer.render({ slot, layer, t, kind: t.chart?.kind || "table", spec: t.chart || {},
        cols, rows, db: t.db, table: t.sql ? null : t.view || null });
    } catch (error) {
      if (current()) {
        (panel || slot.parentElement).querySelector(".tile-limit-note")?.remove();
        tileNotice(slot, `<div class="note err">${esc(String(error))}</div>`);
      }
    } finally {
      if (tileRequests.get(slot) === request) tileRequests.delete(slot);
    }
  }
  function loadTileChart(t) {
    const slot = document.querySelector(`[data-tile="${cssEsc(t.name)}"] .panel-chart`);
    return renderTile(t, slot);
  }
  function disposeChartJs(slot) {
    const canvas = slot.querySelector("canvas");
    const chart = canvas && Chart.getChart(canvas);
    if (!chart) return;
    chart.destroy();
    charts = charts.filter((active) => active !== chart);
  }
  function renderChartJs({ slot, t, kind, spec, cols, rows, db, table, layer }) {
    if (layer) {
      slot.innerHTML = "<canvas></canvas>";
      new Chart(slot.querySelector("canvas"), chartConfig(kind, spec, cols, rows, db, table));
      return;
    }
    const fadedSeriesKey = `${state.selSession || ""}/${t.name}`;
    // A live value refresh recreates the Chart.js instance. Retain legend
    // choices by series label so a selected contextual (faded) trace stays
    // selected even as its points update. Labels, unlike dataset indexes, are
    // stable when a view gains, loses, or reorders columns.
    const fadedSeries = new Set(fadedSeriesByTile.get(fadedSeriesKey) || []);
    const existingChart = [...slot.querySelectorAll("canvas")].map((canvas) => Chart.getChart(canvas)).find(Boolean);
    if (existingChart) Object.keys(existingChart.$muckFadedDatasets || {}).forEach((index) => {
      const label = existingChart.data.datasets[Number(index)]?.label;
      if (label != null) fadedSeries.add(String(label));
    });
    slot.style.height = "300px";
    // Pie tiles get the same looping static clip behind the canvas — it shows in
    // the space around (and, for a doughnut, inside) the circle.
    const pieBg = kind === "pie" ? '<video class="pie-vid" src="/sea-static.mp4" autoplay loop muted playsinline></video>' : "";
    const config = chartConfig(kind, spec, cols, rows, db, table);
    const sameShape = existingChart && existingChart.config.type === config.type
      && existingChart.scales?.x?.type === config.options.scales?.x?.type
      && existingChart.scales?.y?.type === (config.options.scales?.y?.type || "linear");
    if (sameShape) {
      const signature = JSON.stringify({ labels: config.data.labels || null,
        datasets: config.data.datasets.map((dataset) => ({ label: dataset.label, data: dataset.data })) });
      const changed = existingChart.$muckDataSignature !== signature;
      existingChart.data = config.data;
      existingChart.options = config.options;
      existingChart.$muckFadedSeriesKey = fadedSeriesKey;
      existingChart.$muckFadedDatasets = {};
      existingChart.data.datasets.forEach((dataset, index) => {
        if (fadedSeries.has(String(dataset.label))) existingChart.$muckFadedDatasets[index] = true;
      });
      if (fadedSeries.size) fadedSeriesByTile.set(fadedSeriesKey, [...fadedSeries]);
      existingChart.$muckDataSignature = signature;
      applyTileHeight(t.name);
      existingChart.update(changed ? undefined : "none");
      return;
    }
    disposeChartJs(slot);
    slot.innerHTML = pieBg + "<canvas></canvas>";
    applyTileHeight(t.name);
    const chart = new Chart(slot.querySelector("canvas"), config);
    chart.$muckFadedSeriesKey = fadedSeriesKey;
    chart.data.datasets.forEach((dataset, index) => {
      if (fadedSeries.has(String(dataset.label))) {
        (chart.$muckFadedDatasets || (chart.$muckFadedDatasets = {}))[index] = true;
      }
    });
    if (chart.$muckFadedDatasets) {
      fadedSeriesByTile.set(fadedSeriesKey, [...fadedSeries]);
      chart.update("none");
    }
    chart.$muckDataSignature = JSON.stringify({ labels: config.data.labels || null,
      datasets: config.data.datasets.map((dataset) => ({ label: dataset.label, data: dataset.data })) });
    charts.push(chart);
    // A deck slide can become active before its async query returns. Replay
    // now as well as on slide entry so late-loading charts get the same
    // presentation animation instead of arriving fully drawn.
    if (presentation && presentation.active && presentation.active.panel.dataset.tile === t.name) {
      presentationReplayCharts(presentation.active.panel);
    }
  }

  // A flame graph tile: one row per sampled stack in folded form. --stack is a
  // ';'-separated string ("main;parse;lex", root first) or a LIST column;
  // --value (optional, default 1 per row) is the sample count/weight. Rows
  // sharing a prefix merge into one frame, siblings sort by name, and each
  // frame's width is its share of the total. Root at the bottom (flame);
  // --direction down puts it at the top (icicle). Click a frame to zoom in.
  const FL_ROW = 18;
  const flameViews = new WeakMap();
  function mountFlame(slot, cols, rows, spec, db, table, focusPath = []) {
    spec = { ...spec, value: spec.value || "__muckdb_flame_weight" };
    slot.innerHTML = flameHtml(cols, rows, spec, db, table, focusPath);
    const box = slot.querySelector(".fl");
    if (box) flameViews.set(box, { cols, rows, spec, db, table });
  }
  function flameStack(v) {
    if (v == null) return [];
    const parts = Array.isArray(v) ? v : String(v).split(";");
    // Preserve exact frame names; list elements may contain semicolons or spaces.
    if (parts.some((p) => typeof p !== "string" || !p.length)) return [];
    return parts;
  }
  function flameHtml(cols, rows, spec, db, table, focusPath = []) {
    const si = cols.indexOf(spec.stack);
    if (si < 0) return '<div class="note">flame graphs need --stack (a \';\'-separated stack or a LIST column).</div>';
    const vi = spec.value ? cols.indexOf(spec.value) : -1;
    const root = { name: "all", value: 0, self: 0, children: new Map() };
    rows.forEach((r) => {
      const v = vi >= 0 ? Number(r[vi]) : 1;
      const frames = flameStack(r[si]);
      if (!isFinite(v) || v <= 0 || !frames.length) return;
      root.value += v;
      let node = root;
      frames.forEach((name) => {
        let child = node.children.get(name);
        if (!child) { child = { name, value: 0, self: 0, children: new Map() }; node.children.set(name, child); }
        child.value += v;
        node = child;
      });
      node.self += v;
    });
    if (!root.value) return '<div class="note">no stacks with a positive value.</div>';
    const f = vi >= 0 ? colFmt(db, spec.value, table) : null;
    const fv = (v) => f ? applyFmtHtml(f, round3(v)) : esc(fmtNum(round3(v)));
    const pct = (a, b) => b ? (a / b * 100).toFixed(a / b < 0.001 ? 3 : 1) + "%" : "—";
    // Keep every stack in the model. Cull only the current visible layout so
    // zooming into a small branch can reveal its previously hidden children.
    let focus = root;
    const ancestors = [];
    for (const name of focusPath) {
      ancestors.push(focus);
      focus = focus.children.get(name);
    }
    const minW = 1 / 4000;
    const frames = [];
    let maxDepth = 0, pruned = 0;
    const walk = (node, x0, depth, path, parentValue) => {
      const w = node.value / focus.value;
      if (w < minW) { pruned++; return; }
      const id = frames.length;
      frames.push({ node, x0, w, depth, path, parentValue });
      maxDepth = Math.max(maxDepth, depth);
      let x = x0;
      [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name)).forEach((c) => {
        walk(c, x, depth + 1, path.concat(c.name), node.value);
        x += c.value / focus.value;
      });
      return id;
    };
    ancestors.forEach((node, depth) => frames.push({ node, x0: 0, w: 1, depth,
      path: focusPath.slice(0, depth), parentValue: depth ? ancestors[depth - 1].value : root.value, ancestor: true }));
    walk(focus, 0, focusPath.length, focusPath, ancestors.at(-1)?.value || root.value);
    const down = spec.direction === "down";
    const top = (d) => (down ? d : maxDepth - d) * FL_ROW;
    // Shade each frame from the theme accent, keyed by its name, so the same
    // function reads as the same colour wherever it appears.
    const shade = (name) => {
      let h = 0;
      for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
      return mixColors("var(--primary)", 22 + (Math.abs(h) % 7) * 7, "var(--surface)");
    };
    const html = frames.map((fr, i) => {
      const n = fr.node, isRoot = fr.path.length === 0;
      const stack = isRoot ? "" : `<div class="tl-tip-sep"></div><span class="tl-tip-cat">${fr.path.map(esc).join(" → ")}</span>`;
      const tip = `<b>${esc(n.name)}</b>${stack}<div class="tl-tip-sep"></div><ul class="wm-tip-list">` +
        `<li><span class="wm-tip-lb">total</span><span class="wm-tip-c">${fv(n.value)}</span></li>` +
        `<li><span class="wm-tip-lb">self</span><span class="wm-tip-c">${fv(n.self)}</span></li>` +
        `<li><span class="wm-tip-lb">of all</span><span class="wm-tip-c">${pct(n.value, root.value)}</span></li>` +
        (isRoot ? "" : `<li><span class="wm-tip-lb">of parent</span><span class="wm-tip-c">${pct(n.value, fr.parentValue)}</span></li>`) + `</ul>`;
      const bg = isRoot ? mixColors("var(--muted)", 22, "var(--surface)") : shade(n.name);
      return `<div class="fl-frame wm-x${fr.ancestor ? " fl-anc" : ""}${fr.w < 0.012 ? " narrow" : ""}" data-fl="${i}" data-flpath="${attr(JSON.stringify(fr.path))}" data-x0="${fr.x0}" data-w="${fr.w}" data-d="${fr.depth}" data-name="${attr(n.name)}"
        style="left:${(fr.x0 * 100).toFixed(4)}%;width:${(fr.w * 100).toFixed(4)}%;top:${top(fr.depth)}px;background:${bg}" data-tip="${attr(tip)}">${esc(n.name)}</div>`;
    }).join("");
    const note = pruned ? `<div class="fl-note">${pruned.toLocaleString()} branch${pruned === 1 ? "" : "es"} under 0.025% of the current view hidden; zoom into their parent to reveal them.</div>` : "";
    const crumbs = focusPath.length ? ancestors.concat(focus).map((node, depth) =>
      `<button type="button" data-flpath="${attr(JSON.stringify(focusPath.slice(0, depth)))}">${esc(node.name)}</button>`).join(" › ") : "";
    return `<div class="fl"><div class="fl-crumb"><span class="fl-path">${crumbs}</span><span class="fl-total">${fv(root.value)} total</span><button class="tl-reset" type="button" data-flpath="[]" ${focusPath.length ? "" : "hidden"} title="Reset flame graph zoom">reset zoom</button></div>` +
      `<div class="fl-plot" style="height:${(maxDepth + 1) * FL_ROW}px">${html}</div>${note}</div>`;
  }
  document.addEventListener("click", (ev) => {
    const el = ev.target.closest?.("[data-flpath]");
    const box = el?.closest(".fl"), view = box && flameViews.get(box);
    if (view) mountFlame(box.parentElement, view.cols, view.rows, view.spec, view.db, view.table, JSON.parse(el.dataset.flpath));
  });
