import assert from 'node:assert/strict';
import test from 'node:test';

function setup(t) {
  const names = ['document', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, i) => originals[i]
    ? Object.defineProperty(globalThis, key, originals[i]) : delete globalThis[key]));
  const nodes = new Map();
  const element = () => ({ append() {}, replaceChildren() {}, addEventListener() {} });
  globalThis.document = {
    createElement: element,
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    },
  };
  return nodes;
}

test('late settings reads cannot restore model-verification history cleared by another tab', async (t) => {
  const nodes = setup(t);
  const enabled = 'gptworkModelVerificationHistoryEnabled';
  const history = 'modelVerificationHistoryV1';
  let onChanged;
  let finishRead;
  globalThis.chrome = { storage: {
    local: { get: (key) => key === enabled ? Promise.resolve({ [enabled]: true })
      : new Promise((resolve) => { finishRead = resolve; }) },
    onChanged: { addListener(listener) { onChanged = listener; } },
  } };
  await import('../model-verification-history-options.js');
  assert.equal(typeof finishRead, 'function');
  onChanged({ [history]: { oldValue: [{ outcome: 'partial' }] } }, 'local');
  assert.equal(nodes.get('modelVerificationHistoryCount').textContent, '共 0 次');
  finishRead({ [history]: [{ outcome: 'partial' }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes.get('modelVerificationHistoryCount').textContent, '共 0 次');
  onChanged({ [history]: { newValue: [{ outcome: 'unverified' }] } }, 'local');
  assert.equal(nodes.get('modelVerificationHistoryCount').textContent, '共 1 次');
});

test('late initial enabled read cannot undo another tab turning history off', async (t) => {
  const nodes = setup(t);
  const enabled = 'gptworkModelVerificationHistoryEnabled';
  let finishEnabled;
  let onChanged;
  let historyReads = 0;
  globalThis.chrome = { storage: {
    local: { get: (key) => key === enabled
      ? new Promise((resolve) => { finishEnabled = resolve; })
      : (historyReads++, Promise.resolve({})) },
    onChanged: { addListener(listener) { onChanged = listener; } },
  } };
  await import('../model-verification-history-options.js?stale-enabled');
  onChanged({ [enabled]: { oldValue: true, newValue: false } }, 'local');
  finishEnabled({ [enabled]: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes.get('modelVerificationHistoryCount').textContent, '已关闭 / Off');
  assert.equal(historyReads, 0);
});

test('model-history preference is unavailable until initialized and stale saves do not override storage', async (t) => {
  const names = ['document', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, i) => originals[i]
    ? Object.defineProperty(globalThis, key, originals[i]) : delete globalThis[key]));
  for (const scenario of ['history-event', 'preference-event', 'initial-error']) {
    const nodes = new Map();
    const element = () => ({ append() {}, replaceChildren() {}, addEventListener(type, listener) { this[type] = listener; } });
    globalThis.document = {
      createElement: element,
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, element());
        return nodes.get(id);
      },
    };
    const enabled = 'gptworkModelVerificationHistoryEnabled';
    const history = 'modelVerificationHistoryV1';
    let resolveInitial;
    let rejectInitial;
    let onChanged;
    let rejectWrite;
    let writes = 0;
    globalThis.chrome = { storage: {
      local: {
        get: (key) => key === enabled ? new Promise((resolve, reject) => {
          resolveInitial = resolve;
          rejectInitial = reject;
        }) : Promise.resolve({ [history]: [{ outcome: 'partial' }] }),
        set: () => new Promise((_, reject) => { writes++; rejectWrite = reject; }),
      },
      onChanged: { addListener(listener) { onChanged = listener; } },
    } };
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await import(`../model-verification-history-options.js?preference-lifecycle-${scenario}`);
    const checkbox = nodes.get('modelVerificationHistoryEnabled');
    assert.equal(checkbox.disabled, true);
    checkbox.checked = false;
    checkbox.change();
    assert.equal(writes, 0);
    if (scenario === 'initial-error') {
      rejectInitial(new Error('synthetic read rejection'));
      await settle();
      assert.equal(checkbox.disabled, true);
      assert.match(nodes.get('modelVerificationHistoryMessage').textContent, /无法读取/);
      onChanged({ [enabled]: { newValue: true } }, 'local');
      assert.equal(checkbox.disabled, false);
      assert.equal(checkbox.checked, true);
      continue;
    }
    resolveInitial({ [enabled]: true });
    await settle();
    assert.equal(checkbox.disabled, false);
    assert.equal(checkbox.checked, true);
    checkbox.checked = false;
    checkbox.change();
    assert.equal(checkbox.disabled, true);
    checkbox.change();
    assert.equal(writes, 1);
    if (scenario === 'history-event') onChanged({ [history]: { newValue: [{}, {}] } }, 'local');
    else onChanged({ [enabled]: { newValue: false } }, 'local');
    rejectWrite(new Error('synthetic write rejection'));
    await settle();
    assert.equal(checkbox.disabled, false);
    assert.equal(checkbox.checked, scenario === 'history-event');
    assert.equal(nodes.get('modelVerificationHistoryCount').textContent,
      scenario === 'history-event' ? '共 2 次' : '已关闭 / Off');
    if (scenario === 'history-event') assert.match(nodes.get('modelVerificationHistoryMessage').textContent, /未能保存/);
    else assert.equal(nodes.get('modelVerificationHistoryMessage').textContent, '');
  }
});
