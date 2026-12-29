import { test, expect } from '../fixtures/test';
import { BINARY, SESSION_ID } from '../constants';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

test('seeded session renders its tiles', async ({ page }) => {
  await page.goto(`/session/${SESSION_ID}/`);

  // Markdown tile.
  await expect(page.locator('.panel[data-tile="summary"]')).toBeVisible();
  await expect(page.getByText('200 widgets', { exact: false })).toBeVisible();

  // Each chart tile's panel is present by title.
  await expect(page.locator('.panel', { hasText: 'By category' })).toBeVisible();
  await expect(page.locator('.panel', { hasText: 'By day' })).toBeVisible();
  await expect(page.locator('.panel', { hasText: 'All widgets' })).toBeVisible();
});

test('table tile accents tied extrema and updates them with the text filter', async ({ page, e2eState }) => {
  const env = {
    ...process.env,
    XDG_DATA_HOME: join(e2eState.tmpDir, 'data'),
    XDG_STATE_HOME: join(e2eState.tmpDir, 'state'),
  };
  const run = (args: string[]) => execFileSync(BINARY, ['--port', String(e2eState.port), ...args], { env, stdio: 'pipe' });
  const db = join(e2eState.tmpDir, 'extremes.duckdb');
  run([db, '-c', "CREATE TABLE scores AS SELECT * FROM (VALUES ('alpha', 10, 2), ('beta', 10, 5), ('gamma', 3, NULL)) t(name, score, latency)"]);
  run(['format', db, 'score', '--suffix', ' pts']);
  run(['session', 'tile', 'extremes', '--name', 'scores', '--db', db, '--view', 'scores',
    '--chart', 'table', '--accent-max', 'score', '--accent-min', 'latency', '--caption', 'Extremes.']);

  await page.goto('/session/extremes/');
  const tile = page.locator('.panel[data-tile="scores"]');
  const row = (name: string) => tile.locator('tbody tr').filter({ hasText: name });
  await expect(row('alpha').locator('td.tile-extreme')).toHaveCount(2);
  await expect(row('beta').locator('td.tile-extreme')).toHaveCount(1);
  await expect(row('gamma').locator('td.tile-extreme')).toHaveCount(0);
  const accentStyle = await row('alpha').locator('td.tile-extreme').first().evaluate((cell) => ({
    color: getComputedStyle(cell).color,
    weight: getComputedStyle(cell).fontWeight,
  }));
  expect(accentStyle.color).toBe(await tile.locator('thead th').first().evaluate((head) => getComputedStyle(head).color));
  expect(accentStyle.weight).toBe('400');
  const mutedAffix = await row('gamma').locator('td .fmt-affix').evaluate((suffix) => getComputedStyle(suffix).color);
  await expect(row('alpha').locator('td.tile-extreme .fmt-affix')).toHaveCSS('color', mutedAffix);
  expect(mutedAffix).not.toBe(accentStyle.color);

  await tile.locator('[data-tfilter]').fill('beta');
  await expect(row('beta').locator('td.tile-extreme')).toHaveCount(2);
  await tile.locator('[data-tfilter]').fill('gamma');
  await expect(row('gamma').locator('td.tile-extreme')).toHaveCount(1);
});

test('table settings highlight column maxima, preview and reset them', async ({ page, e2eState }) => {
  const env = { ...process.env, XDG_DATA_HOME: join(e2eState.tmpDir, 'data'), XDG_STATE_HOME: join(e2eState.tmpDir, 'state') };
  const run = (args: string[]) => execFileSync(BINARY, ['--port', String(e2eState.port), ...args], { env, stdio: 'pipe' });
  const db = join(e2eState.tmpDir, 'maxima.duckdb');
  run([db, '-c', "CREATE TABLE scores AS SELECT * FROM (VALUES ('9', 10, 2), ('8', 10, 5), ('7', 3, NULL)) t(name, score, latency)"]);
  run(['session', 'tile', 'maxima', '--name', 'scores', '--db', db, '--view', 'scores', '--chart', 'table', '--caption', 'Scores.']);
  await page.goto('/session/maxima/');
  const tile = page.locator('.panel[data-tile="scores"]');
  const rows = tile.locator('tbody tr');
  await tile.getByRole('button', { name: 'Tile settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Tile settings' });
  const score = settings.getByRole('button', { name: 'Highlight maximum in score' });
  const latency = settings.getByRole('button', { name: 'Highlight maximum in latency' });
  await score.click();
  await expect(settings.locator('tbody tr').first().locator('td.tile-extreme')).toHaveCount(1);
  await expect(settings.locator('tbody tr').nth(1).locator('td.tile-extreme')).toHaveCount(1);
  await expect(rows.locator('td.tile-extreme')).toHaveCount(0);
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(rows.nth(0).locator('td.tile-extreme')).toHaveCount(1);
  await expect(rows.nth(1).locator('td.tile-extreme')).toHaveCount(1);
  await expect(rows.nth(2).locator('td.tile-extreme')).toHaveCount(0);
  await page.reload();
  await expect(rows.nth(1).locator('td.tile-extreme')).toHaveCount(1);
  await tile.locator('[data-tfilter]').fill('7');
  await expect(rows.first().locator('td.tile-extreme')).toHaveCount(1);
  await tile.locator('[data-tfilter]').fill('');
  await tile.getByRole('button', { name: 'Tile settings' }).click();
  await expect(score).toHaveAttribute('aria-pressed', 'true');
  await expect(latency).toHaveAttribute('aria-pressed', 'false');
  await latency.click();
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(rows.nth(1).locator('td.tile-extreme')).toHaveCount(2);
  await tile.getByRole('button', { name: 'Tile settings' }).click();
  await settings.getByRole('button', { name: 'Reset to defaults' }).click();
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(rows.locator('td.tile-extreme')).toHaveCount(0);
});

