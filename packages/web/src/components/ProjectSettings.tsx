// 全体設定と左の一覧で共用するプロジェクトごとの設定。
import { t } from '../lib/lang.ts';
import { api } from '../lib/api.ts';
import { Textarea } from './Textarea.tsx';
import { aidbDbFor } from '../lib/aidb.ts';
import { useId, useState } from 'react';
import { WorkspaceEditor } from './Workspace.tsx';
import { workspaceDefault } from '../lib/workspace.ts';
import type { FolderEntry, ProjectColor, ProjectTag } from '@agentpwa/hub/api';
import { moveProject, setProjectColor, setProjectHidden, setProjectScope, setProjectTags, setProjectViewerUrl, useStore } from '../lib/store.ts';
import { AGENT_COLOR, AGENT_LABEL, MODE_LABEL, PROJECT_COLOR_VAR, PROJECT_COLOR_LABEL, PROJECT_COLORS } from '../lib/format.ts';
import { AgentIcon } from './Icons.tsx';
import { ProjectOperations } from './ProjectOperations.tsx';
import { ProjectDb } from './ProjectDb.tsx';

/** プロジェクトの色をパレットから選ぶ（「なし」で外す）。ペインの上部などがこの色で塗られる */
function ColorPalette({ name, value, onChange }: { name: string; value?: ProjectColor; onChange: (c: ProjectColor | null) => void }) {
  return (
    <span className="project-palette" role="radiogroup" aria-label={`${name} の色`}>
      <span className="muted" style={{ fontSize: 12, marginRight: 2 }}>色</span>
      <button
        type="button"
        role="radio"
        aria-checked={!value}
        className="color-swatch"
        data-hover="なし"
        aria-label="なし"
        onClick={() => onChange(null)}
        style={{ background: 'transparent', color: 'var(--fg-muted)' }}
      >
        ∅
      </button>
      {PROJECT_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={value === c}
          className="color-swatch"
          data-hover={PROJECT_COLOR_LABEL[c]}
          aria-label={PROJECT_COLOR_LABEL[c]}
          onClick={() => onChange(c)}
          style={{ background: PROJECT_COLOR_VAR[c] }}
        />
      ))}
    </span>
  );
}

/** # の候補を1行1件（「名前 説明」）の文字にする */
function tagsToText(tags: ProjectTag[] | undefined): string {
  return (tags ?? []).map((t) => (t.description ? `${t.name} ${t.description}` : t.name)).join('\n');
}

/** 1行1件（「名前 説明」。名前の先頭の # は省いてよい）の文字を # の候補にする。空の行は飛ばす */
function textToTags(text: string): ProjectTag[] {
  const out: ProjectTag[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*[#＃]?(\S+)(?:\s+(.*\S))?\s*$/.exec(line);
    if (!m) continue;
    out.push(m[2] ? { name: m[1], description: m[2] } : { name: m[1] });
  }
  return out;
}

function EditActions({ busy, cancel, save }: { busy: boolean; cancel: () => void; save: () => void }) {
  return (
    <span className="edit-actions">
      <button type="button" className="btn btn-sm" disabled={busy} onClick={cancel}>キャンセル</button>
      <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={save}>
        {busy ? '保存中…' : '保存'}
      </button>
    </span>
  );
}

/**
 * 入力欄の # の候補（設定ファイルの folders の tags）。1行1件で編集する。
 * そのプロジェクトの AI も Hub の API で書き換えられる（driver-claude の hub-guide.ts）
 */
function TagsEditor({ folder }: { folder: FolderEntry }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const tags = folder.tags ?? [];
  if (draft === null) {
    return (
      <span className="project-value">
        <span className="muted"># の候補</span>
        {tags.length === 0 ? (
          <span className="muted">なし</span>
        ) : (
          <span className="mono ellipsis" style={{ minWidth: 0, flex: '0 1 auto' }} data-hover={tags.map((t) => `#${t.name}`).join(' ')}>
            {tags.slice(0, 8).map((t) => `#${t.name}`).join(' ')}
            {tags.length > 8 ? ` ほか ${tags.length - 8} 件` : ''}
          </span>
        )}
        <button className="btn btn-sm" onClick={() => setDraft(tagsToText(tags))}>
          編集
        </button>
      </span>
    );
  }
  const save = async () => {
    setBusy(true);
    const ok = await setProjectTags(folder, textToTags(draft));
    setBusy(false);
    if (ok) setDraft(null);
  };
  return (
    <span style={{ display: 'block', marginTop: 8 }} onKeyDown={(e) => {
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
        e.preventDefault();
        if (!busy) setDraft(null);
      }
    }}>
      <label className="muted" style={{ display: 'block', fontSize: 12, marginBottom: 4 }} htmlFor={id}>
        # の候補（1行に1件。「名前 説明」の形で、説明は省けます）
      </label>
      <Textarea
        id={id}
        className="textarea mono"
        rows={Math.min(10, Math.max(3, draft.split('\n').length + 1))}
        style={{ width: '100%', fontSize: 12, resize: 'vertical' }}
        placeholder={'見積 見積書の作成\n設計'}
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void save();
          }
        }}
      />
      <EditActions busy={busy} cancel={() => setDraft(null)} save={save} />
    </span>
  );
}

