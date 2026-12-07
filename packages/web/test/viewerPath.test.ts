// ファイルのリンクの「パスをコピー」で使う絶対パス（lib/viewer.ts の absolutePath）
import { describe, expect, it } from 'vitest';
import { absolutePath } from '../src/lib/viewer.ts';

describe('absolutePath', () => {
  it('相対パスはプロジェクトのフォルダにつなぎ、区切りをフォルダに合わせる', () => {
    expect(absolutePath('src/a.ts', 'C:\\work\\proj')).toBe('C:\\work\\proj\\src\\a.ts');
    expect(absolutePath('./docs/b.md', 'C:\\work\\proj\\')).toBe('C:\\work\\proj\\docs\\b.md');
    expect(absolutePath('src\\a.ts', '/home/me/proj')).toBe('/home/me/proj/src/a.ts');
  });

  it('絶対パスとフォルダが分からないときはそのまま', () => {
    expect(absolutePath('G:\\マイドライブ\\a.html', 'C:\\work')).toBe('G:\\マイドライブ\\a.html');
    expect(absolutePath('C:/x/y.png', 'C:\\work')).toBe('C:/x/y.png');
    expect(absolutePath('/etc/hosts', '/home/me')).toBe('/etc/hosts');
    expect(absolutePath('a.md', undefined)).toBe('a.md');
  });
});
