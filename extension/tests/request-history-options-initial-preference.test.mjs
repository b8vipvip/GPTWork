import assert from 'node:assert/strict';
import test from 'node:test';

test('request history startup cannot override newer preferences or accept premature input', async (t) => {
  const names = ['document', 'window', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, i) => originals[i]
    ? Object.defineProperty(globalThis, key, originals[i]) : delete globalThis[key]));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  for (const scenario of ['stale-success', 'stale-error', 'early-input']) {
    const nodes = new Map();
    const element = () => ({ append() {}, replaceChildren() {}, addEventListener(type, listener) { this[type] = listener; } });
    globalThis.document = {
      createElement: element, querySelector: element, addEventListener() {},
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, element());
        return nodes.get(id);
      },
    };
    globalThis.window = { addEventListener() {} };
    const key = 'gptworkRequestHistoryEnabled';
    let onChanged;
    let resolvePreference;
    let rejectPreference;
    let logReads = 0;
    const writes = [];
    globalThis.chrome = { storage: {
      local: {
        get: (name) => name === key ? new Promise((resolve, reject) => {
          resolvePreference = resolve;
          rejectPreference = reject;
        }) : (logReads++, Promise.resolve({ runtimeLogs: [] })),
        set: async (patch) => { writes.push(patch); },
      },
      onChanged: { addListener(listener) { onChanged = listener; } },
    } };
    await import(`../request-history-options.js?initial-preference-${scenario}`);
    const checkbox = nodes.get('requestHistoryEnabled');
    if (scenario === 'stale-success') {
      onChanged({ [key]: { newValue: false } }, 'local');
      resolvePreference({ [key]: true });
      await settle();
      assert.equal(checkbox.checked, false);
      assert.equal(logReads, 0);
      assert.equal(nodes.get('requestHistoryCount').textContent, '已关闭 / Off');
    } else if (scenario === 'stale-error') {
      onChanged({ [key]: { newValue: true } }, 'local');
      rejectPreference(new Error('obsolete failure'));
      await settle();
      assert.equal(checkbox.checked, true);
      assert.equal(logReads, 1);
    } else {
      assert.equal(checkbox.disabled, true);
      checkbox.checked = true;
      checkbox.change();
      assert.deepEqual(writes, []);
      assert.equal(logReads, 0);
      resolvePreference({ [key]: false });
      await settle();
      assert.equal(checkbox.disabled, false);
      checkbox.checked = true;
      checkbox.change();
      await settle();
      assert.deepEqual(writes, [{ [key]: true }]);
      assert.equal(logReads, 1);
    }
  }
});
