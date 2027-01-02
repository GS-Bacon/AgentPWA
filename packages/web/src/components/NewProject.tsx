import { t } from '../lib/lang.ts';
// 新しいプロジェクトの作成フォーム（iPhone は全画面、iPad / Web はダイアログ）。
// 設定タブと新規セッションの開始画面から開く（docs/architecture.md の 6.3）。
// マシンは、このPCと SSH のマシン（設定の machines）。作り方は「既存のフォルダを選ぶ」「新しいフォルダを作る」「git clone」。
import { useDialog } from './useDialog.ts';
import { useEffect, useRef, useState } from 'react';
import { isAcpKind, AGENT_KINDS, DEFAULT_AGENT, DEFAULT_PERMISSION_MODE, PERMISSION_MODES, type AgentKind, type PermissionMode } from '@agentpwa/shared';
import type { DirListing, FolderEntry, MachineStatus } from '@agentpwa/hub/api';
import { DbChoice, connectDb } from './ProjectDb.tsx';
import { api } from '../lib/api.ts';
import { showInfo, showToast, useStore } from '../lib/store.ts';
import { AGENT_COLOR, agentLabel, MODE_LABEL } from '../lib/format.ts';
import { confirmFullAuto } from '../lib/sessionActions.ts';
import { AgentIcon, IconClose } from './Icons.tsx';

type Mode = 'existing' | 'new' | 'clone';

/** clone の URL から、フォルダ名の既定（Hub の cloneFolderName と同じ） */
function cloneName(url: string): string {
  const last = url.trim().replace(/[\\/]+$/, '').split(/[\\/:]/).pop() ?? '';
  return last.replace(/\.git$/i, '');
}

/** clone の URL として受け付けるか（Hub の validCloneUrl と同じ） */
function validUrl(url: string): boolean {
  const u = url.trim();
  if (!u || u.length > 500 || /\s/.test(u) || u.startsWith('-')) return false;
  return /^(https:\/\/|ssh:\/\/|git:\/\/)\S+$/.test(u) || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:\S+$/.test(u);
}

/** マシンの接続状態の表示 */
export function machineState(m: MachineStatus): { label: string; cls: string } {
  if (m.state === 'ready') return { label: t("● 接続中", "● Connected"), cls: 'st st-running' };
  if (m.state === 'connecting') return { label: m.error ? t("● つながりません", "● Connection failed") : t("● 接続中…", "● Connecting…"), cls: m.error ? 'st st-error' : 'st st-idle' };
  return { label: t("● 使えません", "● Unavailable"), cls: 'st st-error' };
}

function Legend({ children }: { children: React.ReactNode }) {
  return <legend className="form-legend">{children}</legend>;
}

const fieldset: React.CSSProperties = { margin: 0, padding: 0, border: 'none' };
const listBox: React.CSSProperties = { borderTop: '1px solid var(--border-muted)' };

