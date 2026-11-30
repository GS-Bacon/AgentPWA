#!/usr/bin/env node
// agentpwa-runner コマンドの入り口。TypeScript のまま動かすため tsx を読み込んでから src/bin.ts を動かす。
// npm link（または npm install -g）すると、PATH から agentpwa-runner で呼べる（ssh 越しの attach で使う）。
// attach では標準出力を通信に使うので、ここでは何も表示しない。
import { register } from 'tsx/esm/api';

register();
await import('../src/bin.ts');
