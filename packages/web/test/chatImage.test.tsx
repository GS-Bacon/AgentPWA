import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { peekPosition } from '../src/components/ChatImage.tsx';
import { AttachmentList } from '../src/components/UserMessage.tsx';

describe('ユーザーの添付画像', () => {
  it('履歴では保存済みの画像だけにサムネイルを出す', () => {
    const file = { name: 'a.png', mimeType: 'image/png', size: 100 };
    const html = renderToStaticMarkup(<AttachmentList sessionId="s" items={[{ ...file, imageId: 'one' }, file, { name: 'b.txt', mimeType: 'text/plain', size: 5 }]} />);
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain('data-src="/api/sessions/s/images/one"');
    expect(html).not.toContain(' src="/api/sessions/');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('b.txt');
    expect(html.match(/>a.png</g)).toHaveLength(2);
  });

  it('一時表示をカーソルの近くに置き、画面の端で上下と左右を調整する', () => {
    expect(peekPosition(400, 150, 800, 600)).toMatchObject({ left: 300, top: 164 });
    expect(peekPosition(1, 580, 800, 600)).toMatchObject({ left: 8, bottom: 34 });
    expect(peekPosition(799, 580, 800, 600)).toMatchObject({ left: 592, bottom: 34 });
  });
});
