import { expect, it } from 'vitest';
import { safeDiagnostic } from '../src/redact.ts';
it.each(['Authorization: Bearer ', 'X-AgentPWA-Token: ', 'OPENAI_API_KEY=', 'ANTHROPIC_API_KEY=', '{"token":"', '?access_token='])('診断に資格情報を記録しない %s', key => {
  const text = safeDiagnostic('start\n' + key + 'PRIVATE_MARKER\nend');
  expect(text).not.toContain('PRIVATE_MARKER');
  expect(text).toMatch(/^start\n.*\nend$/);
});