test('linked session UUID is shown beside the picker and copies', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`/session/${SESSION_ID}/`);

  const uuid = '11111111-2222-4333-8444-555555555555';
  const agent = page.locator('#session-agent');
  await expect(agent.locator('.sh-label')).toHaveText('session uuid');
  await expect(agent.locator('.sh-uuid')).toHaveText(uuid);
  await agent.locator('[title="Copy session UUID"]').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(uuid);
});

test('current thread UUID is shown when legacy agent session provenance is absent', async ({ page }) => {
  await page.route(`/api/session?id=${SESSION_ID}`, async (route) => {
    const response = await route.fetch();
    const session = await response.json();
    delete session.agent_session;
    session.thread_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await route.fulfill({ response, json: session });
  });
  await page.goto(`/session/${SESSION_ID}/`);

  const agent = page.locator('#session-agent');
  await expect(agent.locator('.sh-uuid')).toHaveText('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  await expect(agent.locator('[title="Copy session UUID"]')).toHaveAttribute(
    'data-copytext', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
});

test('session routing help overlays content without changing toolbar overflow', async ({ page }) => {
  await page.goto(`/session/${SESSION_ID}/`);

  const nav = page.locator('#session-nav');
  await expect(nav).toBeVisible();
  const overflow = await nav.evaluate((node) => ({
    horizontal: node.scrollWidth > node.clientWidth,
    vertical: node.scrollHeight > node.clientHeight,
  }));
  expect(overflow).toEqual({ horizontal: false, vertical: false });

  const button = page.locator('#session-info-btn');
  const exportButton = page.locator('#export-btn');
  await expect(button).toBeVisible();
  const [infoBox, exportBox, radius] = await Promise.all([
    button.boundingBox(),
    exportButton.boundingBox(),
    button.evaluate((node) => getComputedStyle(node).borderRadius),
  ]);
  expect(Math.abs(infoBox!.height - exportBox!.height)).toBeLessThan(1);
  expect(infoBox?.width).toBe(infoBox?.height);
  expect(Number.parseFloat(radius)).toBeLessThan((infoBox?.width ?? 0) / 2);

  await button.hover();
  const popover = page.locator('#session-info-pop');
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('Session details');
  await expect(popover).toContainText('Last updated');
  await expect(popover.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/);
  const expectedUpdated = await page.evaluate(async (sessionId) => {
    const session = await (await fetch(`/api/session?id=${sessionId}`)).json();
    return new Date(Number(session.updated)).toLocaleString(document.documentElement.lang);
  }, SESSION_ID);
  await expect(popover.locator('time')).toHaveText(expectedUpdated);
  const [popoverBox, bodyBox] = await Promise.all([
    popover.boundingBox(),
    page.locator('#session-body').boundingBox(),
  ]);
  expect(popoverBox!.y + popoverBox!.height).toBeGreaterThan(bodyBox!.y);
  expect(await popover.evaluate((node) => node.parentElement?.id)).toBe('view-sessions');
});

test('time-axis labels leave breathing room and reveal their full timestamp on hover', async ({ page }) => {
  await page.goto(`/session/${SESSION_ID}/`);
  const canvas = page.locator('.panel[data-tile="by-day"] canvas');
  await expect(canvas).toBeVisible();
  await canvas.scrollIntoViewIfNeeded();
  // Derive the pointer position from Chart.js, keeping the test independent of
  // browser size and the chart panel's position in the page.
  const tick = await canvas.evaluate((node) => {
    const chart = (window as any).Chart.getChart(node as HTMLCanvasElement);
    const x = chart.scales.x, rect = (node as HTMLCanvasElement).getBoundingClientRect();
    const i = Math.floor(x.ticks.length / 2);
    return {
      x: rect.left + x.getPixelForTick(i) * rect.width / chart.width,
      y: rect.top + ((x.top + x.bottom) / 2) * rect.height / chart.height,
      count: x.ticks.length,
      labelPadding: x.options.ticks.padding,
      tickLength: x.options.grid.tickLength,
    };
  });
  expect(tick.count).toBeLessThanOrEqual(9);
  expect(tick.labelPadding).toBe(3);
  expect(tick.tickLength).toBe(4);
  await page.mouse.move(tick.x, tick.y);
  const tip = page.locator('.chart-time-tip');
  await expect(tip).toBeVisible();
  await expect(tip).toContainText('2026-');
  await expect(tip).toContainText('UTC');
});

test('screenshot capture height includes the scaled chart x-axis', async ({ page }) => {
  await page.goto(`/session/${SESSION_ID}/?shot=1&tile=by-day`);
  await expect(page.locator('.panel-chart canvas')).toBeVisible();
  await expect.poll(() => page.locator('html').getAttribute('data-shot-ready')).toBe('1');
  const dimensions = await page.evaluate(() => ({
    stamped: Number(document.documentElement.dataset.shotH),
    rendered: Math.ceil(document.body.getBoundingClientRect().height),
  }));
  expect(dimensions.stamped).toBeGreaterThanOrEqual(dimensions.rendered);
});
