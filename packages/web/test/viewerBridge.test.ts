// ビュワーの HTML からの文字の差し込み（lib/viewerBridge.ts の parseInsert）と、ビュワーで開く URL（lib/viewer.ts）。
import { describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@agentpwa/shared';
import type { HubInfo } from '@agentpwa/hub/api';
import {
  MAX_INSERT,
  _forgetTabsForTest,
  _rememberTabForTest,
  handleTabMessage,
  handleViewerMessage,
  parseInsert,
  parsePopoutUrl,
  tabOrigins,
} from '../src/lib/viewerBridge.ts';
import { getState } from '../src/lib/store.ts';
import { getDraftText, setDraftText } from '../src/lib/drafts.ts';
import { isViewUrl, viewUrlLabel } from '../src/lib/viewer.ts';

describe('parseInsert', () => {
  it('前後の空白を外し、改行とタブは空白にする', () => {
    expect(parseInsert({ text: '  &XX000-0100-5001:f12 ' })).toEqual({ text: '&XX000-0100-5001:f12' });
    expect(parseInsert({ text: '&A\r\n&B\t&C' })).toEqual({ text: '&A &B &C' });
  });

  it('文字列でない・空・長すぎる・制御文字は断る', () => {
    expect(parseInsert({ text: 1 })).toHaveProperty('error');
    expect(parseInsert({})).toHaveProperty('error');
    expect(parseInsert({ text: '   ' })).toHaveProperty('error');
    expect(parseInsert({ text: 'a'.repeat(MAX_INSERT + 1) })).toHaveProperty('error');
    expect(parseInsert({ text: 'a\u0000b' })).toHaveProperty('error');
  });
});

describe('ビュワーの URL', () => {
  it('http(s) の URL だけを URL とみなす', () => {
    expect(isViewUrl('https://host.ts.net:8443/propose.html#study=1')).toBe(true);
    expect(isViewUrl('HTTP://100.64.0.1:8780/')).toBe(true);
    expect(isViewUrl('slides/index.html')).toBe(false);
    expect(isViewUrl('C:\a\b.html')).toBe(false);
  });

  it('見出しはホストとパスの最後の名前', () => {
    expect(viewUrlLabel('http://100.64.0.1:8780/propose.html#study=s1')).toBe('100.64.0.1:8780 propose.html');
    expect(viewUrlLabel('https://example.com')).toBe('example.com /');
  });
});

describe('agentpwa:popout', () => {
  const source = { postMessage() {} } as unknown as MessageEventSource;

  it('開いたセッションのビュワーからなら、ペインを閉じる処理を（タブが開いたあとに）呼ぶ', () => {
    vi.useFakeTimers();
    try {
      getState().sessions['s-popout'] = { id: 's-popout', title: 't', agent: 'claude' } as SessionSummary;
      const onPopOut = vi.fn();
      handleViewerMessage('s-popout', 'https://example.com/a.html', { type: 'agentpwa:popout', v: 1 }, source, { url: true, onPopOut });
      expect(onPopOut).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(onPopOut).toHaveBeenCalledTimes(1);
    } finally {
      delete getState().sessions['s-popout'];
      vi.useRealTimers();
    }
  });

  it('知らないセッション・閉じる処理がないときは何もしない', () => {
    vi.useFakeTimers();
    try {
      const onPopOut = vi.fn();
      handleViewerMessage('nope', 'a.html', { type: 'agentpwa:popout' }, source, { onPopOut });
      expect(() => handleViewerMessage('nope', 'a.html', { type: 'agentpwa:popout' }, source)).not.toThrow();
      vi.runAllTimers();
      expect(onPopOut).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('agentpwa:popout の url（画面が別タブを開く）', () => {
  it('http(s) で、送り元と同じオリジンの URL だけを受け付ける', () => {
    expect(parsePopoutUrl('http://100.64.0.1:8780/viewer.html#study=1', 'http://100.64.0.1:8780')).toEqual({ url: 'http://100.64.0.1:8780/viewer.html#study=1' });
    expect(parsePopoutUrl('https://other.example/a', 'http://100.64.0.1:8780')).toHaveProperty('error');
    expect(parsePopoutUrl('javascript:alert(1)', 'null')).toHaveProperty('error');
    expect(parsePopoutUrl('/viewer.html', 'http://100.64.0.1:8780')).toHaveProperty('error');
    expect(parsePopoutUrl('http://100.64.0.1:8780/', undefined)).toHaveProperty('error');
    expect(parsePopoutUrl(1, 'http://100.64.0.1:8780')).toHaveProperty('error');
  });

  it('この画面と同じオリジンのタブは、/files/ のサンドボックス（null）も受け付ける', () => {
    expect(tabOrigins('http://100.64.0.1:8780/a.html', 'https://pc.ts.net/')).toEqual(['http://100.64.0.1:8780']);
    expect(tabOrigins('/files/s1/a.html', 'https://pc.ts.net/')).toEqual(['https://pc.ts.net', 'null']);
  });

  it('url を開けたら popped（ok: true）を返してペインを閉じ、開けなければ ok: false でペインを閉じない', () => {
    vi.useFakeTimers();
    const sent: Record<string, unknown>[] = [];
    const src = { postMessage: (m: Record<string, unknown>) => sent.push(m) } as unknown as MessageEventSource;
    const tab = { closed: false } as Window;
    let opened: Window | null = tab;
    const open = vi.fn(() => opened);
    vi.stubGlobal('window', { open, addEventListener: vi.fn() });
    vi.stubGlobal('location', { href: 'https://pc.ts.net/' });
    try {
      getState().sessions['s-tab'] = { id: 's-tab', title: 't', agent: 'claude' } as SessionSummary;
      const onPopOut = vi.fn();
      const msg = { type: 'agentpwa:popout', v: 1, url: 'http://100.64.0.1:8780/v.html', req: 'r1' };
      handleViewerMessage('s-tab', 'http://100.64.0.1:8780/v.html', msg, src, { url: true, origin: 'http://100.64.0.1:8780', onPopOut });
      expect(open).toHaveBeenCalledWith('http://100.64.0.1:8780/v.html', '_blank');
      expect(sent.at(-1)).toMatchObject({ type: 'agentpwa:popped', req: 'r1', ok: true });
      vi.runAllTimers();
      expect(onPopOut).toHaveBeenCalledTimes(1);

      opened = null;
      handleViewerMessage('s-tab', 'http://100.64.0.1:8780/v.html', { ...msg, req: 'r2' }, src, { url: true, origin: 'http://100.64.0.1:8780', onPopOut });
      expect(sent.at(-1)).toMatchObject({ type: 'agentpwa:popped', req: 'r2', ok: false });
      expect(typeof sent.at(-1)?.reason).toBe('string');
      // 別のオリジンの url は開かない
      handleViewerMessage('s-tab', 'x', { ...msg, url: 'https://evil.example/', req: 'r3' }, src, { url: true, origin: 'http://100.64.0.1:8780', onPopOut });
      expect(sent.at(-1)).toMatchObject({ type: 'agentpwa:popped', req: 'r3', ok: false });
      expect(open).toHaveBeenCalledTimes(2);
      vi.runAllTimers();
      expect(onPopOut).toHaveBeenCalledTimes(1);
    } finally {
      delete getState().sessions['s-tab'];
      _forgetTabsForTest();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('覚えている別タブからのメッセージ', () => {
  it('開いたセッションのペインと同じに扱う（ready に popout、insert は入力欄へ）。オリジンが違う・知らない窓は扱わない', () => {
    const sent: Record<string, unknown>[] = [];
    const win = { closed: false, postMessage: (m: Record<string, unknown>) => sent.push(m) } as unknown as Window;
    const prevInfo = getState().info;
    // 入れたときの知らせ（showInfo）が document.title を書き換える
    vi.stubGlobal('document', { title: '' });
    vi.stubGlobal('navigator', {});
    try {
      getState().sessions['s-tab2'] = { id: 's-tab2', title: 'セッション', agent: 'claude' } as SessionSummary;
      getState().info = { agents: { claude: { attachments: true } } } as unknown as HubInfo;
      _rememberTabForTest(win, 's-tab2', 'http://100.64.0.1:8780/v.html', ['http://100.64.0.1:8780']);

      expect(handleTabMessage({ source: win, origin: 'http://100.64.0.1:8780', data: { type: 'agentpwa:hello', v: 1 } })).toBe(true);
      expect(sent).toEqual([{ type: 'agentpwa:ready', v: 1, session: 'セッション', insert: true, popout: true }]);

      setDraftText('s-tab2', '');
      handleTabMessage({ source: win, origin: 'http://100.64.0.1:8780', data: { type: 'agentpwa:insert', v: 1, text: '&A:f1', req: 'q' } });
      expect(getDraftText('s-tab2')).toContain('&A:f1');
      expect(sent.at(-1)).toMatchObject({ type: 'agentpwa:inserted', req: 'q' });

      expect(handleTabMessage({ source: win, origin: 'https://evil.example', data: { type: 'agentpwa:hello' } })).toBe(false);
      const other = { closed: false } as unknown as Window;
      expect(handleTabMessage({ source: other, origin: 'http://100.64.0.1:8780', data: { type: 'agentpwa:hello' } })).toBe(false);

      // 閉じたタブは忘れる
      (win as { closed: boolean }).closed = true;
      expect(handleTabMessage({ source: win, origin: 'http://100.64.0.1:8780', data: { type: 'agentpwa:hello' } })).toBe(false);
    } finally {
      delete getState().sessions['s-tab2'];
      setDraftText('s-tab2', '');
      getState().info = prevInfo;
      _forgetTabsForTest();
      vi.unstubAllGlobals();
    }
  });
});
