// 直接開いたビュワーのタブからの中継（lib/viewerDirect.ts）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@agentpwa/shared';
import type { HubInfo } from '@agentpwa/hub/api';
import { _resetDirectForTest, bridgeUrl, bridgeUrls, handleBridgeMessage, isActiveScreen, markActiveScreen, setBridge, setFocusedSessionGetter } from '../src/lib/viewerDirect.ts';
import { getState } from '../src/lib/store.ts';
import { getDraftText, setDraftText } from '../src/lib/drafts.ts';
import { getPending } from '../src/lib/pendingFiles.ts';

const BRIDGE = 'https://pc.ts.net:8443/agentpwa-bridge.html';
const ORIGIN = 'https://pc.ts.net:8443';

describe('中継のページの URL', () => {
  it('ビュワーの URL と同じ場所の agentpwa-bridge.html', () => {
    expect(bridgeUrl('https://pc.ts.net:8443/')).toBe(BRIDGE);
    expect(bridgeUrl('https://pc.ts.net:8443/viewer/index.html#run=1')).toBe('https://pc.ts.net:8443/viewer/agentpwa-bridge.html');
    expect(bridgeUrl('ftp://x/')).toBeNull();
    expect(bridgeUrl('nope')).toBeNull();
  });

  it('重複を除き、https の画面からは http（ループバック以外）を外す', () => {
    expect(bridgeUrls(['https://pc.ts.net:8443/', 'https://pc.ts.net:8443/', undefined, 'http://100.64.0.1:8780/', 'http://localhost:8780/'], 'https:')).toEqual([BRIDGE, 'http://localhost:8780/agentpwa-bridge.html']);
    expect(bridgeUrls(['http://100.64.0.1:8780/'], 'http:')).toEqual(['http://100.64.0.1:8780/agentpwa-bridge.html']);
  });
});

describe('中継のページから届いたメッセージ', () => {
  const sent: Record<string, unknown>[] = [];
  const win = { postMessage: (m: Record<string, unknown>) => sent.push(m) } as unknown as Window;
  const store = new Map<string, string>();
  const relay = (data: Record<string, unknown>, tab = 't1', origin = ORIGIN, source: unknown = win) =>
    handleBridgeMessage({ source: source as MessageEventSource, origin, data: { type: 'agentpwa:relay', v: 1, tab, data } });
  const last = () => sent.at(-1) as { type: string; tab: string; data: Record<string, unknown> };
  let prevInfo: HubInfo | null;

  beforeEach(() => {
    sent.length = 0;
    store.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    vi.stubGlobal('document', { title: '' });
    vi.stubGlobal('navigator', {});
    prevInfo = getState().info;
    getState().info = { agents: { claude: { attachments: true } } } as unknown as HubInfo;
    getState().sessions['s-a'] = { id: 's-a', title: 'セッションA', agent: 'claude' } as SessionSummary;
    setDraftText('s-a', '');
    setBridge(BRIDGE, win, 'https://pc.ts.net:8443/');
  });
  afterEach(() => {
    delete getState().sessions['s-a'];
    getState().info = prevInfo;
    setDraftText('s-a', '');
    _resetDirectForTest();
    vi.unstubAllGlobals();
  });

  it('フォーカス中のペインのセッションの入力欄に入れ、返事は中継のページへ（tab 付き）', () => {
    setFocusedSessionGetter(() => 's-a');
    markActiveScreen();
    expect(relay({ type: 'agentpwa:hello', v: 1 })).toBe(true);
    expect(last()).toEqual({ type: 'agentpwa:relay', v: 1, tab: 't1', data: { type: 'agentpwa:ready', v: 1, session: 'セッションA', insert: true, direct: true } });
    relay({ type: 'agentpwa:insert', v: 1, text: '&j01/cup-table:c60', req: 'r' });
    expect(getDraftText('s-a')).toContain('&j01/cup-table:c60');
    expect(last().data).toMatchObject({ type: 'agentpwa:inserted', req: 'r', session: 'セッションA' });
  });

  it('フォーカス中のペインにセッションが無ければ noTarget で断る', () => {
    setFocusedSessionGetter(() => null);
    relay({ type: 'agentpwa:hello', v: 1 });
    expect(last().data).toMatchObject({ type: 'agentpwa:ready', session: null });
    relay({ type: 'agentpwa:insert', v: 1, text: '&A', req: 'r' });
    expect(last().data).toMatchObject({ type: 'agentpwa:insert-rejected', req: 'r', noTarget: true });
    relay({ type: 'agentpwa:attach', v: 1, id: 'm1' });
    expect(last().data).toMatchObject({ type: 'agentpwa:rejected', id: 'm1', noTarget: true });
    expect(getDraftText('s-a')).toBe('');
  });

  it('最後に触った画面でなければ黙る', () => {
    setFocusedSessionGetter(() => 's-a');
    store.set('agentpwa:activeScreen', 'other-screen');
    expect(isActiveScreen()).toBe(false);
    relay({ type: 'agentpwa:insert', v: 1, text: '&A' });
    expect(sent).toEqual([]);
    expect(getDraftText('s-a')).toBe('');
  });

  it('添付はフォーカス中のセッションに入り、detach はそのタブの添付を外す', () => {
    setFocusedSessionGetter(() => 's-a');
    markActiveScreen();
    const png = 'data:image/png;base64,' + btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0));
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
    relay({ type: 'agentpwa:attach', v: 1, id: 'm1', name: 'a.png', mime: 'image/png', dataUrl: png });
    expect(last().data).toMatchObject({ type: 'agentpwa:attached', id: 'm1', session: 'セッションA' });
    expect(getPending('s-a').length).toBe(1);
    // 別のタブの同じ id は別のもの
    relay({ type: 'agentpwa:detach', v: 1, id: 'm1' }, 't2');
    expect(getPending('s-a').length).toBe(1);
    relay({ type: 'agentpwa:detach', v: 1, id: 'm1' });
    expect(getPending('s-a').length).toBe(0);
  });

  it('知らない窓・違うオリジン・relay でないものは扱わない', () => {
    setFocusedSessionGetter(() => 's-a');
    markActiveScreen();
    expect(relay({ type: 'agentpwa:insert', v: 1, text: '&A' }, 't1', 'https://evil.example')).toBe(false);
    expect(relay({ type: 'agentpwa:insert', v: 1, text: '&A' }, 't1', ORIGIN, {})).toBe(false);
    handleBridgeMessage({ source: win, origin: ORIGIN, data: { type: 'agentpwa:insert', text: '&A' } });
    relay({ type: 'agentpwa:insert', v: 1, text: '&A' }, '');
    expect(getDraftText('s-a')).toBe('');
    expect(sent).toEqual([]);
  });
});
