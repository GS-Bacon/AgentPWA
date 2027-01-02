import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { DriverEvent, DriverSession, StartOptions } from '@agentpwa/shared';
import { acpEnv } from '../src/acp-auth.ts';
import * as auth from '../src/acp-auth.ts';
import { parseAcpProfiles } from '../src/acp-config.ts';
import { createAcpDriver } from '../src/acp-driver.ts';

const opts: StartOptions = { cwd: process.cwd(), permissionMode: 'ask', sessionId: 'test' };
const profile = { name: 'Test', command: process.execPath, args: [fileURLToPath(new URL('./acp-fixture.mjs', import.meta.url))] };
let session: DriverSession | undefined;
afterEach(async () => {
  await session?.stop();
  session = undefined;
  vi.restoreAllMocks();
});

function fixture(extraArgs: string[] = []) {
  vi.spyOn(auth, 'checkAcpAuth').mockResolvedValue({ ok: true, auth: 'subscription' });
  const events: DriverEvent[] = [];
  const driver = createAcpDriver({ ...profile, args: [...profile.args, ...extraArgs] }, new Map());
  const start = async (extra: Partial<StartOptions>) => {
    session = await driver.start({ ...opts, ...extra }, e => events.push(e));
    return session;
  };
  const wait = (status: string) => vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'status', status }), { timeout: 3000 });
  return { events, start, wait };
}

describe('ACP', () => {
  it('接続先と履歴を分離し、再開時の履歴を重ねない', async () => {
    const { events, start, wait } = fixture();
    const first = await start({ initialPrompt: '1' });
    await wait('idle');
    const tools = events.filter(e => e.type === 'tool');
    expect(tools.map(t => t.state)).toEqual(['running', 'done']);
    expect(tools[1].toolId).toBe(tools[0].toolId);
    const resumeToken = events.find(e => e.type === 'resume_token')!.token;
    await first.stop();
    await expect(start({ resumeToken: 'native' })).rejects.toThrow('再開');
    const next = await start({ resumeToken });
    await next.send({ type: 'send', text: '2' });
    await wait('idle');
    expect(events.filter(e => e.type === 'message').map(m => m.text)).toEqual(['1','返信1','2','返信2']);
  });

  it('複数の許可を一回ずつ処理し、継続許可と二重回答を拒む', async () => {
    const { events, start, wait } = fixture();
    const s = await start({ initialPrompt: 'ask' });
    await vi.waitFor(() => expect(events.filter(e => e.type === 'approval_request')).toHaveLength(2));
    const [a,b] = events.filter(e => e.type === 'approval_request');
    expect(a.choices).toEqual(['allow', 'deny']);
    await expect(s.send({ type: 'approve', requestId: a.requestId, decision: 'allow_session' })).rejects.toThrow();
    await s.send({ type: 'approve', requestId: a.requestId, decision: 'deny' });
    await expect(s.send({ type: 'approve', requestId: a.requestId, decision: 'allow' })).rejects.toThrow();
    expect(events.filter(e => e.type === 'status').at(-1)?.status).toBe('waiting_approval');
    await s.send({ type: 'approve', requestId: b.requestId, decision: 'allow' });
    await wait('idle');
    expect(events.filter(e => e.type === 'message').at(-1)?.text).toBe('noonce');
  });

  it('中断・異常終了で待機を解き、不用意な再送をしない', async () => {
    const { events, start, wait } = fixture();
    const s = await start({ initialPrompt: 'wait' });
    await expect(s.send({ type: 'send', text: 'duplicate' })).rejects.toThrow();
    await s.send({ type: 'interrupt' });
    await wait('idle');
    await s.send({ type: 'send', text: 'exit' });
    await wait('stopped');
    expect(events.some(e => e.type === 'error' && e.fatal)).toBe(true);
  });

  it('再開非対応では別の会話を開始せず、許可待ちでも中断できる', async () => {
    const { events, start, wait } = fixture(['no-load']);
    const s = await start({ initialPrompt: 'ask' });
    await wait('waiting_approval');
    await s.send({ type: 'interrupt' });
    await wait('idle');
    expect(events.filter(e => e.type === 'approval_resolved')).toHaveLength(2);
    const resumeToken = events.find(e => e.type === 'resume_token')!.token;
    await s.stop();
    await expect(start({ resumeToken })).rejects.toThrow('再開できません');
  });

  it('未対応の設定や認証方式を起動前に拒む', async () => {
    const { start } = fixture();
    await expect(start({ permissionMode: 'full_auto' })).rejects.toThrow();
    vi.mocked(auth.checkAcpAuth).mockResolvedValue({ ok: true, auth: 'api_key' });
    await expect(start({})).rejects.toThrow();
    expect(Object.keys(acpEnv()).some(key => /TOKEN|API_KEY|AGENTPWA/.test(key))).toBe(false);
    expect(() => parseAcpProfiles(['Gemini','Gemini'])).toThrow();
    expect(() => parseAcpProfiles([{ ...profile, name: '../x' }])).toThrow();
    expect(() => parseAcpProfiles([profile])).toThrow();
    expect(parseAcpProfiles([{ ...profile, checkAuth: process.execPath }])).toHaveLength(1);
  });
});
