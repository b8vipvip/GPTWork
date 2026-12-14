import assert from 'node:assert/strict';
import test from 'node:test';

test('diagnostics refreshes again when local evidence changes after an in-flight read starts', async (t) => {
  const originalDocument = globalThis.document;
  const originalChrome = globalThis.chrome;
  t.after(() => {
    globalThis.document = originalDocument;
    globalThis.chrome = originalChrome;
  });
  const node = () => ({
    classList: { add() {}, remove() {}, toggle() {} },
    append() {}, replaceChildren() {}, addEventListener() {},
  });
  const nodes = new Map();
  globalThis.document = {
    createElement: node,
    getElementById: (id) => {
      if (!nodes.has(id)) nodes.set(id, node());
      return nodes.get(id);
    },
  };

  let onChanged;
  let releaseFirstRead;
  let reads = 0;
  const historyEnabled = 'gptworkModelVerificationHistoryEnabled';
  const history = 'modelVerificationHistoryV1';
  globalThis.chrome = {
    runtime: { sendMessage: (_message, callback) => callback({ ok: true, data: {} }) },
    storage: {
      onChanged: { addListener: (listener) => { onChanged = listener; } },
      local: { get: () => {
        reads++;
        return reads === 1
          ? new Promise((resolve) => { releaseFirstRead = resolve; })
          : Promise.resolve({ [historyEnabled]: true, [history]: [] });
      } },
    },
  };
  await import('../diagnostics.js');
  assert.equal(reads, 1);
  onChanged({ [historyEnabled]: { newValue: true } }, 'local');
  onChanged({ [history]: { newValue: [] } }, 'local');
  assert.equal(reads, 1, 'do not start overlapping reads');
  releaseFirstRead({ [historyEnabled]: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2, 'changes during the read coalesce into one follow-up read');
  assert.equal(nodes.get('historyState').textContent, '已启用 · 0 条');
});
