import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test, expect } from '../fixtures/test';
import { BINARY, SESSION_ID } from '../constants';

test.use({ sessionTiles: ['all', 'stack'] });

test('shows draggable table scrollbars only when needed in tiles and previews', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(`/session/${SESSION_ID}/`);
  const panel = page.locator('[data-tile="all"]');
  const frame = panel.locator('.table-scroll-frame');
  const viewport = frame.locator('.preview-wrap');
  const horizontal = frame.locator('.table-scrollbar.horizontal');
  const vertical = frame.locator('.table-scrollbar.vertical');
  await expect(horizontal).toBeVisible();
  await expect(vertical).toBeHidden();
  await panel.getByRole('button', { name: 'Resize rows' }).click();
  await expect(vertical).toBeVisible();
  const dragTrack = async (track: typeof horizontal, axis: 'x' | 'y') => {
    const thumb = (await track.locator('.table-scrollbar-thumb').boundingBox())!;
    const bounds = (await track.boundingBox())!;
    const x = thumb.x + thumb.width / 2, y = thumb.y + thumb.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(axis === 'x' ? bounds.x + bounds.width - 2 : x, axis === 'y' ? bounds.y + bounds.height - 2 : y, { steps: 5 });
    await page.mouse.up();
  };
  await dragTrack(horizontal, 'x');
  await expect.poll(() => viewport.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await dragTrack(vertical, 'y');
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  await panel.getByRole('button', { name: 'Tile settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Tile settings' });
  const preview = settings.locator('.settings-preview .table-scroll-frame');
  await expect(preview.locator('.table-scrollbar.horizontal')).toBeVisible();
  await expect(preview.locator('.table-scrollbar.vertical')).toBeVisible();
  await dragTrack(preview.locator('.table-scrollbar.horizontal'), 'x');
  await expect.poll(() => preview.locator('.preview-wrap').evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await dragTrack(preview.locator('.table-scrollbar.vertical'), 'y');
  await expect.poll(() => preview.locator('.preview-wrap').evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});

test('previews, saves, and resets table column settings', async ({ page }) => {
  await page.goto(`/session/${SESSION_ID}/`);
  const panel = page.locator('[data-tile="all"]');
  const headers = panel.locator('thead th');
  await expect(headers.first()).toHaveText('id');
  const actions = panel.locator('.panel-actions > button');
  await expect(actions.nth(-2)).toHaveAccessibleName('Tile settings');
  await expect(actions.last()).toHaveAccessibleName('Hide panel');
  await actions.nth(-2).click();
  const settings = page.getByRole('dialog', { name: 'Tile settings' });
  await expect(settings).toContainText('Click the eye to show or hide a column.');
  const save = settings.getByRole('button', { name: 'Save' });
  const idle = await save.evaluate((el) => getComputedStyle(el).backgroundColor);
  await save.hover();
  await expect(save).not.toHaveCSS('background-color', idle);

  const grip = settings.getByRole('button', { name: 'Reorder region' });
  const target = settings.locator('.settings-row').filter({ hasText: 'category' });
  const sourceBox = (await grip.boundingBox())!;
  const targetBox = (await target.boundingBox())!;
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + 3, { steps: 10 });
  const marker = settings.locator('.settings-insertion');
  const list = settings.locator('.settings-list');
  const scrollbar = settings.locator('.settings-scrollbar');
  await expect(scrollbar).toBeVisible();
  const thumb = scrollbar.locator('.settings-scrollbar-thumb');
  const thumbStart = (await thumb.boundingBox())!.y;
  await expect(marker).toBeVisible();
  const beforeScroll = (await marker.boundingBox())!.y;
  await list.evaluate((el) => { el.scrollTop = 6; });
  await expect.poll(async () => (await thumb.boundingBox())?.y ?? 0).toBeGreaterThan(thumbStart);
  await expect.poll(async () => (await marker.boundingBox())?.y ?? Infinity).toBeLessThan(beforeScroll);
  expect((await marker.boundingBox())!.y).toBeGreaterThan((await list.boundingBox())!.y);
  await list.evaluate((el) => { el.scrollTop = 0; });
  await page.mouse.up();
  await expect(marker).toBeHidden();
  const columnName = settings.locator('.column-visibility-name').filter({ hasText: /^id$/ });
  await columnName.evaluate((el) => el.addEventListener('transitionrun', (event) => {
    if (event instanceof TransitionEvent && event.propertyName === 'transform' && event.pseudoElement === '::after') {
      el.setAttribute('data-strike-animated', '');
    }
  }));
  await settings.getByRole('button', { name: 'Hide column id', exact: true }).click();
  await expect(columnName).toHaveAttribute('data-strike-animated', '');
  await expect(settings.getByRole('button', { name: 'Show column id', exact: true })).toHaveClass(/blink/);
  await expect(settings.locator('thead th').first()).toHaveText('region');
  await expect(headers.first()).toHaveText('id');
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(settings).toHaveCount(0);
  await page.reload();
  await expect(headers.first()).toHaveText('region');
  await expect(headers.filter({ hasText: /^id$/ })).toHaveCount(0);

  await panel.getByRole('button', { name: 'Tile settings' }).click();
  await settings.getByRole('button', { name: 'Reset to defaults' }).click();
  await settings.getByRole('button', { name: 'Cancel' }).click();
  await expect(headers.first()).toHaveText('region');

  await panel.getByRole('button', { name: 'Tile settings' }).click();
  await settings.getByRole('button', { name: 'Reset to defaults' }).click();
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(headers.first()).toHaveText('id');
});

test('shares chart settings with the CLI and preserves pinned colours across reorder', async ({ page, e2eState }) => {
  const cli = (...args: string[]) => JSON.parse(execFileSync(BINARY, [
    '--port', String(e2eState.port), 'session', 'settings', SESSION_ID, '--tile', 'stack', ...args,
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      XDG_DATA_HOME: join(e2eState.tmpDir, 'data'),
      XDG_STATE_HOME: join(e2eState.tmpDir, 'state'),
    },
  }));
  await page.goto(`/session/${SESSION_ID}/`);
  const panel = page.locator('[data-tile="stack"]');
  await panel.getByRole('button', { name: 'Tile settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Tile settings' });
  await expect(settings).toContainText('Choose a palette slot to pin a key’s colour.');
  await expect(settings.locator('.settings-swatch')).toHaveCount(3);
  const swatch = settings.locator('.settings-row')
    .filter({ has: page.getByRole('button', { name: 'Palette slot for eu' }) })
    .locator('.settings-swatch');
  const automatic = await swatch.evaluate((el) => getComputedStyle(el).backgroundColor);
  const original = await panel.locator('canvas').evaluate((canvas) => {
    const chart = (window as any).Chart.getChart(canvas);
    const sample = document.createElement('span');
    sample.style.background = chart.data.datasets.find((dataset: { label: string }) => dataset.label === 'eu').backgroundColor;
    return sample.style.backgroundColor;
  });
  expect(automatic).toBe(original);
  await settings.getByRole('button', { name: 'Palette slot for eu' }).click();
  const choices = settings.locator('.pick-row');
  await expect(choices.locator('.pick-sw i')).toHaveCount(9);
  await expect(choices.filter({ hasText: /^Automatic$/ }).locator('.pick-sw i')).toHaveCSS('background-color', automatic);
  const slot = choices.filter({ hasText: /^Slot 4$/ });
  const slotColor = await slot.locator('.pick-sw i').evaluate((el) => getComputedStyle(el).backgroundColor);
  await slot.click();
  await expect(swatch).toHaveCSS('background-color', slotColor);
  await expect(swatch).not.toHaveCSS('background-color', automatic);
  await settings.getByRole('button', { name: 'Reorder eu' }).press('ArrowUp');
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(settings).toHaveCount(0);
  expect(cli()).toMatchObject({ key_order: ['eu', 'us', 'apac'], palette_slots: { eu: 4 } });

  const datasets = () => panel.locator('canvas').evaluate((canvas) => {
    const chart = (window as any).Chart.getChart(canvas);
    return chart?.data.datasets.map(({ label, backgroundColor }: { label: string; backgroundColor: string }) =>
      ({ label, backgroundColor }));
  });
  await expect.poll(async () => (await datasets())?.map((d: { label: string }) => d.label)).toEqual(['eu', 'us', 'apac']);
  const pinned = (await datasets())[0].backgroundColor;
  expect(cli('--patch', '{"key_order":["apac","us","eu"]}')).toMatchObject({ palette_slots: { eu: 4 } });
  await expect.poll(async () => (await datasets())?.[2]).toEqual({ label: 'eu', backgroundColor: pinned });
});
