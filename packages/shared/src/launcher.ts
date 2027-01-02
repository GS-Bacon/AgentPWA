// Hub・Driver・Runner 間で共用する起動契約。
import type { Readable, Writable } from 'node:stream';

export type MachineOs = 'windows' | 'linux' | 'macos';

export interface LaunchSpec {
  command: string;
  args: string[];
  /** 起動先のマシン上の作業パス。 */
  cwd?: string;
  env: NodeJS.ProcessEnv;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface LaunchedProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly pid?: number;
  readonly exitCode: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'error', listener: (err: Error) => void): this;
}

export interface ProcessLauncher {
  readonly os: MachineOs;
  readonly local?: boolean;
  homeDir(): Promise<string>;
  spawn(spec: LaunchSpec): LaunchedProcess;
  run(spec: LaunchSpec, timeoutMs?: number): Promise<RunResult>;
  remove(paths: string[]): Promise<void>;
  readText?(path: string): Promise<string | null>;
}

export interface RunnerAttachmentStore {
  dir(sessionId: string): string;
  save(sessionId: string, name: string, data: Buffer): string;
}
