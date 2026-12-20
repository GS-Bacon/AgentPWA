import { expect, it } from 'vitest';
import { aidbEnv, safeDiagnostic } from '../src/redact.ts';
it.each(['Authorization: Bearer ', 'X-AgentPWA-Token: ', 'OPENAI_API_KEY=', 'ANTHROPIC_API_KEY=', '{"token":"', '?access_token=', '--token ', 'Cookie: ', 'https://name:pass@', 'Set-Cookie: '])('診断に資格情報を記録しない %s', key => {
  const text = safeDiagnostic('start\n' + key + 'PRIVATE_MARKER\nend');
  expect(text).not.toContain('PRIVATE_MARKER');
  expect(text).toMatch(/^start\n.*\nend$/);
});

it('aidb には接続先を残し AI の鍵を渡さない', () => {
  expect(aidbEnv({AIDB_HOME:'sample', AGENTPWA_HUB_TOKEN:'MARKER', CLAUDE_CODE_OAUTH_TOKEN:'MARKER', OpenAI_API_KEY:'MARKER'})).toEqual({AIDB_HOME:'sample'});
});
