import { workspaceDefault } from '../lib/workspace.ts';
import { t } from '../lib/lang.ts';
import { Textarea } from './Textarea.tsx';
// 新しいセッションの作成フォーム（iPhone は全画面、iPad / Web はダイアログ）。
// プロジェクト（作業フォルダと AI の組）を選んで始める。同じフォルダの Claude と Codex のプロジェクトは別の行に出る。
import { useDialog } from './useDialog.ts';
import { useState } from 'react';
import { isAcpKind, DEFAULT_AGENT, PERMISSION_MODES, type AgentKind, type EffortLevel, type PermissionMode } from '@agentpwa/shared';
import type { FolderEntry, SessionSummary } from '@agentpwa/hub/api';
import { createSession, showToast, useStore } from '../lib/store.ts';
import { getDraftText, keepInitialPrompt, setDraftText, useDraftText } from '../lib/drafts.ts';
import { AGENT_COLOR, agentLabel, MODE_LABEL, MODE_NOTE } from '../lib/format.ts';
import { confirmFullAuto } from '../lib/sessionActions.ts';
import { EFFORT_LABEL, defaultEffortLabel, defaultModelOptionLabel, effortChoices, knownDefault, modelChoices } from '../lib/models.ts';
import { useModelList } from '../lib/modelList.ts';
import { isFolder, projectKey, type ProjectRef } from '../lib/projects.ts';
import { AgentIcon, IconClose, IconPlus } from './Icons.tsx';
import { NewProjectForm } from './NewProject.tsx';

const LAST_KEY = 'agentpwa.newSession.v1';

/** 前回セッションを始めたプロジェクト（agent が無いのは古い形。Claude とみなす） */
function loadLast(): { cwd?: string; agent?: AgentKind } {
  try {
    return JSON.parse(localStorage.getItem(LAST_KEY) ?? '{}');
  } catch {
    return {};
  }
}

/** スマホのプロジェクト別一覧では、検索やピン止めに関係なく最後に動いた会話の設定を使う。 */
export async function startWithRecentSettings(folder: FolderEntry, sessions: Record<string, SessionSummary>) {
  let last: SessionSummary | undefined;
  for (const s of Object.values(sessions)) {
    if (!s.empty && isFolder(folder, s.cwd, s.agent) && (!last || s.updatedAt > last.updatedAt)) last = s;
  }
  let permissionMode = last?.permissionMode;
  if (permissionMode === 'full_auto') {
    if (!folder.allowFullAuto || folder.workspace?.length) permissionMode = undefined;
    else if (!(await confirmFullAuto())) return null;
  }
  return startSessionIn(folder, undefined, { model: last?.model, effort: last?.effort, permissionMode });
}

/** 作成画面を挟まずに始める。指定のない項目はプロジェクトと AI の既定を使う。 */
export async function startSessionIn(
  folder: FolderEntry,
  job?: string,
  settings?: Partial<Pick<SessionSummary, 'model' | 'effort' | 'permissionMode'>>,
): Promise<SessionSummary | null> {
  try {
    const s = await createSession({
      job, cwd: folder.path, agent: folder.agent, model: settings?.model, effort: settings?.effort,
      permissionMode: settings?.permissionMode ?? workspaceDefault(folder),
    });
    try {
      localStorage.setItem(LAST_KEY, JSON.stringify({ cwd: folder.path, agent: folder.agent }));
    } catch {
      /* noop */
    }
    return s;
  } catch (e) {
    showToast((e as Error).message);
    return null;
  }
}

