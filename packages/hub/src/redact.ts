// 診断に必要な名前は残し、既知の資格情報付きの行は値をまとめて除く。
export function safeDiagnostic(value: string): string {
  return value.split('\n').map(line => /(?:authorization|x-agentpwa-token|(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|token|password|secret)["']?\s*[:=]|bearer\s+|sk-[a-z0-9_-]{12,})/i.test(line)
    ? '[認証情報を含む行を省略]' : line).join('\n');
}
