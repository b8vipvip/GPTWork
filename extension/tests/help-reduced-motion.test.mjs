import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('bundled Help keeps instant section navigation for reduced-motion users', async () => {
  const markup = await readFile(new URL('../help.html', import.meta.url), 'utf8');
  const help = await readFile(new URL('../help.css', import.meta.url), 'utf8');
  assert.match(markup, /<link rel="stylesheet" href="help\.css">/);
  assert.match(markup, /href="#troubleshoot"/);
  assert.match(help, /html\s*\{\s*scroll-behavior:\s*smooth\s*;/);
  assert.match(help, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*html\s*\{\s*scroll-behavior:\s*auto\s*;/);
});
