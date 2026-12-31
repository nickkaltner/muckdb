import { test, expect } from '../fixtures/test';
import { BINARY, type E2EState } from '../constants';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { Page } from '@playwright/test';

// Contents is available in the wide desktop layout. Touch uses the same entries.
test.use({ viewport: { width: 1600, height: 900 }, hasTouch: true });

async function openSession(page: Page, state: E2EState, extra = 0): Promise<string> {
  const session = `reorder-${Date.now()}`;
  const env = { ...process.env, XDG_DATA_HOME: join(state.tmpDir, 'data'), XDG_STATE_HOME: join(state.tmpDir, 'state') };
  const run = (...args: string[]) => execFileSync(BINARY, ['--port', String(state.port), ...args], { env, stdio: 'pipe' });
  run('session', 'post', session, '--name', 'intro', '--title', 'Introduction', '--md', 'Start here.');
  run('session', 'section', session, '--name', 'analysis', '--title', 'Analysis');
  run('session', 'tile', session, '--name', 'chart', '--title', 'By category', '--db', join(state.tmpDir, 'widgets.duckdb'),
    '--view', 'by_category', '--chart', 'bar', '--x', 'category', '--y', 'n', '--caption', 'Widgets by category.');
  run('session', 'post', session, '--name', 'old', '--title', 'Historical context', '--md', 'Retain this hidden note.');
  run('session', 'hide', session, '--tile', 'old');
  run('session', 'post', session, '--name', 'details', '--title', 'Details', '--md', 'Supporting detail.');
  run('session', 'post', session, '--name', 'end', '--title', 'Conclusion', '--md', 'Finish here.');
  for (let index = 0; index < extra; index++) run('session', 'post', session, '--name', `extra-${index}`, '--md', `Note ${index}.`);
  await page.addInitScript(() => localStorage.setItem('muckdb.toc', '1'));
  await page.goto(`/session/${session}/`);
  await expect(page.locator('#session-toc')).toBeVisible();
  await expect(page.locator('#session-toc [data-toc]')).toHaveCount(5 + extra);
  await expect(page.locator('[data-tile="chart"] canvas')).toBeVisible();
  return session;
}

const panels = (page: Page) => page.locator('#panels > .panel').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.tile));
const contents = (page: Page) => page.locator('#session-toc [data-toc]').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.toc));

async function drag(page: Page, name: string, anchor: string, side: 'before' | 'after') {
  const item = page.locator(`[data-toc="${name}"]`);
  const target = page.locator(`[data-toc-row="${anchor}"]`);
  const start = await item.boundingBox(), end = await target.boundingBox();
  if (!start || !end) throw new Error('missing sidebar entry bounds');
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + (side === 'before' ? 2 : end.height - 2), { steps: 12 });
  await expect(target).toHaveAttribute('data-drop', side);
  await page.mouse.up();
}

test('dragging saves order, updates another viewer, and retains mounted charts and hidden tiles', async ({ page, context, e2eState }) => {
  const session = await openSession(page, e2eState);
  await page.locator('[data-tile="chart"] canvas').evaluate((canvas: any) => { canvas.identityMarker = 'same chart'; });
  const other = await context.newPage();
  await other.goto(`/session/${session}/`);
  await expect.poll(() => panels(other)).toEqual(['intro', 'analysis', 'chart', 'details', 'end']);
  await drag(page, 'intro', 'chart', 'after');
  const order = ['analysis', 'chart', 'intro', 'details', 'end'];
  await expect.poll(() => panels(page)).toEqual(order);
  await expect.poll(() => contents(page)).toEqual(order);
  await expect.poll(() => panels(other)).toEqual(order);
  expect(await page.locator('[data-tile="chart"] canvas').evaluate((canvas: any) => canvas.identityMarker)).toBe('same chart');
  const saved = await (await page.request.get(`/api/session?id=${session}`)).json();
  expect(saved.tiles.map((tile: any) => tile.name)).toEqual(['analysis', 'chart', 'intro', 'old', 'details', 'end']);
  expect(saved.tiles.find((tile: any) => tile.name === 'old').trashed).toBe(true);
  await expect(page.locator('#session-toc [data-restore="old"]')).toBeVisible();
  await expect(page.locator('#session-toc [data-toc="old"]')).toHaveCount(0);
  await page.reload();
  await expect.poll(() => contents(page)).toEqual(order);
  await expect.poll(() => panels(page)).toEqual(order);
  await drag(page, 'end', 'analysis', 'before');
  await expect.poll(() => panels(page)).toEqual(['end', 'analysis', 'chart', 'intro', 'details']);
  await page.screenshot({ path: test.info().outputPath('sidebar-order.png') });
  await other.close();
});

