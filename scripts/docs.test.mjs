import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const read = file => readFileSync(path.join(root, file), 'utf8');
const guides = globSync(['README*.md', 'CONTRIBUTING*.md', 'docs/*.md', 'packages/*/README*.md'], { cwd: root })
  .map(file => file.split(path.sep).join('/'));

test('日英の各文書の冒頭から他言語版へ移動でき、同じ言語の一覧から各文書を開ける', () => {
  for (const file of guides) {
    const ja = file.endsWith('.ja.md');
    const suffix = ja ? '.ja.md' : '.md';
    const index = 'docs/README' + suffix;
    const other = file.slice(0, -suffix.length) + (ja ? '.md' : '.ja.md');
    const body = read(file);
    const intro = body.split(/\r?\n/).slice(0, 4).join('\n');
    assert.ok(guides.includes(other), other);
    assert.ok(intro.includes('](' + path.posix.basename(other) + ')'), file);
    assert.match(intro, ja ? /English/ : /日本語/, file);
    if (file !== index) {
      assert.ok(read(index).includes('](' + path.posix.relative('docs', file) + ')'), file);
      assert.ok(body.includes('](' + path.posix.relative(path.posix.dirname(file), index) + ')'), file);
    }
  }
});

test('日英の README は同じ Windows 配布先とソースを案内し、AIDB の取得先を共有する', () => {
  const links = file => Array.from(new Set(read(file).match(/https:\/\/github\.com\/GS-Bacon\/AgentPWA\/[^)\s]+/g))).sort();
  const en = links('README.md');
  assert.deepEqual(links('README.ja.md'), en);
  assert.ok(en.some(url => url.endsWith('-Setup.exe')));
  assert.ok(en.some(url => url.endsWith('-windows-x64.zip')));
  assert.ok(en.some(url => url.endsWith('/archive/refs/heads/main.zip')));
  assert.ok(read('README.ja.md').includes('](README.md#aidb)'));
  // Windows 配布ワークフローが英語版から取得先を読み取る。
  assert.match(read('README.md'), /\[aidb\]\(https:\/\/github\.com\/GS-Bacon\/[A-Za-z0-9_-]+\)/);
});