export function NewProjectForm({
  onClose,
  leave,
  onCreated,
  fullscreen,
}: {
  onClose: () => void;
  leave?: () => void;
  onCreated: (f: FolderEntry) => void;
  fullscreen?: boolean;
}) {
  const info = useStore((s) => s.info);
  const machines = info?.machines ?? [];
  // '' はこのPC。それ以外は SSH のマシンの id
  const [machine, setMachine] = useState('');
  const remote = machine ? machines.find((m) => m.id === machine) : undefined;
  const roots = remote ? remote.roots : (info?.projectRoots ?? []);
  const [mode, setMode] = useState<Mode>('existing');
  const [listing, setListing] = useState<DirListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [gitInit, setGitInit] = useState(true);
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  // SSH のマシンでは、つながっていて、そのマシンで使える AI だけ（ログインしているかは作るときに Hub が確かめる）
  const agents = info && !remote ? Object.keys(info.agents) as AgentKind[] : AGENT_KINDS;
  const usable = (a: AgentKind) => (remote ? remote.state === 'ready' && remote.agents.includes(a) : info?.agents[a]?.auth.ok === true);
  const [selectedAgent, setAgent] = useState<AgentKind>(DEFAULT_AGENT);
  // 接続先や認証の変更後も、選択できる AI を先頭から探す。
  const agent = usable(selectedAgent) ? selectedAgent : agents.find(usable) ?? selectedAgent;
  const [allowFullAuto, setAllowFullAuto] = useState(false);
  const [defaultMode, setDefaultMode] = useState<PermissionMode>(DEFAULT_PERMISSION_MODE);
  const [template, setTemplate] = useState('');
  const [busy, setBusy] = useState(false);

  // 遅れて届いた古い一覧で上書きしないよう、最後に頼んだものだけ使う
  const reqId = useRef(0);
  const open = async (path?: string) => {
    const id = ++reqId.current;
    setLoading(true);
    try {
      const l = await api.dirs(path, machine || undefined);
      if (id === reqId.current) setListing(l);
    } catch (e) {
      if (id === reqId.current) showToast((e as Error).message);
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  };
  const remoteReady = !remote || remote.state === 'ready';
  useEffect(() => {
    setListing(null);
    if (roots.length > 0 && remoteReady) void open();
    // マシンやルートの設定が変わったら最初から見直す
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machine, remoteReady, roots.join('\n')]);

  // いま見ているフォルダ（ルートの一覧を見ているときは未選択）
  const current = listing?.path;
  // 同じフォルダでも、別の AI のプロジェクトとしてなら登録できる（フォルダと AI の組で1つ）
  const registeredAgentsOf = (p: string): AgentKind[] =>
    (info?.folders ?? []).filter((f) => (f.machine ?? '') === machine && f.path.toLowerCase() === p.toLowerCase()).map((f) => f.agent);
  const currentRegistered = current ? registeredAgentsOf(current).includes(agent) : false;
  const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p;
  const newName = mode === 'clone' ? folderName.trim() || cloneName(url) : folderName.trim();
  const target = mode === 'existing' ? current : current && newName ? `${current.replace(/[\\/]+$/, '')}${current.includes('\\') ? '\\' : '/'}${newName}` : undefined;
  const ready =
    !!current && !busy && usable(agent) && (mode === 'existing' ? !currentRegistered : mode === 'clone' ? validUrl(url) && !!newName : !!newName);

  const toggleFullAuto = async (on: boolean) => {
    if (on && !(await confirmFullAuto())) return;
    setAllowFullAuto(on);
    if (!on && defaultMode === 'full_auto') setDefaultMode(DEFAULT_PERMISSION_MODE);
  };

  const submit = async () => {
    if (!ready || !current) return;
    setBusy(true);
    try {
      const f = await api.createProject({
        mode,
        path: current,
        folderName: mode !== 'existing' && folderName.trim() ? folderName.trim() : undefined,
        gitInit: mode === 'new' ? gitInit : undefined,
        url: mode === 'clone' ? url.trim() : undefined,
        machine: machine || undefined,
        name: name.trim() || undefined,
        agent,
        allowFullAuto: !isAcpKind(agent) && allowFullAuto,
        defaultPermissionMode: isAcpKind(agent) ? 'ask' : defaultMode,
      });
      showInfo(`プロジェクト「${f.name}」を作りました`);
      if (template && !machine) {
        try {
          await connectDb(f, template, leave ?? onClose);
          return;
        } catch (e) {
          showToast(t("プロジェクトは登録済みです。設定で AIDB を再試行してください。", "Project registered. Retry AIDB in Settings. ") + (e as Error).message);
        }
      }
      onCreated(f);
    } catch (e) {
      showToast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const browser = (
    <div style={listBox}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 16px', borderBottom: '1px solid var(--border-muted)', minHeight: 44 }}>
        <button
          className="btn"
          disabled={!listing?.path || loading}
          onClick={() => void open(listing?.parent)}
          aria-label={listing?.parent ? '一つ上のフォルダへ' : 'ルートフォルダの一覧へ'}
        >
          {t("↑ 上へ", "↑ Up")}
        </button>
        <span className="mono ellipsis" style={{ fontSize: 12, flex: '1 1 auto', minWidth: 0 }} data-hover={current}>
          {current ?? t("ルートフォルダ", "Root folders")}
        </span>
        {loading && <span className="muted" style={{ fontSize: 12, flex: 'none' }}>{t("読み込み中…", "Loading…")}</span>}
      </div>
      <div style={{ maxHeight: 240, overflowY: 'auto' }}>
        {listing && listing.entries.length === 0 && (
          <p className="muted" style={{ padding: '10px 16px', fontSize: 13, borderBottom: '1px solid var(--border-muted)' }}>
            {listing.path ? t("サブフォルダはありません", "No subfolders") : 'ルートフォルダが見つかりません（設定ファイルの projectRoots のパスを確かめてください）'}
          </p>
        )}
        {listing?.entries.map((e) => (
          <button
            key={e.path}
            className="choice"
            style={{ width: '100%', background: 'none', border: 'none', borderBottom: '1px solid var(--border-muted)', color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer' }}
            onClick={() => void open(e.path)}
          >
            <span className={listing.path ? undefined : 'mono'} style={{ flex: '1 1 auto', minWidth: 0, fontSize: listing.path ? undefined : 12 }}>
              {e.name}
            </span>
            {e.registeredAgents.length > 0 && (
              <span className="muted" style={{ fontSize: 12, flex: 'none', display: 'flex', alignItems: 'center', gap: 4 }} data-hover={e.registeredAgents.map((a) => agentLabel(a)).join('・') + ' で登録済み'}>
                {e.registeredAgents.map((a) => (
                  <AgentIcon key={a} agent={a} size={12} />
                ))}
                {t("登録済み", "Already registered")}
              </span>
            )}
            <span className="muted" style={{ flex: 'none' }} aria-hidden>
              ›
            </span>
          </button>
        ))}
      </div>
    </div>
  );

  const body = (
    <>
      {roots.length === 0 && !remote && (
        <div className="banner banner-info" style={{ display: 'block' }}>
          画面からプロジェクトを作るには、Hub の設定ファイル（<span className="mono">{info?.configPath}</span>）の <span className="mono">projectRoots</span>{' '}
          に、プロジェクトを置いてよいルートフォルダを書いてください（例: <span className="mono">["C:\\Users\\you\\work"]</span>）。保存すると Hub が読み直します。
        </div>
      )}
      {roots.length === 0 && remote && (
        <div className="banner banner-info" style={{ display: 'block' }}>
          このマシンでプロジェクトを作るには、設定タブの「マシン」で、プロジェクトを置いてよいルートフォルダ（そのマシンの絶対パス）を書いてください。
        </div>
      )}
      {remote && !remoteReady && (
        <div className="banner banner-info" style={{ display: 'block' }}>
          マシン「{remote.name}」の Runner にまだつながっていません。{remote.error ? <span className="mono">{remote.error}</span> : 'つながるまで待ってください。'}
        </div>
      )}
      <fieldset className="form-section" style={fieldset}>
        <Legend>{t("マシン", "Machine")}</Legend>
        <div style={listBox}>
          <label className={`choice${machine === '' ? ' checked' : ''}`}>
            <input type="radio" name="np-host" checked={machine === ''} onChange={() => setMachine('')} />
            <span style={{ flex: '1 1 auto' }}>
              {info?.machine ?? '—'} <span className="muted" style={{ fontSize: 12 }}>{t("このPC", "This PC")}</span>
            </span>
            <span className="st st-running" style={{ fontWeight: 500 }}>{t("● オンライン", "● Online")}</span>
          </label>
          {machines.map((m) => {
            const st = machineState(m);
            return (
              <label key={m.id} className={`choice${machine === m.id ? ' checked' : ''}`}>
                <input type="radio" name="np-host" checked={machine === m.id} onChange={() => setMachine(m.id)} />
                <span style={{ flex: '1 1 auto', minWidth: 0 }}>
                  {m.name}{' '}
                  <span className="muted mono" style={{ fontSize: 12 }}>
                    {m.host}
                  </span>
                </span>
                <span className={st.cls} style={{ fontWeight: 500, flex: 'none' }} data-hover={m.error}>
                  {st.label}
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <fieldset className="form-section" style={fieldset}>
        <Legend>{t("作り方", "Project source")}</Legend>
        <div style={listBox}>
          {(
            [
              ['existing', t("既存のフォルダを選ぶ", "Select an existing folder")],
              ['new', t("新しいフォルダを作る", "Create a folder")],
              ['clone', t("git clone する", "Clone a Git repository")],
            ] as [Mode, string][]
          ).map(([m, label]) => (
            <label key={m} className={`choice${mode === m ? ' checked' : ''}`}>
              <input type="radio" name="np-mode" checked={mode === m} onChange={() => setMode(m)} />
              <span style={{ flex: '1 1 auto' }}>{label}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {roots.length > 0 && (
        <fieldset className="form-section" style={fieldset}>
          <Legend>{mode === 'existing' ? t("フォルダ（開いたフォルダを登録します）", "Folder (register the current folder)") : t("作る場所（開いたフォルダの中に作ります）", "Parent folder for the new project")}</Legend>
          {browser}
          {mode === 'clone' && (
            <div style={{ padding: '12px 16px 0', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label className="field">
                clone する URL
                <input
                  className="input mono"
                  value={url}
                  placeholder="例: https://github.com/you/app.git"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </label>
              {url.trim() && !validUrl(url) && <span style={{ color: 'var(--danger)', fontSize: 12 }}>https:// か git@host:path の形で入れてください</span>}
              <label className="field">
                フォルダの名前（省略時は URL から）
                <input className="input" value={folderName} placeholder={cloneName(url) || '例: app'} onChange={(e) => setFolderName(e.target.value)} />
              </label>
              <span className="muted" style={{ fontSize: 12 }}>
                非公開のリポジトリは、{remote ? 'そのマシン' : t("このPC", "This PC")}の git に認証（SSH の鍵など）を設定しておく必要があります。
              </span>
            </div>
          )}
          {mode === 'new' && (
            <div style={{ padding: '12px 16px 0', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label className="field">
                {t("新しいフォルダの名前", "New folder name")}
                <input className="input" value={folderName} placeholder="例: my-app" onChange={(e) => setFolderName(e.target.value)} />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <input type="checkbox" checked={gitInit} onChange={(e) => setGitInit(e.target.checked)} />
                <span>
                  <span className="mono">git init</span> もする
                </span>
              </label>
            </div>
          )}
          <p className="muted" style={{ padding: '8px 16px 0', fontSize: 12, wordBreak: 'break-all' }}>
            {target ? (
              <>
                登録するフォルダ: <span className="mono">{target}</span>
                {mode === 'existing' && currentRegistered && (
                  <span style={{ color: 'var(--danger)' }}>（{agentLabel(agent)} のプロジェクトとして登録済みです。別の AI なら登録できます）</span>
                )}
              </>
            ) : mode === 'existing' ? (
              t("ルートフォルダを開いて、登録するフォルダまで進んでください", "Open a root folder and navigate to your project.")
            ) : (
              t("作る場所を開いて、名前を入れてください", "Open the parent folder and enter a name.")
            )}
          </p>
        </fieldset>
      )}
      <fieldset className="form-section" style={fieldset}>
        <Legend>{t("使う AI（プロジェクトごとに固定）", "AI for this project")}</Legend>
        {!machine ? <DbChoice value={template} change={setTemplate} /> : <p>{t("SSH 先の AIDB は未対応です。", "AIDB on remote SSH hosts is not supported yet.")}</p>}
        <div style={listBox}>
          {agents.map((a) => (
            <label key={a} className={`choice${agent === a ? ' checked' : ''}`} style={usable(a) ? undefined : { opacity: 0.5 }}>
              <input type="radio" name="np-agent" checked={agent === a} disabled={!usable(a)} onChange={() => setAgent(a)} />
              <span style={{ flex: '1 1 auto', display: 'flex', alignItems: 'center', gap: 6, color: AGENT_COLOR[a] }}>
                <AgentIcon agent={a} /> {agentLabel(a)}
              </span>
              {!usable(a) && <span className="muted" style={{ fontSize: 12, flex: 'none' }}>{t("このマシンでは使えません", "Unavailable on this machine")}</span>}
            </label>
          ))}
        </div>
      </fieldset>
      <div style={{ padding: '16px 16px 0', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
        <label className="field">
          {t("名前", "Name")}
          <input className="input" value={name} placeholder={target ? baseName(target) : t("フォルダ名", "Folder name")} onChange={(e) => setName(e.target.value)} />
        </label>
        {isAcpKind(agent) ? <span className="muted">ACP の許可要求は毎回確認</span> : <label className="field">
          {t("既定の権限モード", "Default permissions")}
          <select className="select" value={defaultMode} onChange={(e) => setDefaultMode(e.target.value as PermissionMode)} style={defaultMode === 'full_auto' ? { color: 'var(--attention)' } : undefined}>
            {PERMISSION_MODES.map((m) => (
              <option key={m} value={m} disabled={m === 'full_auto' && !allowFullAuto}>
                {MODE_LABEL[m]}
                {m === 'full_auto' && !allowFullAuto ? t("（許可が必要）", " (requires permission)") : ''}
              </option>
            ))}
          </select>
        </label>}
      </div>
      {!isAcpKind(agent) && <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, padding: '12px 16px 16px' }}>
        <input type="checkbox" checked={allowFullAuto} onChange={(e) => void toggleFullAuto(e.target.checked)} />
        <span style={allowFullAuto ? { color: 'var(--attention)' } : undefined}>{t("このプロジェクトで「すべて自動」を許可する", "Enable Allow everything for this project")}</span>
      </label>}
    </>
  );

  const dialog = useDialog(onClose);
  const head = (
    <div className="dialog-head" style={fullscreen ? { paddingTop: 'calc(10px + var(--safe-top))' } : undefined}>
      <h2>{t("新しいプロジェクト", "New project")}</h2>
      <button className="btn btn-ghost btn-icon" aria-label={t("閉じる", "Close")} onClick={onClose} style={{ width: 44, height: 44 }}>
        <IconClose size={18} />
      </button>
    </div>
  );
  const foot = (
    <div className="dialog-foot" style={fullscreen ? { paddingBottom: 'calc(12px + var(--safe-bottom))' } : undefined}>
      <button className="btn btn-primary btn-lg" style={{ flex: fullscreen ? 1 : undefined }} disabled={!ready} onClick={submit}>
        {busy ? t("作成中…", "Creating…") : t("プロジェクトを作成", "Create project")}
      </button>
    </div>
  );

  // 新規セッションの画面（全画面 30 / ダイアログ 50）の上に重ねて開くことがあるので、その上にする。トースト（60）と確認（70）よりは下
  if (fullscreen) {
    return (
      <div ref={dialog} className="vv-frame" role="dialog" aria-modal="true" aria-label="新しいプロジェクト" style={{ background: 'var(--bg)', display: 'flex', flexDirection: 'column', zIndex: 40 }}>
        {head}
        <div className="dialog-body">{body}</div>
        {foot}
      </div>
    );
  }
  return (
    <div className="overlay" style={{ zIndex: 55 }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={dialog} className="dialog" role="dialog" aria-modal="true" aria-label={t("新しいプロジェクト", "New project")}>
        {head}
        <div className="dialog-body">{body}</div>
        {foot}
      </div>
    </div>
  );
}