test('keyboard reordering moves sections individually and keeps the entry focused', async ({ page, e2eState }) => {
  await openSession(page, e2eState);
  const section = page.locator('[data-toc="analysis"]');
  await section.focus();
  await section.press('ArrowDown');
  await expect.poll(() => panels(page)).toEqual(['intro', 'chart', 'analysis', 'details', 'end']);
  await expect(section).toBeFocused();
  await expect(page.locator('#toc-reorder-status')).toContainText('Moved Analysis after By category');
  await section.press('ArrowUp');
  await expect.poll(() => panels(page)).toEqual(['intro', 'analysis', 'chart', 'details', 'end']);
  await expect(section).toBeFocused();
  // Boundary moves are no-ops; Enter on navigation still jumps to a panel.
  await page.locator('[data-toc="intro"]').press('ArrowUp');
  await expect.poll(() => panels(page)).toEqual(['intro', 'analysis', 'chart', 'details', 'end']);
  const details = page.locator('[data-toc="details"]');
  await details.click();
  await expect(details).toHaveClass(/active/);
  await page.locator('[data-toc="chart"]').press('Enter');
  await expect(page.locator('[data-toc="chart"]')).toHaveClass(/active/);
});

test('failed moves leave both lists in sync and invalid API moves preserve the session', async ({ page, e2eState }) => {
  const session = await openSession(page, e2eState);
  const before = await (await page.request.get(`/api/session?id=${session}`)).json();
  for (const data of [
    { session, tile: 'intro' },
    { session, tile: 'intro', before: 'end', after: 'chart' },
    { session, tile: 'missing', before: 'end' },
    { session, tile: 'intro', before: 'missing' },
  ]) {
    const response = await page.request.post('/api/session/move', { data });
    expect(response.ok()).toBe(false);
    expect((await (await page.request.get(`/api/session?id=${session}`)).json()).tiles).toEqual(before.tiles);
  }
  await page.route('**/api/session/move', route => route.fulfill({ status: 500, json: { error: 'Could not save this move' } }));
  await drag(page, 'intro', 'end', 'after');
  await expect(page.locator('#toast')).toContainText('Could not save this move');
  await expect.poll(() => panels(page)).toEqual(['intro', 'analysis', 'chart', 'details', 'end']);
  await expect.poll(() => contents(page)).toEqual(['intro', 'analysis', 'chart', 'details', 'end']);
  await expect(page.locator('[data-toc="intro"]')).toBeEnabled();
});

test('long contents auto-scroll during a drag and Escape cancels without saving', async ({ page, e2eState }) => {
  await openSession(page, e2eState, 40);
  const initial = await panels(page);
  let saves = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/session/move') saves++; });
  const item = page.locator('[data-toc="intro"]');
  const start = await item.boundingBox(), sidebar = await page.locator('#session-toc').boundingBox();
  if (!start || !sidebar) throw new Error('missing sidebar bounds');
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(sidebar.x + sidebar.width / 2, sidebar.y + sidebar.height - 8, { steps: 15 });
  await expect.poll(() => page.locator('#session-toc').evaluate(el => el.scrollTop)).toBeGreaterThan(100);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.locator('body')).not.toHaveClass(/toc-dragging/);
  expect(await panels(page)).toEqual(initial);
  expect(saves).toBe(0);
});

test('touch dragging saves the order, while touch cancellation and dropping outside do not', async ({ page, context, e2eState }) => {
  await openSession(page, e2eState);
  const cdp = await context.newCDPSession(page);
  const start = await page.locator('[data-toc="intro"]').boundingBox();
  const end = await page.locator('[data-toc-row="end"]').boundingBox();
  if (!start || !end) throw new Error('missing sidebar bounds');
  const from = { x: start.x + start.width / 2, y: start.y + start.height / 2 };
  const to = { x: end.x + end.width / 2, y: end.y + end.height - 2 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] });
  await expect(page.locator('[data-toc-row="end"]')).toHaveAttribute('data-drop', 'after');
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await expect(page.locator('body')).not.toHaveClass(/toc-dragging/);
  expect(await panels(page)).toEqual(['intro', 'analysis', 'chart', 'details', 'end']);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => panels(page)).toEqual(['analysis', 'chart', 'details', 'end', 'intro']);
  await page.locator('[data-toc="details"]').tap();
  await expect(page.locator('[data-toc="details"]')).toHaveClass(/active/);
  const moved = await page.locator('[data-toc="intro"]').boundingBox();
  if (!moved) throw new Error('missing moved entry');
  await page.mouse.move(moved.x + moved.width / 2, moved.y + moved.height / 2);
  await page.mouse.down();
  await page.mouse.move(10, 10, { steps: 10 });
  await page.mouse.up();
  expect(await panels(page)).toEqual(['analysis', 'chart', 'details', 'end', 'intro']);
  await expect(page.locator('body')).not.toHaveClass(/toc-dragging/);
});
