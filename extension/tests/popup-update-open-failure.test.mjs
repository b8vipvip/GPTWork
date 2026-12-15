import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';

test('default popup opens the update center once and permits a retry after a failed open', async (t) => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  const popup = await readFile(new URL(`../${manifest.action.default_popup}`, import.meta.url), 'utf8');
  assert.match(popup, /id="checkUpdate"/);
  assert.match(popup, /id="message" role="status"/);
  const controllers = [...popup.matchAll(/<script type="module" src="([^"]+)"/g)]
    .map((entry) => entry[1])
    .filter((path) => ['popup-v0513-shell.js', 'popup-navigation.js'].includes(path));
  assert.deepEqual(controllers, ['popup-v0513-shell.js', 'popup-navigation.js']);

  const names = ['document', 'window', 'chrome', 'location'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => names.forEach((key, index) => originals[index]
    ? Object.defineProperty(globalThis, key, originals[index]) : delete globalThis[key]));

  const button = new EventTarget();
  const message = {};
  const urls = [];
  const stored = {};
  let closed = 0;
  let rejectOpen = false;
  globalThis.location = new URL(`https://fixture.invalid/${manifest.action.default_popup}`);
  globalThis.document = { getElementById(id) {
    if (id === 'message') return message;
    if (id === 'checkUpdate') return button;
    return null;
  } };
  globalThis.window = { close() { closed++; } };
  globalThis.chrome = {
    runtime: { id: 'fixture', getManifest: () => manifest, getURL: (path) => 'extension-test:///' + path },
    storage: { onChanged: { addListener() {} }, local: {
      async get() { return {}; },
      async set(value) { Object.assign(stored, value); },
    } },
    tabs: { async create({ url }) {
      urls.push(url);
      if (rejectOpen) throw new Error('synthetic tab failure');
    } },
  };

  for (const path of controllers) await import(`../${path}`);
  const click = async () => {
    assert.equal(button.dispatchEvent(new Event('click', { cancelable: true })), false);
    await setImmediate();
  };
  await click();
  const center = 'extension-test:///update.html?check=1';
  assert.deepEqual(urls, [center]);
  assert.equal(closed, 1);
  assert.equal(stored.gptlockPopupRuntimeInfo.entrypoint, manifest.action.default_popup);

  rejectOpen = true;
  await click();
  assert.deepEqual(urls, [center, center]);
  assert.equal(message.textContent, '无法打开版本更新中心，请重试。');
  assert.equal(closed, 1);

  rejectOpen = false;
  await click();
  assert.deepEqual(urls, [center, center, center]);
  assert.equal(closed, 2);
});
