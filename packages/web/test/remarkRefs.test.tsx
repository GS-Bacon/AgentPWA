// 返答の Markdown の中の Todo の番号を、リンクの節に替えるプラグイン
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { remarkRefs } from '../src/components/PathMarkdown.tsx';

const P = new Set(['T']);
const html = (md: string) =>
  renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkRefs(P)], urlTransform: (u: string) => u }, md));

describe('remarkRefs', () => {
  it('本文と強調の中の番号をリンクにする', () => {
    expect(html('T-1S7Q を直しました')).toBe('<p><a href="agentpwa-ref:T-1S7Q">T-1S7Q</a> を直しました</p>');
    expect(html('**T-XSJ1**')).toBe('<p><strong><a href="agentpwa-ref:T-XSJ1">T-XSJ1</a></strong></p>');
  });

  it('リンクの中・コードブロック・パスの一部は替えない', () => {
    expect(html('[T-1S7Q](https://example.com)')).toBe('<p><a href="https://example.com">T-1S7Q</a></p>');
    expect(html('```\nT-1S7Q\n```')).toBe('<pre><code>T-1S7Q\n</code></pre>');
    expect(html('jobs/T-1S7Q/render.png')).toBe('<p>jobs/T-1S7Q/render.png</p>');
  });
});
