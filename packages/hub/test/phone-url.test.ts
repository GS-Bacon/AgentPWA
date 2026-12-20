import { expect, it } from 'vitest';
import { serveUrl } from '../src/tailscale.ts';

it('HTTPS のルートがこの Hub を指すときだけ URL を返す', () => {
  const dns = 'pc.example.ts.net';
  const status = (Proxy: string) => ({ Web: { [dns + ':443']: { Handlers: { '/': { Proxy } } } } });
  const valid = status('http://127.0.0.1:8787');
  expect(serveUrl(valid,dns,8787)).toBe('https://' + dns + '/');
  expect(serveUrl(valid,dns,9999)).toBeUndefined();
  expect(serveUrl(status('http://localhost:8787/?key=marker'),dns,8787)).toBeUndefined();
  expect(serveUrl({ ...valid, AllowFunnel: { [dns + ':443']: true } },dns,8787)).toBeUndefined();
  expect(serveUrl(valid,'bad@' + dns,8787)).toBeUndefined();
});
