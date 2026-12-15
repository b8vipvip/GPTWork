import assert from 'node:assert/strict';
import test from 'node:test';

test('local log clear cannot race an in-flight export, then becomes available again', async (t) => {
  const names = ['document', 'window', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, index) => originals[index]
    ? Object.defineProperty(globalThis, key, originals[index]) : delete globalThis[key]));
  const nodes = new Map();
  const calls = [];
  let reads = 0;
  let finishExport;
  let downloads = 0;
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  globalThis.document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, { addEventListener(_type, listener) { this.click = listener; } });
      return nodes.get(id);
    },
    createElement() { return { click() { downloads++; } }; },
  };
  globalThis.window = { confirm: () => true, setTimeout(callback) { callback(); } };
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: '0.0.0' }),
      sendMessage({ type }, callback) {
        calls.push(type);
        const finish = () => callback({ ok: true, data: { logs: [] } });
        if (type === 'GPTLOCK_GET_RUNTIME_LOGS' && ++reads === 2) finishExport = finish;
        else finish();
      },
    },
    storage: { local: { set: async () => {} } },
  };
  await import('../settings-local-logs.js');
  const exportButton = nodes.get('exportLocalLogs');
  const clearButton = nodes.get('clearLocalLogs');
  exportButton.click();
  assert.equal(clearButton.disabled, true);
  clearButton.click();
  assert.equal(calls.includes('GPTLOCK_CLEAR_RUNTIME_LOGS'), false);
  finishExport();
  await tick();
  assert.equal(downloads, 1);
  assert.equal(clearButton.disabled, false);
  clearButton.click();
  await tick();
  assert.equal(calls.filter((type) => type === 'GPTLOCK_CLEAR_RUNTIME_LOGS').length, 1);
});

test('late bootstrap responses cannot overwrite the outcome of clearing local logs', async (t) => {
  const names = ['document', 'window', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, index) => originals[index]
    ? Object.defineProperty(globalThis, key, originals[index]) : delete globalThis[key]));
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  for (const scenario of ['stale-count', 'stale-error', 'clear-failure']) {
    const nodes = new Map();
    let reads = 0;
    let writes = 0;
    let finishInitial;
    globalThis.document = {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, { addEventListener(_type, listener) { this.click = listener; } });
        return nodes.get(id);
      },
    };
    globalThis.window = { confirm: () => true };
    globalThis.chrome = {
      runtime: { sendMessage({ type }, callback) {
        if (type === 'GPTLOCK_GET_RUNTIME_LOGS') {
          if (++reads === 1) finishInitial = callback;
          else callback({ ok: true, data: { logs: [{}, {}] } });
        } else if (scenario === 'clear-failure') {
          callback({ ok: false, error: 'synthetic clear failure' });
        } else callback({ ok: true, data: {} });
      } },
      storage: { local: { async set() { writes++; } } },
    };
    await import(`../settings-local-logs.js?bootstrap-${scenario}`);
    nodes.get('clearLocalLogs').click();
    await tick();
    finishInitial(scenario === 'stale-error' ? { ok: false, error: 'obsolete failure' }
      : { ok: true, data: { logs: [{}] } });
    await tick();
    assert.equal(nodes.get('localLogCount').textContent,
      scenario === 'clear-failure' ? '2 / 2000' : '0 / 2000', scenario);
    assert.match(nodes.get('localLogMessage').textContent,
      scenario === 'clear-failure' ? /清空失败/ : /已清空/, scenario);
    assert.equal(writes, scenario === 'clear-failure' ? 0 : 1, scenario);
    assert.equal(reads, scenario === 'clear-failure' ? 2 : 1, scenario);
    assert.equal(nodes.get('clearLocalLogs').disabled, false, scenario);
  }
});
