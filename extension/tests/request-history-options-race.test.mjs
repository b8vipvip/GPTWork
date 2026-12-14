import assert from 'node:assert/strict';
import test from 'node:test';

test('an in-flight history read cannot repaint the panel after history is disabled', async (t) => {
  const names = ['document', 'window', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, i) => originals[i]
    ? Object.defineProperty(globalThis, key, originals[i]) : delete globalThis[key]));
  const nodes = new Map();
  const node = () => ({ addEventListener() {}, append() {}, replaceChildren() {} });
  globalThis.document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, node());
      return nodes.get(id);
    },
    querySelector: node, createElement: node, addEventListener() {},
  };
  globalThis.window = { addEventListener() {} };
  let storageChanged;
  let finishRead;
  const key = 'gptworkRequestHistoryEnabled';
  globalThis.chrome = { storage: {
    local: { get: (name) => name === key ? Promise.resolve({ [key]: true })
      : new Promise((resolve) => { finishRead = resolve; }) },
    onChanged: { addListener: (listener) => { storageChanged = listener; } },
  } };
  await import('../request-history-options.js');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishRead, 'function');
  storageChanged({ [key]: { newValue: false } }, 'local');
  assert.equal(nodes.get('requestHistoryCount').textContent, '已关闭 / Off');
  finishRead({ runtimeLogs: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes.get('requestHistoryCount').textContent, '已关闭 / Off');
});
