import assert from 'node:assert/strict';
import test from 'node:test';

test('request-history preference stays authoritative if saving fails or another tab writes', async (t) => {
  const globals = ['document', 'window', 'chrome'];
  const originals = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => globals.forEach((key, i) => originals[i]
    ? Object.defineProperty(globalThis, key, originals[i]) : delete globalThis[key]));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const key = 'gptworkRequestHistoryEnabled';
  for (const scenario of ['failed-enable', 'failed-disable', 'unknown-after-failure', 'external-wins', 'save-success']) {
    const nodes = new Map();
    const element = () => ({ append() {}, replaceChildren() {}, addEventListener(name, handler) { this[name] = handler; } });
    const node = id => {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    };
    const wrapper = element();
    globalThis.document = { createElement: element, querySelector: () => wrapper, addEventListener() {}, getElementById: node };
    globalThis.window = { addEventListener() {} };
    const initial = scenario === 'failed-disable' || scenario === 'unknown-after-failure';
    let reads = 0, logReads = 0, onChanged, complete, fail;
    globalThis.chrome = { storage: {
      local: {
        get: async name => {
          if (name !== key) { logReads++; return { runtimeLogs: [] }; }
          reads++;
          if (reads > 1 && scenario === 'unknown-after-failure') throw Error('synthetic read failure');
          return { [key]: initial };
        },
        set: () => new Promise((resolve, reject) => { complete = resolve; fail = reject; }),
      },
      onChanged: { addListener(listener) { onChanged = listener; } },
    } };
    await import(`../request-history-options.js?save-preference-${scenario}`);
    await settle();
    const checkbox = node('requestHistoryEnabled');
    const status = node('requestHistorySaveStatus');
    assert.equal(checkbox.checked, initial);
    checkbox.checked = !initial;
    checkbox.change();
    await settle();
    assert.equal(checkbox.checked, initial, scenario + ': unconfirmed value is not displayed as saved');
    assert.equal(checkbox.disabled, true);
    if (scenario === 'save-success') {
      complete();
      await settle();
      assert.equal(checkbox.checked, true);
      assert.equal(checkbox.disabled, false);
      assert.equal(logReads, 1);
    } else if (scenario === 'external-wins') {
      onChanged({ [key]: { newValue: true } }, 'local');
      onChanged({ [key]: { newValue: false } }, 'local');
      complete();
      await settle();
      assert.equal(checkbox.checked, false, 'a newer notification must not be overwritten by save completion');
      assert.equal(wrapper.hidden, true);
    } else {
      fail(new Error('synthetic save failure'));
      await settle();
      const unknown = scenario === 'unknown-after-failure';
      assert.equal(checkbox.checked, unknown ? false : initial);
      assert.equal(checkbox.disabled, unknown);
      assert.equal(wrapper.hidden, unknown || !initial);
      assert.match(status.textContent, /未能保存/);
      if (unknown) assert.match(node('requestHistoryCount').textContent, /Unknown/);
      assert.equal(logReads, initial ? 1 : 0, 'a rejected enable cannot read history');
    }
  }
});
