import { limit, type Format, type Reply } from './format.ts';
import { parse } from './parse.ts';

// ペインを閉じたときは解析・通信と WASM のメモリをまとめて解放する
self.onmessage = async ({ data }: MessageEvent<{ url: string; format: Format }>) => {
  try {
    const res = await fetch(data.url, { cache: 'no-store', mode: 'same-origin' });
    if (!res.ok || !res.body) throw new Error('ファイルを取得できません。');
    const length = Number(res.headers.get('content-length'));
    limit(length, data.format);
    // 長さが確定していれば、チャンクを全て持ってから再度全体を確保せずに済む。
    const fixed = length > 0 && !res.headers.has('content-encoding') ? new Uint8Array(length) : undefined;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      limit(total += value.byteLength, data.format);
      if (fixed) fixed.set(value, total - value.byteLength);
      else chunks.push(value);
    }
    if (fixed && fixed.length !== total) throw new Error('ファイルを最後まで取得できませんでした。');
    const bytes = fixed ?? new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    chunks.length = 0;
    const result = await parse(data.format, bytes);
    const buffers = new Set<ArrayBufferLike>();
    if (result.kind === 'model') for (const p of result.parts) {
      buffers.add(p.positions.buffer);
      if (p.indices) buffers.add(p.indices.buffer);
      if (p.normals) buffers.add(p.normals.buffer);
    }
    self.postMessage(result, { transfer: [...buffers] as ArrayBuffer[] });
  } catch (e) {
    const message = e instanceof Error && /[ぁ-んァ-ヶ一-龠]/.test(e.message) ? e.message : 'ファイルの形式や内容を確認してください。';
    self.postMessage({ kind: 'error', message } satisfies Reply);
  }
};
