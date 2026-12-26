// 送信中の本文と次の下書き、取り消しと受付が重なった場合の扱い。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelDelivery, checkDelivery, deliver } from '../src/lib/outbox.ts';
import { flush, getDraftText, setDraftText } from '../src/lib/drafts.ts';
import { getState, showInfo } from '../src/lib/store.ts';

vi.mock('../src/lib/store.ts', () => ({
  getState: vi.fn(() => ({connected:false})), showInfo: vi.fn(), showToast: vi.fn(), protectDraft: vi.fn(),
  onConnected: vi.fn(), onSessionsClosed: vi.fn(), subscribeState: vi.fn(),
}));

const fetchMock = vi.fn<typeof fetch>();
const reply = (state: string) => Response.json({ok:state === 'accepted', state});

describe('送信待ち', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', {onLine:true});
    vi.mocked(getState).mockReturnValue({connected:true, sessions:{s:{}}} as ReturnType<typeof getState>);
    setDraftText('s','指示');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('取り消すときは次の下書きの前に戻し、タイマーからも送らない', async () => {
    await deliver('s','指示',[]);
    expect(getDraftText('s')).toBe('');
    setDraftText('s','次');
    await vi.advanceTimersByTimeAsync(1900);
    await cancelDelivery('s');
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getDraftText('s')).toBe('指示\n\n次');
  });

  it('同じ書き出しの下書きも受付時に削らない', async () => {
    fetchMock.mockResolvedValueOnce(reply('accepted'));
    await deliver('s','指示',[]);
    setDraftText('s','指示の追記');
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).text).toBe('指示');
    expect(getDraftText('s')).toBe('指示の追記');
  });

  it('添付の変換中も元の文を端末に残し、取り消した後は変換が終わっても送らない', async () => {
    const writes = new Map<string,string>();
    vi.stubGlobal('localStorage', {setItem:(key:string, value:string) => writes.set(key,value)});
    let finish!: () => void;
    vi.stubGlobal('FileReader', class {
      result = 'data:text/plain;base64,YQ==';
      onload!: () => void;
      readAsDataURL() { finish = () => this.onload(); }
    });
    const sending = deliver('s','指示',[{id:'f',file:new File(['a'],'a.txt')}]);
    setDraftText('s','別の指示');
    flush();
    expect(JSON.parse([...writes.values()][0]).s.text).toBe('指示\n\n別の指示');
    await cancelDelivery('s');
    finish();
    await sending;
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getDraftText('s')).toBe('指示\n\n別の指示');
    expect(JSON.parse([...writes.values()][0]).s.text).toBe('指示\n\n別の指示');
  });

  it('オフラインでも取り消せる', async () => {
    vi.stubGlobal('navigator', {onLine:false});
    await deliver('s','指示',[]);
    await cancelDelivery('s');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getDraftText('s')).toBe('指示');
  });

  it('送信後の取り消しは同じ ID で確認し、遅い応答が次の送信に影響しない', async () => {
    let finish!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(reply('canceled'));
    await deliver('s','指示',[]);
    checkDelivery('s');
    await vi.advanceTimersByTimeAsync(0);
    await cancelDelivery('s');
    const {sendId} = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(fetchMock.mock.calls[1][0]).toBe('/api/sessions/s/receipt/' + sendId + '/cancel');
    expect(getDraftText('s')).toBe('指示');
    await deliver('s','指示',[]);
    finish(reply('canceled'));
    await vi.advanceTimersByTimeAsync(10);
    expect(getDraftText('s')).toBe('');
    await cancelDelivery('s');
    expect(getDraftText('s')).toBe('指示');
  });

  it('受け渡し開始後は取り消し完了とせず、受付を確認して再送を防ぐ', async () => {
    fetchMock.mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(reply('pending')).mockResolvedValueOnce(reply('accepted'));
    await deliver('s','指示',[]);
    await vi.advanceTimersByTimeAsync(2000);
    await cancelDelivery('s');
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/action'))).toHaveLength(1);
    expect(showInfo).toHaveBeenCalledWith(expect.stringContaining('受付済み'));
    expect(getDraftText('s')).toBe('');
  });

  it('取り消しが通信エラーになっても再送せず、再確認で取り消し結果を反映する', async () => {
    fetchMock.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error()).mockResolvedValueOnce(reply('canceled'));
    await deliver('s','指示',[]);
    await vi.advanceTimersByTimeAsync(2000);
    await cancelDelivery('s');
    expect(getDraftText('s')).toBe('');
    checkDelivery('s');
    await vi.advanceTimersByTimeAsync(10000);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/action'))).toHaveLength(1);
    expect(getDraftText('s')).toBe('指示');
  });

  it('受付拒否で下書きを戻す', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({error:'拒否'},{status:409}));
    await deliver('s','指示',[]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(getDraftText('s')).toBe('指示');
  });
});