export function NewSessionForm({
  project: initial,
  onClose,
  onCreated,
  fullscreen,
}: {
  /** 初めに選んでおくプロジェクト。省くと前回のプロジェクト */
  project?: ProjectRef;
  onClose: () => void;
  onCreated: (s: SessionSummary) => void;
  fullscreen?: boolean;
}) {
  const info = useStore((s) => s.info);
  const last = loadLast();
  // この画面で作ったプロジェクト。Hub から新しい folders が届くまでの間も選べるようにする
  const [created, setCreated] = useState<FolderEntry | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const base = (info?.folders ?? []).filter((f) => !f.archived);
  const keyOf = (f: FolderEntry) => projectKey(f.path, f.agent);
  const allFolders = created && !info?.folders.some((f) => keyOf(f) === keyOf(created)) ? [...base, created] : base;
  // 選んでいるプロジェクト（projectKey）。前回のプロジェクトでも、非表示にしたものは選ばない（そのプロジェクトの＋から開いたときは選ぶ）
  const [sel, setSel] = useState(() => {
    const want = initial ?? (last.cwd ? { path: last.cwd, agent: last.agent ?? DEFAULT_AGENT } : undefined);
    const k = want ? projectKey(want.path, want.agent) : '';
    const f = allFolders.find((x) => keyOf(x) === k && (initial || !x.hidden)) ?? allFolders.find((x) => !x.hidden) ?? allFolders[0];
    return f ? keyOf(f) : '';
  });
  // 非表示のプロジェクトは候補に出さない。初めに選んだものだけは、ほかを選んだあとも残す
  const [firstSel] = useState(sel);
  const folders = allFolders.filter((f) => !f.hidden || keyOf(f) === firstSel || keyOf(f) === sel);
  // AI はプロジェクトごとに固定（Hub の設定ファイルの folders の agent）
  const folder = folders.find((f) => keyOf(f) === sel);
  const cwd = folder?.path ?? '';
  const agent: AgentKind = folder?.agent ?? DEFAULT_AGENT;
  const allowFullAuto = folder?.allowFullAuto === true && !folder.workspace?.length;
  // 権限モードの既定はプロジェクトの設定（defaultPermissionMode）。なければ「毎回確認」
  const defaultMode = (f: FolderEntry | undefined): PermissionMode => workspaceDefault(f);
  // モデルとエフォートは「既定」（空文字）から始める。既定は設定タブで AI ごとに決めたもの（Hub が補う）
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<EffortLevel | ''>('');
  // AI が変わると選べるモデルも変わるので、既定に戻す
  const pickChoice = (_p: string, a: AgentKind) => {
    if (a === agent) return;
    setModel('');
    setEffort('');
  };
  const select = (f: FolderEntry) => {
    setSel(keyOf(f));
    pickChoice(f.path, f.agent);
    setMode(defaultMode(f));
  };
  const [mode, setMode] = useState<PermissionMode>(() => defaultMode(folder));
  const onProjectCreated = (f: FolderEntry) => {
    setCreated(f);
    setAddingProject(false);
    setSel(keyOf(f));
    pickChoice(f.path, f.agent);
    setMode(workspaceDefault(f));
  };
  const pickMode = async (m: PermissionMode) => {
    // 「すべて自動」は選ぶときに確認を1回挟む
    if (m === 'full_auto' && !(await confirmFullAuto())) return;
    setMode(m);
  };
  // 別のプロジェクトや AI に書きかけの指示を送らないように、選択先ごとに保存する。
  const draftKey = 'new:' + sel;
  const prompt = useDraftText(draftKey);
  const setPrompt = (text: string) => setDraftText(draftKey, text);
  const [busy, setBusy] = useState(false);
  // 既定が何になるか。設定の既定（agentDefaults）が無ければ、CLI の既定（既定で動いたセッションから覚えたもの）
  const configured = info?.agentDefaults?.[agent] ?? {};
  const known = knownDefault(agent);
  // エフォートの既定はモデルごとに違うので、CLI の既定のエフォートは、モデルも CLI の既定のときだけ添える
  const defaultEffort = configured.effort ?? (model === '' && !configured.model ? known.effort : undefined);
  // 選べるモデルとエフォート（Driver の一覧があればそれ。エフォートは選んだモデル（既定なら既定のモデル）が対応するものだけ）
  const modelList = useModelList(agent);
  const efforts = effortChoices(agent, model || configured.model || known.model, modelList);
  const pickModel = (m: string) => {
    setModel(m);
    // 新しいモデルが対応しないエフォートを選んでいたら、既定に戻す
    if (effort && !effortChoices(agent, m || configured.model || known.model, modelList).includes(effort)) setEffort('');
  };
  const auth = info?.agents[agent]?.auth;
  const blocked = auth && !auth.ok;

  const submit = async () => {
    if (!cwd || busy) return;
    setBusy(true);
    try {
      const s = await createSession({ cwd, agent, model: model || undefined, effort: effort || undefined, permissionMode: mode, prompt: prompt.trim() || undefined });
      if (prompt.trim()) keepInitialPrompt(s.id, prompt);
      try {
        localStorage.setItem(LAST_KEY, JSON.stringify({ cwd, agent }));
      } catch {
        /* noop */
      }
      if (getDraftText(draftKey) === prompt) setDraftText(draftKey, '');
      onCreated(s);
    } catch (e) {
      showToast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const body = (
    <>
      {blocked && <div className="banner banner-error">{auth?.detail ?? t("認証を確認できません", "Check the CLI login on the PC.")}</div>}
      <fieldset className="form-section" style={{ margin: 0, padding: 0, border: 'none' }}>
        <legend className="form-legend">{t("プロジェクト（作業フォルダ）", "Project (working folder)")}</legend>
        <div style={{ borderTop: '1px solid var(--border-muted)' }}>
          {folders.length === 0 && (
            <p className="muted" style={{ padding: '12px 16px', fontSize: 13, borderBottom: '1px solid var(--border-muted)' }}>
              {t("プロジェクトがまだありません。下の「新しいプロジェクト」から作ってください。", "No projects yet. Select New project below.")}
            </p>
          )}
          {folders.map((f) => (
            <label key={keyOf(f)} className={`choice${sel === keyOf(f) ? ' checked' : ''}`}>
              <input type="radio" name="dir" checked={sel === keyOf(f)} onChange={() => select(f)} />
              <span style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <AgentIcon agent={f.agent} />
                  {f.name}
                </span>
                <span className="mono muted ellipsis" style={{ fontSize: 11 }}>{f.path}</span>
              </span>
              <span style={{ fontSize: 12, color: AGENT_COLOR[f.agent], flex: 'none' }}>{agentLabel(f.agent)}</span>
            </label>
          ))}
          <button
            className="choice"
            style={{ width: '100%', background: 'none', border: 'none', borderBottom: '1px solid var(--border-muted)', color: 'var(--link)', font: 'inherit', textAlign: 'left', cursor: 'pointer' }}
            onClick={() => setAddingProject(true)}
          >
            <span style={{ width: 18, display: 'flex', justifyContent: 'center', flex: 'none' }}>
              <IconPlus size={14} />
            </span>
            <span style={{ flex: '1 1 auto' }}>{t("新しいプロジェクト", "New project")}</span>
          </button>
        </div>
      </fieldset>
      <fieldset className="form-section" style={{ margin: 0, padding: 0, border: 'none' }}>
        <legend className="form-legend">{t("マシン", "Machine")}</legend>
        <div style={{ borderTop: '1px solid var(--border-muted)' }}>
          <label className="choice checked">
            <input type="radio" name="host" checked readOnly />
            <span style={{ flex: '1 1 auto' }}>
              {info?.machine ?? '—'} <span className="muted" style={{ fontSize: 12 }}>{t("このPC", "This PC")}</span>
            </span>
            <span className="st st-running" style={{ fontWeight: 500 }}>{t("● オンライン", "● Online")}</span>
          </label>
        </div>
      </fieldset>
      {isAcpKind(agent) ? <p className="settings-help">ACP の許可要求は毎回確認します。モデルは CLI の設定を使います。</p> :
      <div style={{ padding: '16px 16px 0', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
        <label className="field">
          {t("モデル", "Model")}
          <select className="select" value={model} onChange={(e) => pickModel(e.target.value)}>
            {modelChoices(agent, modelList).map((m) => (
              <option key={m.value} value={m.value}>
                {m.value === '' ? defaultModelOptionLabel(agent, configured.model, known.model) : m.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {t("エフォート", "Reasoning effort")}
          <select className="select" value={effort} onChange={(e) => setEffort(e.target.value as EffortLevel | '')}>
            <option value="">{defaultEffortLabel(defaultEffort)}</option>
            {efforts.map((e) => (
              <option key={e} value={e}>
                {EFFORT_LABEL[e]}
              </option>
            ))}
          </select>
        </label>
        <label className="field" style={{ gridColumn: '1 / -1' }}>
          {t("権限モード", "Permissions")}
          <select className="select" value={mode} onChange={(e) => void pickMode(e.target.value as PermissionMode)} style={mode === 'full_auto' ? { color: 'var(--attention)' } : undefined}>
            {PERMISSION_MODES.map((m) => (
              <option key={m} value={m} disabled={m === 'full_auto' && !allowFullAuto}>
                {MODE_LABEL[m]}
                {m === 'full_auto' && !allowFullAuto ? t("（このプロジェクトでは不可）", " (disabled for this project)") : ''}
              </option>
            ))}
          </select>
        </label>
      </div>}
      {!isAcpKind(agent) && MODE_NOTE[mode] && (
        <p style={{ padding: '6px 16px 0', fontSize: 12, color: mode === 'full_auto' ? 'var(--attention)' : 'var(--fg-muted)' }}>
          {mode === 'full_auto' ? '⚠ ' : ''}
          {MODE_LABEL[mode]}: {MODE_NOTE[mode]}
        </p>
      )}
      <label className="field" style={{ padding: '14px 16px 16px' }}>
        {t("最初の指示（プロジェクトごとに下書き保存）", "First message (draft saved per project)")}
        <Textarea
          rows={4}
          autoComplete="off"
          placeholder={t("例: web/ に PWA の雛形を作って", "Example: Create a PWA in web/")}
          disabled={busy}
          value={prompt}
          style={{ fontSize: 16, fontWeight: 400, color: 'var(--fg)' }}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
      </label>
    </>
  );

  const dialog = useDialog(onClose);
  const head = (
    <div className="dialog-head" style={fullscreen ? { paddingTop: 'calc(10px + var(--safe-top))' } : undefined}>
      <h2>{t("新しいセッション", "New session")}</h2>
      <button className="btn btn-ghost btn-icon" aria-label={t("閉じる", "Close")} onClick={onClose} style={{ width: 44, height: 44 }}>
        <IconClose size={18} />
      </button>
    </div>
  );
  const foot = (
    <div className="dialog-foot" style={fullscreen ? { paddingBottom: 'calc(12px + var(--safe-bottom))' } : undefined}>
      <button className="btn btn-primary btn-lg" style={{ flex: fullscreen ? 1 : undefined }} disabled={!cwd || busy || blocked} onClick={submit}>
        {busy ? t("起動中…", "Starting…") : t("セッションを開始", "Start session")}
      </button>
    </div>
  );

  // 「新しいプロジェクト」はこの画面の上に重ねて開く（作ったらそのプロジェクトを選んだ状態で戻る）
  const projectForm = addingProject && <NewProjectForm leave={fullscreen ? () => {} : onClose} fullscreen={fullscreen} onClose={() => setAddingProject(false)} onCreated={onProjectCreated} />;

  if (fullscreen) {
    return (
      <>
        <div ref={dialog} className="vv-frame" role="dialog" aria-modal="true" aria-label="新しいセッション" style={{ background: 'var(--bg)', display: 'flex', flexDirection: 'column', zIndex: 30 }}>
          {head}
          <div className="dialog-body">{body}</div>
          {foot}
        </div>
        {projectForm}
      </>
    );
  }
  return (
    <>
      <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div ref={dialog} className="dialog" role="dialog" aria-modal="true" aria-label={t("新しいセッション", "New session")}>
          {head}
          <div className="dialog-body">{body}</div>
          {foot}
        </div>
      </div>
      {projectForm}
    </>
  );
}
