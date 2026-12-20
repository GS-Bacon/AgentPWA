import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([['en-US','Allow'],['en','Allow'],['ja-JP','許可'],['fr','許可']])('言語選択 %s', async (language, label) => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('navigator', {language});
  const { t } = await import('../src/lib/lang.ts');
  expect(t('許可','Allow')).toBe(label);
});