/**
 * プロジェクトのビュワーの URL（設定ファイルの folders の viewerUrl）。
 * 入れると、左の一覧のプロジェクトの行にビュワーのボタンが出て、押すとこのページをペインに開く
 */
function ViewerUrlEditor({ folder }: { folder: FolderEntry }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  if (draft === null) {
    return (
      <span className="project-value">
        <span className="muted">ビュワー</span>
        {folder.viewerUrl ? (
          <span className="mono ellipsis" style={{ minWidth: 0, flex: '0 1 auto' }} data-hover={folder.viewerUrl}>
            {folder.viewerUrl}
          </span>
        ) : (
          <span className="muted">なし</span>
        )}
        <button className="btn btn-sm" onClick={() => setDraft(folder.viewerUrl ?? '')}>
          編集
        </button>
      </span>
    );
  }
  const save = async () => {
    setBusy(true);
    const ok = await setProjectViewerUrl(folder, draft.trim() || null);
    setBusy(false);
    if (ok) setDraft(null);
  };
  return (
    <span style={{ display: 'block', marginTop: 8 }} onKeyDown={(e) => {
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
        e.preventDefault();
        if (!busy) setDraft(null);
      }
    }}>
      <label className="muted" style={{ display: 'block', fontSize: 12, marginBottom: 4 }} htmlFor={id}>
        ビュワーの URL（プロジェクトの「ビュワー」で開くページ。空にすると外します）
      </label>
      <input
        id={id}
        type="url"
        className="input mono"
        style={{ width: '100%', fontSize: 12 }}
        placeholder="https://example.com/"
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) void save();
        }}
      />
      <EditActions busy={busy} cancel={() => setDraft(null)} save={save} />
    </span>
  );
}

function ScopeEditor({ folder }: { folder: FolderEntry }) {
  const enabled = useStore(s => s.info?.projectScopes);
  const [automatic, setAutomatic] = useState('');
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!enabled) return null;
  const text = folder.scope ?? automatic;
  const save = async (value: string | null) => {
    setBusy(true);
    if (await setProjectScope(folder, value?.trim() || null)) setDraft(null);
    setBusy(false);
  };
  return <details className="project-notes" onToggle={e => {
    if (!e.currentTarget.open || folder.scope) return;
    setError('');
    void api.projectScope(folder).then(r => setAutomatic(r.scope), e => setError(e.message));
  }}>
    <summary>{t('担当範囲', 'Project scope')} · {folder.scope ? t('手動', 'Custom') : t('自動', 'Automatic')}</summary>
    <p>{t('AIは依頼が担当外だと判断すると着手前に確認します。変更は次の起動・再開から有効です。', 'The AI asks before working on a request it considers out of scope. Changes apply on the next start or resume.')}</p>
    {!folder.scope && <p>{t('案内文から自動作成します。見つからない場合はプロジェクト名を使います。', 'Uses project documentation or falls back to the project name.')}</p>}
    {draft === null ? <>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text || error || t('読み込み中…', 'Loading…')}</p>
      <div className="ask-actions">
        <button className="btn btn-sm" disabled={busy} onClick={() => setDraft(text)}>{t('編集', 'Edit')}</button>
        {folder.scope && <button className="btn btn-sm" disabled={busy} onClick={() => void save(null)}>{t('自動に戻す', 'Use automatic scope')}</button>}
      </div>
    </> : <>
      <Textarea aria-label={t('担当範囲', 'Project scope')} maxLength={400} rows={4} disabled={busy} value={draft}
        placeholder={t('担当する作業や製品名を記入（400文字まで）', 'Tasks and product names, up to 400 characters')}
        onChange={e => setDraft(e.target.value)} />
      <EditActions busy={busy} cancel={() => setDraft(null)} save={() => void save(draft)} />
    </>}
  </details>;
}

