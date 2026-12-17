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

test('request history retries rejected refresh on the next focus without another storage event', async (t) => {
  const names = ['document', 'window', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, i) => originals[i]
    ? Object.defineProperty(globalThis, key, originals[i]) : delete globalThis[key]));
  const nodes = new Map();
  const element = () => ({ append() {}, replaceChildren() {}, addEventListener() {} });
  globalThis.document = {
    createElement: element, querySelector: element, addEventListener() {},
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    },
  };
  let onFocus;
  globalThis.window = { addEventListener(type, listener) { if (type === 'focus') onFocus = listener; } };
  let onChanged;
  let reads = 0;
  let rejectOldRead;
  const key = 'gptworkRequestHistoryEnabled';
  globalThis.chrome = { storage: {
    local: { get: async (name) => {
      if (name === key) return { [key]: true };
      if (++reads === 2) throw new Error('transient synthetic read failure');
      if (reads === 4) return new Promise((_, reject) => { rejectOldRead = reject; });
      return { runtimeLogs: [] };
    } },
    onChanged: { addListener(listener) { onChanged = listener; } },
  } };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await import('../request-history-options.js?retry-focus');
  await settle();
  assert.equal(reads, 1);
  onChanged({ runtimeLogs: { newValue: [] } }, 'local');
  onFocus();
  await settle();
  assert.equal(reads, 2);
  onFocus();
  await settle();
  assert.equal(reads, 3);
  onFocus();
  await settle();
  assert.equal(reads, 3, 'successful retry does not cause repeated reads');

  onChanged({ runtimeLogs: { newValue: [] } }, 'local');
  onFocus();
  await settle();
  onChanged({ runtimeLogs: { newValue: [] } }, 'local');
  onFocus();
  await settle();
  assert.equal(reads, 5, 'a newer event reads again');
  rejectOldRead(new Error('superseded synthetic read failure'));
  await settle();
  onFocus();
  await settle();
  assert.equal(reads, 5, 'a superseded failure does not undo a newer successful read');
});
