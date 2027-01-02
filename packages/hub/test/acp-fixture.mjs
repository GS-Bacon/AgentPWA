// 閉じた標準入出力だけで動くテスト用 ACP エージェント。
import { createInterface } from 'node:readline';
const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
const sessionId = 'fixture';
const update = update => send({ method: 'session/update', params: { sessionId, update } });
const text = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
let turn;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: !process.argv.includes('no-load') }, authMethods: [] } });
  else if (method === 'session/new') send({ id, result: { sessionId,
    modes: { currentModeId: 'auto', availableModes: ['auto','default'].map(id => ({ id, name: id })) } } });
  else if (method === 'session/set_mode') {
    if (params.modeId !== 'default') process.exit(1);
    send({ id, result: {} });
  }
  else if (method === 'session/load') {
    if (params.sessionId !== sessionId) process.exit(1);
    text('履歴');
    send({ id, result: {} });
  } else if (method === 'session/prompt') {
    if (process.env.AGENTPWA_HUB_TOKEN || process.env.AGENTPWA_HUB_URL) process.exit(1);
    turn = id;
    const prompt = params.prompt[0].text;
    if (prompt === 'exit') process.exit(1);
    if (prompt === 'wait') continue;
    if (prompt === 'ask') {
      for (const key of ['a', 'b']) send({ id: key, method: 'session/request_permission',
        params: { sessionId, toolCall: { toolCallId: key, title: key }, options: [
          { kind: 'allow_always', name: '常に', optionId: 'always' },
          { kind: 'allow_once', name: '許可', optionId: 'once' },
          { kind: 'reject_once', name: '拒否', optionId: 'no' },
        ] } });
      continue;
    }
    update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'test', kind: 'read', status: 'in_progress' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' });
    text('返信');
    text(prompt);
    send({ id, result: { stopReason: 'end_turn' } });
  } else if (method === 'session/cancel') send({ id: turn, result: { stopReason: 'cancelled' } });
  else if (result?.outcome?.outcome === 'selected') {
    text(result.outcome.optionId);
    if (id === 'b') send({ id: turn, result: { stopReason: 'end_turn' } });
  }
}
