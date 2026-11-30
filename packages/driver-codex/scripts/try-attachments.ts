// 手動の実 CLI テスト。画像の色と一般ファイルの内容を読み取り、ChatGPT の利用枠を消費する。
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import type { DriverSession } from '@agentpwa/shared';
import { createCodexDriver } from '../src/index.ts';

// 外部の画像ライブラリなしで、32×32 の赤い PNG を作る。
function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const size = Buffer.alloc(4); size.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([size, body, checksum]);
}
const header = Buffer.alloc(13);
header.writeUInt32BE(32, 0); header.writeUInt32BE(32, 4); header[8] = 8; header[9] = 2;
const pixels = Buffer.alloc(32 * (1 + 32 * 3));
for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) pixels[y * 97 + 1 + x * 3] = 255;
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);

const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.local/scenarios', `attachments-${randomUUID()}`);
await mkdir(cwd, { recursive: true });
const driver = createCodexDriver({ codexPath: process.argv[2] });
const auth = await driver.checkAuth();
if (!auth.ok) throw new Error(auth.detail);
process.stdout.write(`認証確認: ${auth.auth} / ${auth.version}\n`);
const marker = `attachment-${randomUUID()}`;
let session: DriverSession | undefined;
let response = '';
let running = false;
let finish!: () => void;
const finished = new Promise<void>((resolve) => { finish = resolve; });
const timer = setTimeout(finish, 90_000);
try {
  session = await driver.start({ sessionId: randomUUID(), cwd, permissionMode: 'auto_edit', model: 'gpt-6.2-sol', effort: 'low' }, (event) => {
    if (event.type === 'message' && event.role === 'assistant') response += event.text;
    if (event.type === 'error') { process.stderr.write(`${event.message}\n`); if (event.fatal) finish(); }
    if (event.type === 'status' && event.status === 'running') running = true;
    if (event.type === 'status' && event.status === 'idle' && running) finish();
    // テストでも追加権限を自動許可しない。通常の読み取りだけで検証する。
    if (event.type === 'approval_request' && session) {
      process.stderr.write(`追加権限を拒否: ${event.kind}\n`);
      void session.send({ type: 'approve', requestId: event.requestId, decision: 'deny' }).catch(finish);
    }
  });
  await session.send({ type: 'send', text: '添付画像の一面に塗られた色を英語の小文字で COLOR=<色> と答えてください。添付の確認.txt を読み取り、その TOKEN 行もそのまま答えてください。追加の調査・変更は不要です。', attachments: [
    { name: '色の確認.png', mimeType: 'image/png', data: png.toString('base64') },
    { name: '確認.txt', mimeType: 'text/plain', data: Buffer.from(`TOKEN=${marker}\n`).toString('base64') },
  ] });
  await finished;
  if (!/COLOR\s*=\s*red/i.test(response) || !response.includes(`TOKEN=${marker}`)) {
    process.stderr.write(`検証時の返答: ${response}\n`);
    throw new Error('画像の色または添付ファイルの内容を確認できませんでした');
  }
  process.stdout.write('成功: 添付画像の色と、添付ファイルにだけ書いた値を実 CLI で確認しました\n');
} finally {
  clearTimeout(timer);
  await session?.stop();
}
