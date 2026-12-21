import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { fitTextarea, Textarea } from '../src/components/Textarea.tsx';

it('固定行数でも自動伸縮でも一覧と同じスクロールバーを使う', () => {
  const fixed = renderToStaticMarkup(<Textarea rows={4} />);
  const growing = renderToStaticMarkup(<Textarea autoGrow />);
  expect(fixed).toContain('data-auto-scroll');
  expect(growing).toContain('data-auto-scroll');
  expect(fixed).not.toContain('data-grow');
  expect(growing).toContain('data-grow');
});

it('高さを測るときだけ出る縦バーで余分な折り返しを数えず、削除後に縮む', () => {
  const style = { height: '160px', overflowY: '' };
  let lines = 4;
  const field = {
    style, offsetHeight: 36, clientHeight: 35, scrollTop: 0,
    get scrollHeight() {
      if (style.height !== 'auto') return 159;
      const wraps = style.overflowY === 'hidden' ? 0 : 1;
      return 14 + (lines + wraps) * 21;
    },
  } as HTMLTextAreaElement;
  fitTextarea(field);
  expect(style).toEqual({ height: '99px', overflowY: '' });
  lines--;
  fitTextarea(field);
  expect(style).toEqual({ height: '78px', overflowY: '' });
});
