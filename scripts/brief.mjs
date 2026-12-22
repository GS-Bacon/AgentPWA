#!/usr/bin/env node
// 大量の検索結果や検査ログをAIが読む前に縮める。標準入力だけを扱い、コマンドは実行しない。
const limit = 3000;
const diagnostic = /\b(?:fail(?:ed|ure)?|fatal|exception|error|traceback)\b|エラー|失敗|例外/i;
let size = 0;
let start = '';
let end = '';
let partial = '';
const errors = new Set();

function inspect(line) {
  if (errors.size < 5 && diagnostic.test(line)) errors.add(line.trim().slice(0, 220));
}

process.stdin.setEncoding('utf8');
for await (const part of process.stdin) {
  size += part.length;
  if (start.length < limit) start += part.slice(0, limit - start.length);
  end = (end + part).slice(-1100);
  const lines = (partial + part).split(/\r?\n/);
  partial = lines.pop().slice(-1000);
  for (const line of lines) inspect(line);
}
inspect(partial);

if (size <= limit) process.stdout.write(start);
else {
  const head = start.slice(0, 650).replace(/[\uD800-\uDBFF]$/, '');
  const tail = end.replace(/^[\uDC00-\uDFFF]/, '');
  const details = [...errors].filter(s => !head.includes(s) && !tail.includes(s));
  process.stdout.write([head, `…全${size}文字から抜粋（先頭・主なエラー候補・末尾）…`, ...details, tail].join('\n'));
}
