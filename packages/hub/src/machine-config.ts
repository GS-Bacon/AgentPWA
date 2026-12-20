// 画面からのマシンの追加・変更・削除（設定ファイルの machines を書き換える。docs/architecture.md の 6.2）。
import type { MachineEntry, SaveMachineRequest } from './api.ts';
import { normalizeMachine, type HubConfig } from './config.ts';
import { editConfig } from './projects.ts';
import { HttpError } from './sessions.ts';

export interface MachineConfigDeps {
  config: HubConfig;
  configPath: string;
  /** 設定が変わった（接続の作り直しと、各端末への知らせ） */
  onChanged: () => void;
}

/** マシンを追加する。同じ id があれば置き換える（ssh の詳しい設定（sshPath / sshArgs）は、設定ファイルに書いたものを残す） */
export async function saveMachine(deps: MachineConfigDeps, body: unknown): Promise<MachineEntry> {
  const b = (body ?? {}) as Partial<SaveMachineRequest>;
  const checked = normalizeMachine({ ...b, name: b.name || b.id });
  if (typeof checked === 'string') throw new HttpError(400, checked);
  let saved: MachineEntry = checked;
  await editConfig(deps.configPath, (raw) => {
    const list: Record<string, unknown>[] = Array.isArray(raw.machines) ? (raw.machines as Record<string, unknown>[]) : [];
    const i = list.findIndex((m) => m?.id === checked.id);
    const prev = i >= 0 ? list[i] : undefined;
    const next: Record<string, unknown> = {
      id: checked.id,
      name: checked.name,
      host: checked.host,
      os: checked.os,
      ...(checked.roots?.length ? { roots: checked.roots } : {}),
      // 画面に出さない項目（省略したもの）は、設定ファイルに書いたものを残す
      ...(checked.claudePath ? { claudePath: checked.claudePath } : prev?.claudePath ? { claudePath: prev.claudePath } : {}),
      ...(checked.codexPath ? { codexPath: checked.codexPath } : prev?.codexPath ? { codexPath: prev.codexPath } : {}),
      ...(checked.runnerCommand ? { runnerCommand: checked.runnerCommand } : prev?.runnerCommand ? { runnerCommand: prev.runnerCommand } : {}),
      ...(prev?.sshPath ? { sshPath: prev.sshPath } : {}),
      ...(prev?.sshArgs ? { sshArgs: prev.sshArgs } : {}),
    };
    const again = normalizeMachine(next);
    if (typeof again === 'string') throw new HttpError(400, again);
    saved = again;
    if (i >= 0) list[i] = next;
    else list.push(next);
    raw.machines = list;
    return true;
  });
  const others = (deps.config.machines ?? []).filter((m) => m.id !== saved.id);
  deps.config.machines = [...others, saved];
  deps.onChanged();
  return saved;
}

/** マシンを外す。そのマシンのプロジェクトが残っていれば外せない */
export async function deleteMachine(deps: MachineConfigDeps, id: string): Promise<void> {
  if (!(deps.config.machines ?? []).some((m) => m.id === id)) throw new HttpError(404, `マシンがありません: ${id}`);
  if (deps.config.projectTrash?.some((e) => e.machine === id)) throw new HttpError(409, 'このマシンにごみ箱のプロジェクトが残っています');
  const used = deps.config.folders.filter((f) => f.machine === id);
  if (used.length > 0) throw new HttpError(409, `このマシンのプロジェクト（${used.map((f) => f.name).join('、')}）を先に外してください`);
  await editConfig(deps.configPath, (raw) => {
    if (!Array.isArray(raw.machines)) return false;
    raw.machines = (raw.machines as Record<string, unknown>[]).filter((m) => m?.id !== id);
    return true;
  });
  deps.config.machines = (deps.config.machines ?? []).filter((m) => m.id !== id);
  deps.onChanged();
}
