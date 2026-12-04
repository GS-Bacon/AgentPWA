// Web のビルドの印（web-build.ts）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildOfIndexHtml, createWebBuildReader } from '../src/web-build.ts';

describe('Web のビルドの印', () => {
  it('index.html の最初の /assets/ の script のファイル名を取り出す', () => {
    expect(buildOfIndexHtml('<script src="/registerSW.js"></script><script type="module" crossorigin src="/assets/index-C4SLgfic.js"></script>')).toBe('index-C4SLgfic.js');
    expect(buildOfIndexHtml("<script src='./assets/main-x.js' type=module></script>")).toBe('main-x.js');
    expect(buildOfIndexHtml('<link rel="stylesheet" href="/assets/index-a.css">')).toBeUndefined();
  });

  it('index.html が書き換わったら読み直し、無ければ undefined', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentpwa-webbuild-'));
    try {
      const read = createWebBuildReader(dir);
      expect(read()).toBeUndefined();
      const file = path.join(dir, 'index.html');
      fs.writeFileSync(file, '<script src="/assets/index-A.js"></script>');
      expect(read()).toBe('index-A.js');
      fs.writeFileSync(file, '<script src="/assets/index-B.js"></script>');
      const t = new Date(Date.now() + 5000);
      fs.utimesSync(file, t, t);
      expect(read()).toBe('index-B.js');
      expect(createWebBuildReader(undefined)()).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
