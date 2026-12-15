import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('module navigation subtitles are readable in default, hovered, and current states', async () => {
  const css = await readFile(new URL('../module-nav.css', import.meta.url), 'utf8');
  const color = (rule, property) => {
    const start = css.indexOf(rule + ' {');
    assert.notEqual(start, -1, rule);
    const block = css.slice(start, css.indexOf('}', start));
    const match = block.match(new RegExp(`(?:^|\\s)${property}:\\s*(#[0-9a-f]{6})\\s*;`, 'im'));
    assert.ok(match, `${rule} ${property}`);
    return match[1].slice(1);
  };
  const luminance = (rgb) => rgb.match(/../g).map((v) => parseInt(v, 16) / 255)
    .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (fg, bg) => {
    const [low, high] = [luminance(fg), luminance(bg)].sort((a, b) => a - b);
    return (high + 0.05) / (low + 0.05);
  };
  const subtitle = color('.gptwork-module-nav a small', 'color');
  // The panel is 96% white, so #f5f5f5 bounds the darkest possible base.
  assert.ok(contrast(subtitle, 'f5f5f5') >= 4.5, 'default');
  assert.ok(contrast(subtitle, color('.gptwork-module-nav a:hover', 'background')) >= 4.5, 'hover');
  const active = '.gptwork-module-nav a[aria-current="page"]';
  assert.ok(contrast(color(active + ' small', 'color'), color(active, 'background')) >= 4.5, 'current');
});
