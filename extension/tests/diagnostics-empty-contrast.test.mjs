import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('empty Diagnostics tables use readable normal-text contrast', async () => {
  const css = await readFile(new URL('../diagnostics.css', import.meta.url), 'utf8');
  const script = await readFile(new URL('../diagnostics.js', import.meta.url), 'utf8');
  assert.match(script, /cell\.className = 'empty'/);
  const text = css.match(/\.empty\s*\{[^}]*?\bcolor:\s*#([\da-f]{6})\b/i);
  const background = css.match(/\.summary-card\s*,\s*\.panel\s*\{[^}]*?\bbackground:\s*#([\da-f]{3,6})\b/i);
  assert.ok(text && background);
  const luminance = (hex) => {
    if (hex.length === 3) hex = [...hex].map((ch) => ch + ch).join('');
    return hex.match(/../g).map((v) => parseInt(v, 16) / 255)
      .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  };
  const [low, high] = [luminance(text[1]), luminance(background[1])].sort((a, b) => a - b);
  assert.ok((high + 0.05) / (low + 0.05) >= 4.5);
});
