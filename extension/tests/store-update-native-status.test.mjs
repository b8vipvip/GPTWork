import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('store update panel distinguishes an unreadable Native Core status from offline', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gptwork-store-status-'));
  const names = ['document', 'chrome'];
  const originals = names.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  t.after(() => {
    names.forEach((key, i) => originals[i]
      ? Object.defineProperty(globalThis, key, originals[i]) : delete globalThis[key]);
    rmSync(root, { recursive: true, force: true });
  });
  const script = new URL('../../packaging/store/build-store-package.mjs', import.meta.url);
  const built = spawnSync(process.execPath, [script.pathname, '--browser', 'chrome', '--out', root], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const page = pathToFileURL(join(root, 'store-update-page.js'));
  for (const [name, response, expected] of [
    ['unavailable', { ok: false }, '状态不可用'],
    ['offline', { ok: true, data: { nativeStatus: { connected: false } } }, '离线'],
    ['connected', { ok: true, data: { nativeStatus: { connected: true, version: '1.2.3' } } }, '1.2.3'],
  ]) {
    const nodes = new Map();
    globalThis.document = {
      querySelector() { return null; },
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, { style: {}, addEventListener() {} });
        return nodes.get(id);
      },
    };
    globalThis.chrome = { runtime: {
      getManifest: () => ({ version: '0.0.0' }),
      sendMessage(_message, callback) { callback(response); },
    } };
    await import(`${page.href}?${name}`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(nodes.get('updateCoreVersion').textContent, expected, name);
  }
});
