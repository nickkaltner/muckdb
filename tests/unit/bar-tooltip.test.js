const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const html = readFileSync(join(__dirname, '../../src/assets/index.html'), 'utf8');
const positioner = html.match(/^  function muckBarTop\(.*?^  }$/ms)[0];
const plugin = html.match(/^  const muckBarTooltip = \{.*?^  };$/ms)[0];
const { muckBarTop, muckBarTooltip } = runInNewContext(
  positioner + '\n' + plugin + '\n({ muckBarTop, muckBarTooltip })',
);

function place(caretX, caretY, height = 40) {
  const chart = { width: 300, height: 180, chartArea: { left: 48 } };
  const tooltip = {
    caretX, caretY, width: 100, height,
    options: { caretSize: 5, caretPadding: 2, cornerRadius: 6 },
  };
  muckBarTooltip.beforeTooltipDraw(chart, { tooltip }, { enabled: true });
  return tooltip;
}

test('flips below the bar when the measured tooltip cannot fit above', () => {
  const above = place(150, 62);
  assert.equal(above.xAlign, 'center');
  assert.equal(above.x, 100);
  assert.equal(above.yAlign, 'bottom');
  assert.equal(above.y + above.height, 55);

  const below = place(150, 62, 60);
  assert.equal(below.yAlign, 'top');
  assert.equal(below.y, 69);
});

test('uses the left corner and keeps the tooltip out of the y-axis gutter', () => {
  const tooltip = place(54, 90);
  assert.equal(tooltip.xAlign, 'left');
  assert.equal(tooltip.yAlign, 'bottom');
  assert.equal(tooltip.x, 48);
});

test('uses the right corner and keeps the tooltip inside the canvas', () => {
  const tooltip = place(288, 90);
  assert.equal(tooltip.xAlign, 'right');
  assert.equal(tooltip.yAlign, 'bottom');
  assert.equal(tooltip.x + tooltip.width, 299);
});

test('anchors to the top of the visible bar or stack regardless of segment order', () => {
  const segment = (y, base) => ({ element: { getProps: () => ({ x: 90, y, base }) } });
  const single = muckBarTop([segment(120, 100)]);
  assert.equal(single.y, 100);

  const stack = muckBarTop([segment(80, 120), segment(40, 80)]);
  assert.equal(stack.x, 90);
  assert.equal(stack.y, 40);
  assert.equal(muckBarTop([]), false);
});

test('draws a horizontal guide at the bar top only while hovered', () => {
  const calls = [];
  const ctx = Object.fromEntries(
    ['save', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'restore']
      .map((name) => [name, (...args) => calls.push([name, ...args])]),
  );
  let active = [{ element: {
    getProps: () => ({ x: 90, y: 60, base: 140 }),
    options: { backgroundColor: '#397abc' },
  } }];
  const chart = {
    ctx,
    tooltip: { getActiveElements: () => active },
    chartArea: { left: 48, right: 290, top: 10, bottom: 140 },
  };
  muckBarTooltip.beforeDatasetsDraw(chart, {}, { enabled: true });
  assert.equal(ctx.strokeStyle, '#397abc');
  assert.equal(ctx.globalAlpha, 0.4);
  assert.deepEqual(calls, [
    ['save'], ['beginPath'], ['moveTo', 48, 60], ['lineTo', 290, 60], ['stroke'], ['restore'],
  ]);

  calls.length = 0;
  active = [];
  muckBarTooltip.beforeDatasetsDraw(chart, {}, { enabled: true });
  assert.deepEqual(calls, []);
});
