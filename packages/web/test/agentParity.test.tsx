import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AGENT_KINDS, AGENT_LABEL, formatPeerMessage, isAgentKind, parsePeerMessage } from '@agentpwa/shared';
import type { ApprovalRequest, Delegation, SessionSummary } from '@agentpwa/hub/api';
import { visibleInConversation } from '../src/components/Delegations.tsx';
import { ApprovalCard, ApprovalInline } from '../src/components/Requests.tsx';
import { AgentIcon } from '../src/components/Icons.tsx';
import { statusView } from '../src/lib/format.ts';
import { parseTodoUrl } from '../src/lib/push.ts';

describe.each(AGENT_KINDS)('%s の共通操作', (agent) => {
  it('スマホの一覧と会話の両方で同じ許可操作を出す', () => {
    const session = { id: 'test', agent, status: 'waiting_approval' } as SessionSummary;
    const req: ApprovalRequest = {
      type: 'approval_request', requestId: 'test', title: '実行', kind: 'command',
      choices: ['allow', 'deny'], at: new Date().toISOString(),
    };
    expect(statusView(session).label).toBe('許可待ち');
    for (const Component of [ApprovalInline, ApprovalCard]) {
      const html = renderToStaticMarkup(<Component session={session} req={req} />);
      expect(html).toContain('>許可</button>');
      expect(html).toContain('>拒否');
      expect(html).not.toContain('常に許可');
    }
  });

  it('通知のリンク、アイコン、やり取りで AI を取り違えない', () => {
    expect(parseTodoUrl('#/t/test?agent=' + agent)?.agent).toBe(agent);
    expect(renderToStaticMarkup(<AgentIcon agent={agent} />)).toContain(AGENT_LABEL[agent]);
    const from = { agent, sessionId: 'other', title: '確認' };
    expect(parsePeerMessage(formatPeerMessage(from, '本文'))).toEqual({ from, text: '本文' });
  });
});

it('一覧と会話の継続許可は引数と範囲を開いてから選ぶ', () => {
  const session = { id: 'test', agent: 'codex' } as SessionSummary;
  const req: ApprovalRequest = {
    type: 'approval_request', requestId: 'test', title: '検査', kind: 'command',
    choices: ['allow', 'deny', 'allow_prefix'], prefixRule: ['node', '/project/browser.mjs'], at: new Date().toISOString(),
  };
  for (const Component of [ApprovalInline, ApprovalCard]) {
    const html = renderToStaticMarkup(<Component session={session} req={req} />);
    expect(html).toMatch(/<details>.*他のフォルダ.*browser\.mjs.*常に許可して実行.*<\/details>/);
  }
});

it('一覧と会話の両方に、会話・プロジェクト限定の許可と既存の会話中の許可を表示する', () => {
  const session = { id: 'test', agent: 'codex', permissionMode: 'ask' } as SessionSummary;
  const req: ApprovalRequest = { type: 'approval_request', requestId: 'command', title: '検査', kind: 'command',
    command: 'npm test', cwd: '/project', choices: ['allow', 'deny'], commandRule: { prefix: ['npm', 'test'], mode: 'ask' }, at: new Date().toISOString() };
  for (const Component of [ApprovalInline, ApprovalCard]) {
    const html = renderToStaticMarkup(<Component session={session} req={req} />);
    expect(html).toMatch(/<details>.*\/project[\s\S]*この会話では許可.*このプロジェクトでは常に許可.*<\/details>/);
    expect(html).not.toContain('他のフォルダ');
    expect(renderToStaticMarkup(<Component session={session} req={{ ...req, commandRule: undefined,
      choices: ['allow', 'allow_session', 'deny'] }} />)).toContain('このセッション中は');
  }
});

it('未登録の AI をほかの AI として扱わない', () => {
  for (const unknown of ['other', 'constructor', '__proto__', null]) expect(isAgentKind(unknown)).toBe(false);
  expect(parseTodoUrl('#/t/test?agent=other')?.agent).toBeUndefined();
  expect(parsePeerMessage('[AgentPWA] セッション「確認」（Other、ID: other）からのメッセージです。\n\n本文')).toBeNull();
});

it('会話では自動操作の正常な進捗を省き、要確認・失敗を表示する', () => {
  const visible = (status: Delegation['status'], automatic = true) => visibleInConversation({ automatic, status } as Delegation);
  for (const status of ['applying', 'ready', 'device', 'applied'] as const) expect(visible(status)).toBe(false);
  expect(visible('pending', false)).toBe(true);
  expect(visible('ready', false)).toBe(true);
  expect(visible('failed')).toBe(true);
});
