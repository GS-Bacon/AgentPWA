import { useEffect, useState } from 'react';
import type { FolderEntry, SessionSummary } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { setDraftText } from '../lib/drafts.ts';
import { AGENT_LABEL } from '../lib/format.ts';
import { t } from '../lib/lang.ts';
import { suggestProject, type ScopeRequest } from '../lib/projectScope.ts';
import { openSession, showToast, useStore } from '../lib/store.ts';
import { startSessionIn } from './NewSession.tsx';

const keyOf = (f: FolderEntry) => JSON.stringify([f.agent, f.path]);

export function ScopeCheck({ session, request }: {session: SessionSummary; request: ScopeRequest}) {
  const folders = useStore(s => s.info?.folders);
  const [scopes, setScopes] = useState<Map<string, string>>();
  const [choice, setChoice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  const targets = (folders ?? []).filter(f => !f.archived && !f.hidden && (f.path !== session.cwd || f.agent !== session.agent));
  useEffect(() => {
    let active = true;
    const pending = targets.filter(f => !f.scope);
    const found = new Map<string, string>();
    // 多数のプロジェクトを持つ端末でも同時接続を増やさない。
    async function collect() {
      while (active && pending.length) {
        const f = pending.shift()!;
        try { found.set(keyOf(f), (await api.projectScope(f)).scope); }
        catch { /* 未接続のマシンは名前だけで候補にする。 */ }
      }
    }
    void Promise.all([collect(), collect(), collect()]).then(() => { if (active) setScopes(found); });
    return () => { active = false; };
  }, [folders, session.cwd, session.agent]);
  if (closed) return null;
  const suggested = suggestProject(targets.map(f => ({ ...f, scope: f.scope ?? scopes?.get(keyOf(f)) })), session.agent, request);
  const selected = choice ?? (suggested ? keyOf(suggested) : '');
  const target = targets.find(f => keyOf(f) === selected);
  const act = async (decision: 'move' | 'stay' | 'cancel') => {
    setBusy(true);
    try {
      if (decision === 'stay') {
        await api.action(session.id, {type: 'send', text: t('直前の依頼に限り、このプロジェクトで続けてください。', 'Continue in this project for the previous request only.')});
      } else {
        if (decision === 'move') {
          if (!target) return;
          const created = await startSessionIn(target);
          if (!created) return;
          setDraftText(created.id, request.text);
          openSession(created.id);
        }
        await api.update(session.id, {scopeDismissed: request.seq});
      }
      setClosed(true);
    } catch (err) { showToast((err as Error).message); }
    finally { setBusy(false); }
  };
  return <section className="ask" aria-label={t('依頼先を確認', 'Check project')}>
    <div className="ask-head"><h3>{t('現在のプロジェクト', 'Current project')} · {session.folderName}</h3></div>
    <div className="ask-body">
      {targets.length > 0 && <>
        <select className="select" aria-label={t('切り替え先', 'Destination')} disabled={busy}
          value={target ? selected : ''} onChange={e => setChoice(e.target.value)} style={{ maxWidth: '100%', minWidth: 0 }}>
          <option value="">{t('プロジェクトを選択', 'Select a project')}</option>
          {targets.map(f => <option key={keyOf(f)} value={keyOf(f)}>
            {suggested && keyOf(f) === keyOf(suggested) ? t('推奨 · ', 'Suggested · ') : ''}
            {f.name} · {AGENT_LABEL[f.agent]}{f.machine ? ' · ' + f.machine : ''}
          </option>)}
        </select>
        <small>{t('新しい会話に依頼文だけを下書きで移します。', 'Only the request text is copied as a draft.')}
          {request.files && t(' 添付は送り直してください。', ' Reattach files before sending.')}</small>
      </>}
      <div className="ask-actions">
        {targets.length > 0 && <button className="btn btn-sm btn-primary" disabled={busy || !target} onClick={() => void act('move')}>
          {t('新しい会話で開く', 'Open new session')}</button>}
        <button className="btn btn-sm" disabled={busy} onClick={() => void act('stay')}>{t('ここで続ける', 'Continue here')}</button>
        <button className="btn btn-sm" disabled={busy} onClick={() => void act('cancel')}>{t('キャンセル', 'Cancel')}</button>
      </div>
    </div>
  </section>;
}
