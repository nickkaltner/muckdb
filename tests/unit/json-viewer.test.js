const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const html = readFileSync(join(__dirname, '../../src/assets/index.html'), 'utf8');
const viewer = html.match(/^  function showJsonValue\(.*?^  }$/ms)[0];
const escapeHtml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function open(raw) {
  let change;
  let blocks;
  const layer = {
    set innerHTML(markup) {
      this.markup = markup;
      blocks = [...markup.matchAll(/<pre class="json-pre" data-jv-block>(.*?)<\/pre>/gs)]
        .map((match) => ({ textContent: match[1] }));
    },
    querySelector() {
      return this.markup.includes('Format JSON')
        ? { addEventListener: (event, listener) => { assert.equal(event, 'change'); change = listener; } }
        : null;
    },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-jv-block]');
      return blocks;
    },
    addEventListener() {},
  };
  const document = {
    createElement: () => layer,
    body: { appendChild: (element) => assert.equal(element, layer) },
  };
  const showJsonValue = runInNewContext('(' + viewer + ')', { document, esc: escapeHtml });
  showJsonValue(raw);
  return { markup: layer.markup, blocks, change };
}

test('nested JSON starts formatted and toggles both ways in every cell', () => {
  const values = [{ text: '<tag>' }, [1, 2]];
  const { markup, blocks, change } = open(JSON.stringify({ object: values[0], array: values[1] }));
  assert.match(markup, /<td class="jv-key">object<\/td>/);
  assert.match(markup, /type="checkbox" checked/);
  assert.deepEqual(blocks.map((block) => block.textContent),
    values.map((value) => escapeHtml(JSON.stringify(value, null, 2))));

  change({ target: { checked: false } });
  assert.deepEqual(blocks.map((block) => block.textContent), values.map((value) => JSON.stringify(value)));
  change({ target: { checked: true } });
  assert.deepEqual(blocks.map((block) => block.textContent), values.map((value) => JSON.stringify(value, null, 2)));
});

test('mixed arrays offer formatting and flat tables omit the control', () => {
  const array = [1, ['nested']];
  const mixed = open(JSON.stringify(array));
  assert.deepEqual(mixed.blocks, [{ textContent: JSON.stringify(array, null, 2) }]);
  mixed.change({ target: { checked: false } });
  assert.equal(mixed.blocks[0].textContent, JSON.stringify(array));

  const flat = open('[1,null,2]');
  assert.match(flat.markup, /<span class="null">NULL<\/span>/);
  assert.doesNotMatch(flat.markup, /Format JSON/);
});
