import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../model-catalog-options.js', import.meta.url), 'utf8');
const catalogKey = 'gptworkSharedKnownModelsV1';
const snapshot = (model, schema = 3) => ({
  modelDiscoverySchemaVersion: schema,
  [catalogKey]: model ? [{ model, enabled: true }] : [],
  policy: { lockedModels: model ? [model] : [] },
});

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; }
  append(...elements) { for (const element of elements) { element.parentElement = this; this.children.push(element); } }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector) {
    const model = selector.match(/^input\[name="model"\](?:\[value="([^"]+)"\])?$/);
    const match = (child) => model
      ? child.tag === 'input' && child.name === 'model' && (!model[1] || child.value === model[1])
      : child.tag === selector;
    return this.children.flatMap((child) => [...(match(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  closest(selector) { return selector === '.check-row' && this.parentElement?.className === 'check-row' ? this.parentElement : null; }
  remove() { this.parentElement.children = this.parentElement.children.filter((child) => child !== this); }
}

function fixture() {
  const reads = [], writes = [];
  const container = new Element('div');
  let changed;
  const pending = (queue, value) => new Promise((resolve) => queue.push({ resolve, value }));
  vm.runInNewContext(source, {
    CSS: { escape: (value) => value },
    document: { createElement: (tag) => new Element(tag), getElementById: () => container },
    chrome: { storage: {
      sync: { get: () => pending(reads), set: (patch) => pending(writes, patch) },
      onChanged: { addListener: (listener) => { changed = listener; } },
    } },
  });
  return {
    reads, writes,
    signal: (key = catalogKey) => changed({ [key]: {} }, 'sync'),
    models: () => container.querySelectorAll('input[name="model"]').map((input) => [input.value, input.checked]),
  };
}

const step = () => new Promise((resolve) => setImmediate(resolve));

test('an older catalog response cannot replace a newer empty catalog', async () => {
  const ui = fixture();
  ui.signal();
  ui.reads[1].resolve(snapshot(null));
  await step();
  ui.reads[0].resolve(snapshot('model-retired'));
  await step();
  assert.deepEqual(ui.models(), []);
  assert.equal(ui.writes.length, 0);
});

test('a stale legacy read cannot start a migration after a newer refresh', async () => {
  const ui = fixture();
  ui.signal('policy');
  ui.reads[1].resolve(snapshot('model-current'));
  await step();
  ui.reads[0].resolve(snapshot('model-old', 2));
  await step();
  assert.equal(ui.writes.length, 0);
  assert.deepEqual(ui.models(), [['model-current', true]]);
});

test('a completed older migration cannot repaint after a newer refresh', async () => {
  const ui = fixture();
  ui.reads[0].resolve(snapshot('model-old', 2));
  await step();
  assert.equal(ui.writes.length, 1);
  ui.signal();
  ui.reads[1].resolve(snapshot('model-current'));
  await step();
  ui.writes[0].resolve();
  await step();
  assert.deepEqual(ui.models(), [['model-current', true]]);
});
