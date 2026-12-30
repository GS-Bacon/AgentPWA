// 画像本体を待ち行列に保持せず、変換中のメモリを1枚分に制限する。
let tail = Promise.resolve();
let waiting = 0;
export async function thumbnail(read: () => { mime: string; data: Uint8Array } | undefined) {
  if (waiting >= 16) return;
  waiting++;
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try {
    const image = read();
    if (!image || image.data.byteLength > 8 * 1024 * 1024) return;
    const bytes = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);
    // MIME の自己申告だけで SVG 等をデコーダーに渡さない。
    const magic = bytes.toString('hex', 0, 4);
    if (magic !== '89504e47' && !magic.startsWith('ffd8ff') && magic !== '47494638'
        && !(magic === '52494646' && bytes.toString('ascii', 8, 12) === 'WEBP')) return;
    const sharp = (await import('sharp')).default;
    sharp.cache(false);
    return await sharp(bytes, { limitInputPixels: 16_000_000, pages: 1 })
      .autoOrient().resize(320, 192, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 72, effort: 2 }).timeout({ seconds: 4 }).toBuffer();
  } catch {
    // 変換できなくても拡大ボタンから元画像を開ける。
    return;
  } finally {
    waiting--;
    release();
  }
}
