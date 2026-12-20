// 診断に必要な名前は残し、既知の資格情報付きの行は値をまとめて除く。
export function safeDiagnostic(value: string): string {
  return value.split('\n').map(line => /(?:authorization|x-agentpwa-token|(?:set-)?cookie\s*:|--(?:token|password|api-key)\s+|https?:\/\/[^/\s@]+@|(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|token|password|secret)["']?\s*[:=]|bearer\s+|(?:sk-|ghp_|github_pat_)[a-z0-9_-]{12,})/i.test(line)
    ? '[認証情報を含む行を省略]' : line).join('\n');
}

// aidb の認証は公式 CLI のローカル設定を使う。AI や中継の鍵は不要。
export function aidbEnv(env = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:(?:OPENAI|CODEX|AZURE_OPENAI|ANTHROPIC)_(?:API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN|AGENTPWA_(?:HUB|RUNNER)_TOKEN|AIDB_TOKEN)$/i.test(key)));
}
