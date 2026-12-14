import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const key = 'gptlockUiUpdateStatus';
const read = (path) => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('settings shell cannot replace a concurrent updater status and still displays live core on legacy settings', async () => {
  const source = await read('settings-shell.js');
  const manifest = JSON.parse(await read('manifest.json'));
  const [current, legacy] = await Promise.all([
    read(manifest.options_ui.page), read('settings-v0519.html'),
  ]);
  for (const [html, hasCore] of [[current, false], [legacy, true]]) {
    assert.match(html, /<script src="settings-shell\.js"/);
    assert.equal(/id="updateCoreVersion"/.test(html), hasCore);
    const node = hasCore ? { textContent: '' } : null;
    const stale = { phase: 'ready', nativeVersion: '1.0', percent: 0 };
    const fresh = { phase: 'installing', nativeVersion: '1.0', percent: 25 };
    const writes = [];
    let status = fresh;
    let nativeVersion = '2.0';
    let storageListener;
    runInNewContext(source, {
      chrome: {
        runtime: {
          getManifest: () => manifest,
          sendMessage: (_request, cb) => cb({
            ok: true, data: { nativeStatus: { connected: true, version: nativeVersion } },
          }),
        },
        storage: {
          local: {
            // Simulate a read snapshot overtaken by a write before the read resumes.
            get: async () => ({ [key]: stale }),
            set: async (record) => {
              if (key in record) {
                writes.push(record[key]);
                status = record[key];
              }
            },
          },
          onChanged: { addListener: (listener) => { storageListener = listener; } },
        },
      },
      document: { getElementById: (id) => id === 'updateCoreVersion' ? node : null },
      location: { pathname: '/settings.html', href: 'chrome-extension://test/settings.html' },
      window: { addEventListener() {}, setTimeout: (fn) => fn() },
    });
    await new Promise(setImmediate);
    assert.equal(status, fresh);
    assert.deepEqual(writes, []);
    if (node) {
      assert.equal(node.textContent, '2.0');
      nativeVersion = '2.1';
      storageListener({ [key]: { newValue: fresh } }, 'local');
      await new Promise(setImmediate);
      assert.equal(node.textContent, '2.1');
      assert.equal(status, fresh);
      assert.deepEqual(writes, []);
    }
  }
});
