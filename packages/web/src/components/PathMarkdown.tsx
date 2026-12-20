// Markdown の表示。インラインコードのうち、ファイルのパスに見えるもの（`slides/index.html` など）は、
// タップするとファイルビュワーで開く（docs/architecture.md の 5.1）。会話の返答とビュワーの Markdown で共通に使う。
// リンク（[名前](G:\a\b.html) など）も、リンク先が手元のファイルならビュワーで開く。
// ふつうの <a href> にすると、ドライブ文字のパスは安全でない URL として href が空になり、押すとページが読み直されてしまう。
// aidb の Todo の番号（T-1S7Q など。結び付いた DB の接頭辞のもの）は、押すとそのセッションの Todo の詳細のペインで開く（docs/architecture.md の 5.2）。
// コードブロックには右上にコピーボタンを付ける。
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { IconCheck, IconCopy } from './Icons.tsx';
import { linkToFilePath, looksLikePath, stripLineNo } from '../lib/viewer.ts';
import { FileLink } from './FileLink.tsx';
import { isRefId, openRef, refIdRanges, useRefPrefixes } from '../lib/aidbRefs.ts';

/** Todo の番号のリンクの URL（Markdown の木の中だけで使う。画面には出さない） */
const REF_SCHEME = 'agentpwa-ref:';

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

/** 本文の中の Todo の番号を、リンクの節に替える remark のプラグイン（リンクの中・コードの中は替えない） */
export function remarkRefs(prefixes: ReadonlySet<string>) {
  return () => (tree: MdNode) => {
    if (prefixes.size === 0) return;
    const walk = (node: MdNode) => {
      if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
      const out: MdNode[] = [];
      for (const ch of node.children) {
        if (ch.type !== 'text' || !ch.value) {
          walk(ch);
          out.push(ch);
          continue;
        }
        const text = ch.value;
        const ranges = refIdRanges(text, prefixes);
        if (ranges.length === 0) {
          out.push(ch);
          continue;
        }
        let at = 0;
        for (const r of ranges) {
          if (r.start > at) out.push({ type: 'text', value: text.slice(at, r.start) });
          out.push({ type: 'link', url: REF_SCHEME + r.id, children: [{ type: 'text', value: text.slice(r.start, r.end) }] });
          at = r.end;
        }
        if (at < text.length) out.push({ type: 'text', value: text.slice(at) });
      }
      node.children = out;
    };
    walk(tree);
  };
}

/** 手元のファイルへのリンクと Todo の番号は、そのまま残す（既定の変換はドライブ文字のパスを空にしてしまう） */
const urlTransform = (url: string) => (url.startsWith(REF_SCHEME) || linkToFilePath(url) !== null ? url : defaultUrlTransform(url));

export const PathMarkdown = memo(function PathMarkdown({ text, sessionId, answerKey, className = 'msg-assistant', ref }: {
  text: string;
  sessionId: string;
  className?: string;
  answerKey?: string;
  ref?: React.Ref<HTMLDivElement>;
}) {
  const prefixes = useRefPrefixes();
  const prefixKey = [...prefixes].sort().join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const plugins = useMemo(() => [remarkGfm, remarkRefs(prefixes)], [prefixKey]);
  const components = useMemo(
    () => ({
      a({ href, children, ...rest }: React.ComponentProps<'a'> & { node?: unknown }) {
        const { node: _n, ...props } = rest;
        if (href?.startsWith(REF_SCHEME)) {
          const id = href.slice(REF_SCHEME.length);
          return (
            <button type="button" className="inline-ref" data-hover={`${id} を Todo のペインで開く`} onClick={() => openRef(sessionId, id)}>
              {children}
            </button>
          );
        }
        const file = linkToFilePath(href);
        if (file !== null) {
          return (
            <FileLink sessionId={sessionId} path={file} title={`ビュワーで開く: ${file}（右クリック・長押しでほかの開き方）`}>
              {children}
            </FileLink>
          );
        }
        // ページ内の見出し（#...）はそのまま。外のページは別のタブで開く（アプリの画面を置き換えない）
        if (!href || href.startsWith('#')) return <a href={href} {...props}>{children}</a>;
        return <a href={href} target="_blank" rel="noopener noreferrer" {...props}>{children}</a>;
      },
      pre({ children, ...rest }: React.ComponentProps<'pre'> & { node?: unknown }) {
        const { node: _n, ...props } = rest;
        return <CodeBlock {...props}>{children}</CodeBlock>;
      },
      code({ className: cls, children, ...rest }: React.ComponentProps<'code'> & { node?: unknown }) {
        const { node: _n, ...props } = rest;
        const raw = typeof children === 'string' ? children : Array.isArray(children) && children.every((c) => typeof c === 'string') ? children.join('') : null;
        // コードブロック（言語の指定や改行がある）はそのまま
        if (cls || raw === null || raw.includes('\n')) return <code className={cls} {...props}>{children}</code>;
        // `T-1S7Q` のように番号だけを書いたもの
        const refId = isRefId(raw, prefixes);
        if (refId) {
          return (
            <code {...props}>
              <button type="button" className="path-link" data-hover={`${refId} を Todo のペインで開く`} onClick={() => openRef(sessionId, refId)}>
                {raw}
              </button>
            </code>
          );
        }
        if (!looksLikePath(raw)) return <code className={cls} {...props}>{children}</code>;
        return (
          <code {...props}>
            <FileLink sessionId={sessionId} path={stripLineNo(raw)}>
              {raw}
            </FileLink>
          </code>
        );
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionId, prefixKey],
  );
  return (
    <div className={className} ref={ref} data-answer={answerKey}>
      <ReactMarkdown remarkPlugins={plugins} components={components} urlTransform={urlTransform}>{text}</ReactMarkdown>
    </div>
  );
});

/** クリップボードへ書き込む。http で開いたとき（安全でない文脈）は navigator.clipboard が使えないので、古い方法で書き込む */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 下の方法を試す
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/** コードブロック（pre）。右上のボタンで中身をクリップボードにコピーする */
function CodeBlock({ children, ...props }: React.ComponentProps<'pre'>) {
  const preRef = useRef<HTMLPreElement>(null);
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const t = setTimeout(() => setState('idle'), 1500);
    return () => clearTimeout(t);
  }, [state]);
  const onCopy = async () => {
    // Markdown のコードブロックは末尾に改行が 1 つ付くので取り除く
    const text = (preRef.current?.textContent ?? '').replace(/\n$/, '');
    setState((await copyText(text)) ? 'copied' : 'failed');
  };
  const label = state === 'copied' ? 'コピーしました' : state === 'failed' ? 'コピーできませんでした' : 'コピー';
  return (
    <div className="code-block">
      <pre ref={preRef} {...props}>{children}</pre>
      <button type="button" className={`code-copy${state === 'copied' ? ' copied' : ''}`} data-hover={label} aria-label={label} onClick={onCopy}>
        {state === 'copied' ? <IconCheck size={14} /> : <IconCopy size={14} />}
      </button>
    </div>
  );
}