function ProjectNotes({folder}: {folder: FolderEntry}) {
  const db = useStore(s => aidbDbFor(s.info,folder.path));
  const [files,setFiles] = useState<Awaited<ReturnType<typeof api.projectNotes>>>();
  const [error,setError] = useState('');
  return <details className="project-notes" onToggle={e => {
    if (!e.currentTarget.open) return;
    setError('');
    void api.projectNotes(folder).then(setFiles,e => setError(e.message));
  }}>
    <summary>AIへの指示・記録</summary>
    <p>接続DB　{db ?? 'なし'}</p>
    {error || (files ? files.length ? files.map(f => <details key={f.name}>
      <summary>{f.name}{f.truncated && '（先頭64KB）'}</summary><pre>{f.text}</pre>
    </details>) : '指示ファイルはありません' : '読み込み中…')}
  </details>;
}

export function ProjectSettings({ folder: f, index, count, compact, leave }: { folder: FolderEntry; index: number; count: number; compact?: boolean; leave?: () => void }) {
  const machineName = useStore((s) => s.info?.machines?.find((m) => m.id === f.machine)?.name);
  return (
    <>
      <span style={{ display: 'flex', alignItems: 'center', gap: 6, color: AGENT_COLOR[f.agent], fontSize: 13 }}>
        <AgentIcon agent={f.agent} /> {AGENT_LABEL[f.agent]}
        {/* 並び順（一覧の順。全端末で共有する） */}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
          <button className="btn btn-icon-sm" aria-label={`${f.name} を上へ`} data-hover="上へ" disabled={index === 0} onClick={() => moveProject(f, index - 1)}>
            ↑
          </button>
          <button className="btn btn-icon-sm" aria-label={`${f.name} を下へ`} data-hover="下へ" disabled={index === count - 1} onClick={() => moveProject(f, index + 1)}>
            ↓
          </button>
        </span>
      </span>
      <span className="mono" style={{ fontSize: 12 }}>
        {f.machine ? `${machineName ?? f.machine}: ` : ''}
        {f.path}
      </span>
      <span className="muted" style={{ display: 'block', fontSize: 12 }}>
        {compact ? '既定' : '既定の権限モード'}: {MODE_LABEL[workspaceDefault(f)]} ·{' '}
        {f.allowFullAuto && !f.workspace?.length ? <span style={{ color: 'var(--attention)' }}>「すべて自動」を許可</span> : '「すべて自動」は不可'}
      </span>
      {leave && <ProjectDb folder={f} leave={leave} />}
      <ColorPalette name={f.name} value={f.color} onChange={(c) => setProjectColor(f, c)} />
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, marginTop: 8 }}>
        <input type="checkbox" checked={f.hidden === true} onChange={(e) => void setProjectHidden(f, e.target.checked)} />
        一覧で非表示にする
      </label>
      {!f.archived && <ScopeEditor key={JSON.stringify([f.path, f.agent, f.scope])} folder={f} />}
      {!f.archived && <ProjectNotes key={f.agent+f.path} folder={f} />}
      {!f.archived && <WorkspaceEditor folder={f} />}
      {!f.archived && <ProjectOperations key={JSON.stringify([f.path,f.machine,f.agent])} folder={f} />}
      <TagsEditor folder={f} />
      <ViewerUrlEditor folder={f} />
    </>
  );
}
