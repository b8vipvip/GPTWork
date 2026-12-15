import assert from 'node:assert/strict';
import test from 'node:test';

test('popup Help reports a rejected tab open and remains available to retry', async (t) => {
  const names = ['document', 'window', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, i) => originals[i]
    ? Object.defineProperty(globalThis, key, originals[i]) : delete globalThis[key]));
  const message = {};
  let click;
  let closed = 0;
  const urls = [];
  globalThis.document = {
    getElementById(id) {
      if (id === 'message') return message;
      return { addEventListener(_type, listener) { click = listener; } };
    },
  };
  globalThis.window = { close() { closed++; } };
  globalThis.chrome = {
    runtime: { getURL: (path) => 'extension-test:///' + path },
    tabs: { async create({ url }) {
      urls.push(url);
      if (urls.length === 1) throw new Error('synthetic tab failure');
    } },
  };
  await import('../popup-help.js');
  await click();
  assert.match(message.textContent, /无法打开帮助/);
  assert.equal(closed, 0);
  await click();
  assert.deepEqual(urls, ['extension-test:///help.html', 'extension-test:///help.html']);
  assert.equal(closed, 1);
});
