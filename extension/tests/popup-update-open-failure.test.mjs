import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('default popup reports a rejected update tab open and lets the user retry', async (t) => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  const popup = await readFile(new URL(`../${manifest.action.default_popup}`, import.meta.url), 'utf8');
  assert.match(popup, /id="checkUpdate"/);
  assert.match(popup, /id="message" role="status"/);
  assert.match(popup, /src="popup-navigation.js"/);

  const names = ['document', 'window', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, index) => originals[index]
    ? Object.defineProperty(globalThis, key, originals[index]) : delete globalThis[key]));

  const message = {};
  const urls = [];
  let click;
  let closed = 0;
  let prevented = 0;
  let stopped = 0;
  const clickEvent = {
    preventDefault() { prevented++; },
    stopImmediatePropagation() { stopped++; },
  };
  globalThis.document = { getElementById(id) {
    if (id === 'message') return message;
    if (id === 'checkUpdate') return { addEventListener(_type, listener, options) {
      assert.equal(options.capture, true);
      click = listener;
    } };
    return null;
  } };
  globalThis.window = { close() { closed++; } };
  globalThis.chrome = {
    runtime: { getURL: (path) => 'extension-test:///' + path },
    tabs: { async create({ url }) {
      urls.push(url);
      if (urls.length === 1) throw new Error('synthetic tab failure');
    } },
  };

  await import('../popup-navigation.js');
  await click(clickEvent);
  assert.equal(message.textContent, '无法打开版本更新中心，请重试。');
  assert.equal(closed, 0);
  await click(clickEvent);
  assert.deepEqual(urls, Array(2).fill('extension-test:///update.html?check=1'));
  assert.equal(closed, 1);
  assert.equal(prevented, 2);
  assert.equal(stopped, 2);
});
