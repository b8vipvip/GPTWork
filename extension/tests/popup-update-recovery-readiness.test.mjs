import assert from 'node:assert/strict';
import test from 'node:test';

const key = 'gptlockUiUpdateStatus';
const tab = { id: 12, status: 'complete' };
let sequence = 0;

async function recoveryWrites({ tabs = [], inventoryError = false, monitors = [], debuggerTargets, contentReady = true }) {
  const originalChrome = globalThis.chrome;
  const originalDocument = globalThis.document;
  const nativeStatus = { connected: true, version: '0.5.253' };
  const status = {
    phase: 'error', targetVersion: '0.5.253', originalMasterEnabled: true,
    error: '更新已安装但功能恢复超时 ' + JSON.stringify({ expectedMonitorTabs: monitors }),
  };
  const writes = [];
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: '0.5.253' }), sendMessage(message, done) {
      assert.equal(message.type, 'GPTLOCK_GET_STATE');
      done({ ok: true, data: { nativeStatus } });
    } },
    storage: {
      local: {
        async get(keys) {
          return keys === key ? { [key]: status } : { nativeStatus, gptworkEnabledLocal: true };
        },
        async set(value) { writes.push(value); },
      },
      onChanged: { addListener() {} },
    },
    tabs: {
      async query() {
        if (inventoryError) throw new Error('temporary inventory read failure');
        return tabs;
      },
      sendMessage(id, message, done) {
        assert.equal(id, tab.id);
        assert.equal(message.type, 'GPTLOCK_COLLECT_PAGE_STATE');
        done({ ok: true, observation: contentReady ? { ready: true } : null });
      },
    },
    debugger: debuggerTargets === undefined ? undefined : { async getTargets() { return debuggerTargets; } },
  };
  globalThis.document = { getElementById: () => null };
  try {
    await import(new URL(`../popup-update-recovery.js?fixture=${++sequence}`, import.meta.url));
    await new Promise(resolve => setImmediate(resolve));
    return writes;
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.document = originalDocument;
  }
}

test('a failed tab inventory read cannot complete recovery', async () => {
  assert.deepEqual(await recoveryWrites({ inventoryError: true, monitors: [tab.id] }), []);
});

test('an available but empty inventory can complete recovery when previously watched tabs are closed', async () => {
  const [result] = await recoveryWrites({ tabs: [], monitors: [tab.id] });
  assert.equal(result[key].phase, 'complete');
  assert.equal(result[key].error, null);
});

test('missing debugger inventory cannot clear an outstanding tab monitor', async () => {
  assert.deepEqual(await recoveryWrites({ tabs: [tab], monitors: [tab.id] }), []);
});

test('a ready content runtime and attached monitor can complete recovery', async () => {
  const [result] = await recoveryWrites({
    tabs: [tab], monitors: [tab.id], debuggerTargets: [{ tabId: tab.id, attached: true }],
  });
  assert.equal(result[key].phase, 'complete');
});

test('an unattached monitor or unready content leaves recovery pending', async () => {
  assert.deepEqual(await recoveryWrites({ tabs: [tab], monitors: [tab.id], debuggerTargets: [] }), []);
  assert.deepEqual(await recoveryWrites({ tabs: [tab], contentReady: false }), []);
});
