import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test, expect } from '../fixtures/test';
import { BINARY, SESSION_ID } from '../constants';

test.use({ sessionTiles: ['by-cat'] });

test('bar fill and fitted y range preview, persist, and reset', async ({ page, e2eState }) => {
  const cli = (...args: string[]) => execFileSync(BINARY, [
    '--port', String(e2eState.port), 'session', ...args,
  ], { encoding: 'utf8', env: { ...process.env,
    XDG_DATA_HOME: join(e2eState.tmpDir, 'data'), XDG_STATE_HOME: join(e2eState.tmpDir, 'state') } });
  cli('tile', SESSION_ID, '--name', 'by-cat', '--db', join(e2eState.tmpDir, 'widgets.duckdb'),
    '--sql', "SELECT * FROM (VALUES ('A', 100), ('B', 110), ('C', NULL)) t(category, n)",
    '--chart', 'bar', '--x', 'category', '--y', 'n', '--target', '90|target');
  await page.goto(`/session/${SESSION_ID}/`);
  const panel = page.locator('[data-tile="by-cat"]');
  const settings = page.getByRole('dialog', { name: 'Tile settings' });
  const range = settings.getByLabel('Y-axis range');
  const fill = settings.getByLabel('Bar fill');
  const yMin = (canvas: import('@playwright/test').Locator) => canvas.evaluate((element) => {
    const chart = (window as any).Chart.getChart(element);
    return chart?.scales?.y?.min ?? null;
  });
  await panel.getByRole('button', { name: 'Tile settings' }).click();
  await expect(range).toHaveValue('zero');
  await range.selectOption('tight');
  await fill.selectOption('solid');
  await expect.poll(() => yMin(settings.locator('canvas'))).toBeGreaterThan(0);
  expect(await yMin(settings.locator('canvas'))).toBeLessThanOrEqual(90);
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => yMin(panel.locator('canvas'))).toBeGreaterThan(0);
  await page.reload();
  await panel.getByRole('button', { name: 'Tile settings' }).click();
  await expect(range).toHaveValue('tight');
  await expect(fill).toHaveValue('solid');
  await settings.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(range).toHaveValue('zero');
  await expect(fill).toHaveValue('gradient');
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => yMin(panel.locator('canvas'))).toBe(0);
});
