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

test('an empty diagnostic bundle does not suppress independently available local evidence', async (t) => {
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
  globalThis.chrome = {
    runtime: { sendMessage: ({ type }, callback) => callback({
      ok: true,
      data: type === 'GPTLOCK_EXPORT_DIAGNOSTICS' ? null
        : { logs: [{ component: 'discovery', event: 'auto_verify_completed',
          timestamp: '2026-12-14T10:00:00Z', details: { outcome: 'partial', catalogTotal: 1, catalogVerified: 0 } }] },
    }) },
    storage: {
      onChanged: { addListener() {} },
      local: { get: async () => ({ gptworkModelVerificationHistoryEnabled: true, modelVerificationHistoryV1: [] }) },
    },
  };
  await import('../diagnostics.js?partial-read');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes.get('outcome')?.textContent, 'partial');
  assert.equal(nodes.get('historyState')?.textContent, '已启用 · 0 条');
  assert.equal(nodes.get('export')?.disabled, false);
  assert.match(nodes.get('status')?.textContent, /完整诊断包不可用/);
});

test('diagnostics keeps export disabled when no source can be read', async (t) => {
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

  for (const scenario of ['rejected', 'malformed', 'empty-logs']) {
    const nodes = new Map();
    globalThis.document = {
      createElement: node,
      getElementById: (id) => {
        if (!nodes.has(id)) nodes.set(id, node());
        return nodes.get(id);
      },
    };
    globalThis.chrome = {
      runtime: { sendMessage: ({ type }, callback) => {
        if (scenario === 'rejected') {
          callback({ ok: false, error: 'synthetic unavailable' });
        } else {
          callback({ ok: true, data: type === 'GPTLOCK_GET_RUNTIME_LOGS'
            ? { logs: scenario === 'empty-logs' ? [] : 'not an array' } : null });
        }
      } },
      storage: {
        onChanged: { addListener() {} },
        local: { get: async () => {
          if (scenario !== 'malformed') throw new Error('synthetic unavailable');
          return [];
        } },
      },
    };
    await import(`../diagnostics.js?all-sources-${scenario}`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(nodes.get('export')?.disabled, scenario !== 'empty-logs', scenario);
    assert.match(nodes.get('status')?.textContent,
      scenario === 'empty-logs' ? /完整诊断包不可用/ : /读取诊断数据失败/, scenario);
  }
});
