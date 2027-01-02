import { DelegationButton } from './Delegations.tsx';
import { t } from '../lib/lang.ts';
import { Textarea } from './Textarea.tsx';
import { autoScrollbar } from '../lib/autoScrollbar.ts';
import { deleteProject, restoreProject, toggleArchive } from '../lib/projectActions.ts';
// 設定（Hub の状態、認証、プロジェクト、表示）
import { useEffect, useId, useState } from 'react';
import type { NoticeRules } from '@agentpwa/hub/api';
import { disablePush, enablePush, pushState, testPush, type PushState } from '../lib/push.ts';
import { enableSystemNotify, NOTICE_KINDS, NOTICE_LABEL, setNotifyPrefs, showSystemNotice, systemNotifyState, useNotifyPrefs, type SystemNotifyState } from '../lib/notify.ts';
import { isAcpKind, AGENT_KINDS, EFFORT_LEVELS, type AgentKind, type EffortLevel } from '@agentpwa/shared';
import type { LocalRunnerStatus, MachineOsName, MachineStatus, NoticeKind } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { formatBytes } from '../lib/attachments.ts';
import { traffic, observesHttp, resetTraffic, preference, type Preference } from '../lib/traffic.ts';
import { selectTraffic, askConfirm, changeAccess, setAgentDefaults, showInfo, showToast, useStore } from '../lib/store.ts';
import { EFFORT_LABEL, effortChoices, knownDefault, modelChoices, modelLabel, resolvedModelLabel } from '../lib/models.ts';
import { useModelList } from '../lib/modelList.ts';
import { resetLayout } from '../lib/layout.ts';
import { agentLabel, elapsed } from '../lib/format.ts';
import { useNow } from './Requests.tsx';
import { PhoneConnect } from './PhoneConnect.tsx';
import { Search } from './Search.tsx';
import { ProjectSettings } from './ProjectSettings.tsx';
import { UsageBars } from './common.tsx';
import { ShortcutList } from './ShortcutList.tsx';
import { IconPlus } from './Icons.tsx';
import { machineState, NewProjectForm } from './NewProject.tsx';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="form-legend">{title}</h2>
      <div style={{ borderTop: '1px solid var(--border-muted)' }}>{children}</div>
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="settings-row">
      <span className="muted settings-label">{label}</span>
      <span className="settings-value">{children}</span>
    </div>
  );
}

function TrafficSection() {
  const mode = useStore(s => s.trafficMode) ?? 'normal';
  const selected = useStore(s => s.preference) ?? preference();
  const [bytes, refresh] = useState(traffic);
  useEffect(() => {
    const timer = setInterval(() => refresh(traffic()), 2000);
    return () => clearInterval(timer);
  }, []);
  const modes = {
    auto: t('自動', 'Automatic'), normal: t('通常', 'Normal'),
    saver: t('節約', 'Saver'), ultra: t('超節約', 'Ultra saver'),
  };
  const title = t('通信量', 'Data usage');
  return <Section title={title}>
    <Row label={t('この端末', 'This device')}>
      <select className="select" aria-label={title} value={selected}
        onChange={e => selectTraffic(e.target.value as Preference)}>
        {Object.entries(modes).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
      <span className="muted"> {t('適用中', 'Active')} · {modes[mode]}</span>
    </Row>
    <p style={{ margin: '8px 16px' }}>{t(
      '自動ではこのPCは通常、リモートは節約です。節約／超節約では返答を0.5秒／2秒、コマンドを5秒／15秒ごとにまとめます。承認・質問・エラー・完了はすぐに届きます。',
      'Automatic uses Normal on the host and Saver remotely. Saver / Ultra batch replies every 0.5 / 2 seconds and commands every 5 / 15 seconds. Approvals, questions, errors and completion arrive immediately.')}</p>
    <Row label={t('受信', 'Received')}>
      {formatBytes(bytes.wsIn + bytes.httpIn)} · WS {formatBytes(bytes.wsIn)} / HTTP {observesHttp ? formatBytes(bytes.httpIn) : '—'}
    </Row>
    <Row label={t('送信', 'Sent')}>
      {formatBytes(bytes.wsOut + bytes.httpOut)} · WS {formatBytes(bytes.wsOut)} / HTTP {formatBytes(bytes.httpOut)}
    </Row>
    <div style={{ padding: '8px 16px' }}>
      <p className="muted">{t('このタブでの概算です。WebSocket本文、同じサイトのHTTP受信本文（圧縮後）、主要APIの送信本文を集計します。ヘッダーや暗号化の分は含みません。',
        'Estimates for this tab include WebSocket payloads, same-origin HTTP response bodies after compression and main API request bodies. Headers and encryption overhead are excluded.')}</p>
      <button className="btn" onClick={() => { resetTraffic(); refresh(traffic()); }}>{t('計測をリセット', 'Reset counters')}</button>
    </div>
  </Section>;
}

/**
 * アクセスの許可（設定ファイルの allowedUsers）。
 * 許可されていない Tailscale ユーザーが開こうとすると「許可待ち」に出るので、ここで許可する。
 */
function AccessSection() {
  const info = useStore((s) => s.info);
  const access = info?.access;
  if (!access) return null;
  const isSelf = (u: string) => !!info?.user && info.user.toLowerCase() === u.toLowerCase();
  const revoke = async (login: string) => {
    const ok = await askConfirm({
      title: 'アクセスの許可を取り消しますか？',
      body: [`${login} は、この Hub を開けなくなります。`],
      confirmLabel: '取り消す',
      danger: true,
    });
    if (ok) await changeAccess('revoke', login);
  };
  return (
    <Section title="アクセス">
      <p style={{padding: '8px 16px'}}>{access.personalOnly ? '本人限定。PC と同じ Tailscale アカウントで開いてください。' : '従来の許可設定です。本人だけを許可した状態で、Hub が動く PC のローカル画面から本人限定に切り替えられます。'}</p>
      {!access.personalOnly && !info?.user && access.allowedUsers.length === 1 && (
        <Row label={t('個人利用', 'Personal access')}>
          <button className="btn btn-sm" onClick={async () => {
            const login = access.allowedUsers[0];
            if (await askConfirm({
              title: t('本人限定に切り替えますか？', 'Restrict access to the owner?'),
              body: [login, t('この PC の Tailscale 本人と照合します。切り替え後は他のアカウントを追加できません。', 'The account must match this PC. You will no longer be able to add other users.')],
              confirmLabel: t('本人限定にする', 'Restrict access'),
            })) await changeAccess('personal', login);
          }}>{t('本人限定にする', 'Restrict access')}</button>
        </Row>
      )}
      {access.pending.map((p) => (
        <Row key={p.login} label="許可待ち">
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ minWidth: 0 }}>
              <span className="mono" style={{ fontSize: 13 }}>{p.login}</span>
              <span className="muted" style={{ display: 'block', fontSize: 12 }}>
                {p.name ? `${p.name} · ` : ''}
                {elapsed(p.lastSeen)}前に開こうとしました
              </span>
            </span>
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <button className="btn btn-sm btn-primary" onClick={() => void changeAccess('allow', p.login)}>
                {t("許可", "Allow")}
              </button>
              <button className="btn btn-sm" onClick={() => void changeAccess('dismiss', p.login)}>
                無視
              </button>
            </span>
          </span>
        </Row>
      ))}
      {access.allowedUsers.map((u) => (
        <Row key={u} label="許可済み">
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="mono" style={{ fontSize: 13, minWidth: 0 }}>
              {u}
              {isSelf(u) && <span className="muted">（この端末）</span>}
            </span>
            {!isSelf(u) && (
              <button className="btn btn-sm btn-danger" style={{ marginLeft: 'auto' }} onClick={() => void revoke(u)}>
                取り消す
              </button>
            )}
          </span>
        </Row>
      ))}
      <p className="muted" style={{ padding: '10px 16px', fontSize: 12 }}>
        {access.allowedUsers.length === 0 ? 'まだ誰も許可されていません。' : ''}
        tailscale serve 経由で開けるのは、ここで許可した Tailscale ユーザーだけです。許可されていないユーザーが開こうとすると「許可待ち」に出ます（Hub を再起動すると消えます）。許可したユーザーは、この Hub を通じてこのPCで AI を動かせます。このPCのブラウザ（127.0.0.1）からは、許可なしで開けます。
      </p>
    </Section>
  );
}

/**
 * AI ごとの既定のモデルとエフォート（設定ファイルの agentDefaults。全端末で共有）。
 * 新しいセッションは、モデル・エフォートを選ばなければこれで始まる。「CLI の既定」は指定しない（CLI の設定に任せる）
 */
function AgentDefaultsEditor({ agent }: { agent: AgentKind }) {
  const cur = useStore((s) => s.info?.agentDefaults?.[agent]) ?? {};
  const known = knownDefault(agent);
  const list = useModelList(agent);
  const models = modelChoices(agent, list).filter((m) => m.value !== '');
  // 選んだ既定のモデル（CLI の既定なら、分かっていればその正式名）が対応するエフォート。いま選んでいるものは残す
  const supported = effortChoices(agent, cur.model || known.model, list);
  const efforts = cur.effort && !supported.includes(cur.effort) ? EFFORT_LEVELS.filter((e) => e === cur.effort || supported.includes(e)) : supported;
  // 一覧にないモデル（設定ファイルに正式名を直接書いたときなど）も選択中として出す
  const items = cur.model && !models.some((m) => m.value === cur.model) ? [...models, { value: cur.model, label: modelLabel(agent, cur.model) }] : models;
  const id = `defaults-${agent}`;
  return (
    <span style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, marginTop: 8, maxWidth: 420 }}>
      <label className="muted" style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }} htmlFor={`${id}-model`}>
        既定のモデル
        <select id={`${id}-model`} className="select" value={cur.model ?? ''} onChange={(e) => void setAgentDefaults(agent, { model: e.target.value || null })}>
          <option value="">{known.model ? `CLI の既定（${resolvedModelLabel(known.model)}）` : 'CLI の既定'}</option>
          {items.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <label className="muted" style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }} htmlFor={`${id}-effort`}>
        既定のエフォート
        <select
          id={`${id}-effort`}
          className="select"
          value={cur.effort ?? ''}
          onChange={(e) => void setAgentDefaults(agent, { effort: (e.target.value || null) as EffortLevel | null })}
        >
          <option value="">CLI の既定</option>
          {efforts.map((e) => (
            <option key={e} value={e}>
              {EFFORT_LABEL[e]}
            </option>
          ))}
        </select>
      </label>
      {agent === 'claude' && (
        <span style={{ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 2 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={cur.chrome === true} onChange={(e) => void setAgentDefaults(agent, { chrome: e.target.checked })} />
            Claude in Chrome を使う
          </label>
          <span className="muted" style={{ fontSize: 12 }}>
            このPCの Chrome の拡張「Claude in Chrome」につなぎます（CLI の --chrome）。変えたあとに起動するセッションから効きます。動いているセッションは、20 分使わずに止まるか、Hub を再起動したあとの次の送信から。
          </span>
        </span>
      )}
    </span>
  );
}

interface MachineDraft {
  /** 変えるときは元の id（id は変えられない） */
  editing?: string;
  id: string;
  name: string;
  host: string;
  os: MachineOsName;
  roots: string;
  claudePath: string;
  codexPath: string;
}

const EMPTY_MACHINE: MachineDraft = { id: '', name: '', host: '', os: 'linux', roots: '', claudePath: '', codexPath: '' };

/**
 * このPCの Runner の接続状態（設定ファイルの localRunner が true のときだけ出す。docs/architecture.md の 6.4）。
 * つながらない間は CLI を直接起動しているので、Runner を通しているつもりで気づかないことが無いよう、はっきり出す
 */
function LocalRunnerLine({ status }: { status: LocalRunnerStatus }) {
  if (status.state === 'ready') {
    return (
      <span className="muted" style={{ display: 'block', fontSize: 12 }}>
        Runner: <span className="st-running">{t("● 接続中", "● Connected")}</span>
        {status.runnerVersion ? ` · Runner ${status.runnerVersion}` : ''}
      </span>
    );
  }
  return (
    <span style={{ display: 'block', fontSize: 12 }}>
      <span className="muted">Runner: </span>
      <span className="st-error">● つながっていない（直接起動中）</span>
      {status.since ? <span className="muted"> · {new Date(status.since).toLocaleString()} から</span> : null}
      {status.error && (
        <span className="mono" style={{ display: 'block', color: 'var(--danger)', whiteSpace: 'pre-wrap' }}>
          {status.error}
        </span>
      )}
      <span className="muted" style={{ display: 'block' }}>
        設定は localRunner: true です。Runner（agentpwa-runner serve）が動いているか、ログオン時のタスクを確かめてください
      </span>
    </span>
  );
}

/**
 * SSH でつなぐマシン（設定ファイルの machines。docs/architecture.md の 6.2、6.4）。
 * 追加・変更・削除と、接続状態の表示。つなぐ前に、そのマシンに Runner を入れ、このPCから鍵で ssh できるようにしておく
 */
function MachinesSection() {
  const info = useStore((s) => s.info);
  const machines = info?.machines ?? [];
  const [draft, setDraft] = useState<MachineDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<MachineDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const m = await api.saveMachine({
        id: draft.id.trim(),
        name: draft.name.trim() || undefined,
        host: draft.host.trim(),
        os: draft.os,
        roots: draft.roots
          .split('\n')
          .map((r) => r.trim())
          .filter(Boolean),
        claudePath: draft.claudePath.trim() || undefined,
        codexPath: draft.codexPath.trim() || undefined,
      });
      showInfo(`マシン「${m.name}」を${draft.editing ? '変えました' : '足しました'}`);
      setDraft(null);
    } catch (e) {
      showToast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (m: MachineStatus) => {
    const ok = await askConfirm({
      title: `マシン「${m.name}」を外しますか？`,
      body: ['設定ファイルの machines から外します。そのマシンのフォルダやファイルは消しません。', 'そのマシンのプロジェクトが残っていると外せません。'],
      confirmLabel: '外す',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteMachine(m.id);
      showInfo(`マシン「${m.name}」を外しました`);
    } catch (e) {
      showToast((e as Error).message);
    }
  };
  return (
    <Section title={t("マシン", "Machine")}>
      <Row label={t("このPC", "This PC")}>
        <span className="st-running">{t("● オンライン", "● Online")}</span> <span className="muted" style={{ fontSize: 12 }}>{info?.machine}</span>
        {info?.localRunner && <LocalRunnerLine status={info.localRunner} />}
      </Row>
      {machines.map((m) => {
        const st = machineState(m);
        return (
          <Row key={m.id} label={m.name}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className={st.cls.replace(/^st /, '')}>{st.label}</span>
              <span className="mono muted" style={{ fontSize: 12 }}>
                {m.host} · {m.os}
                {m.runnerVersion ? ` · Runner ${m.runnerVersion}` : ''}
              </span>
              <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    setDraft({ editing: m.id, id: m.id, name: m.name, host: m.host, os: m.os, roots: m.roots.join('\n'), claudePath: '', codexPath: '' })
                  }
                >
                  変更
                </button>
                <button className="btn btn-sm btn-danger" onClick={() => void remove(m)}>
                  外す
                </button>
              </span>
            </span>
            {m.error && (
              <span className="mono" style={{ display: 'block', fontSize: 12, color: 'var(--danger)', whiteSpace: 'pre-wrap' }}>
                {m.error}
              </span>
            )}
            <span className="muted" style={{ display: 'block', fontSize: 12 }}>
              使える AI: {m.agents.length ? m.agents.map((a) => agentLabel(a)).join('・') : 'なし'} · ルートフォルダ:{' '}
              {m.roots.length ? <span className="mono">{m.roots.join(' / ')}</span> : '未設定（画面からプロジェクトを作れません）'}
            </span>
          </Row>
        );
      })}
      {draft ? (
        <div onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (!busy) setDraft(null);
          }
        }} style={{ padding: '12px 16px', borderBottom: '1px solid var(--border-muted)', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
          <label className="field">
            ID（英数字と - _）
            <input className="input mono" value={draft.id} disabled={!!draft.editing} placeholder="例: ubuntu" onChange={(e) => set({ id: e.target.value })} />
          </label>
          <label className="field">
            表示名
            <input className="input" value={draft.name} placeholder={draft.id || '例: 開発用 Ubuntu'} onChange={(e) => set({ name: e.target.value })} />
          </label>
          <label className="field">
            SSH の Host 名（~/.ssh/config）
            <input className="input mono" value={draft.host} autoCapitalize="off" placeholder="例: ubuntu" onChange={(e) => set({ host: e.target.value })} />
          </label>
          <label className="field">
            OS
            <select className="select" value={draft.os} onChange={(e) => set({ os: e.target.value as MachineOsName })}>
              <option value="linux">Linux</option>
              <option value="macos">macOS</option>
              <option value="windows">Windows</option>
            </select>
          </label>
          <label className="field" style={{ gridColumn: '1 / -1' }}>
            ルートフォルダ（そのマシンの絶対パス。1行に1つ。この下にだけプロジェクトを作れます）
            <Textarea className="input mono" rows={2} value={draft.roots} placeholder={draft.os === 'windows' ? 'C:\\Users\\you\\work' : '/home/you/work'} onChange={(e) => set({ roots: e.target.value })} />
          </label>
          <label className="field" style={{ gridColumn: '1 / -1' }}>
            claude CLI の場所（省略時は Runner が探します）
            <input className="input mono" value={draft.claudePath} autoCapitalize="off" placeholder="例: /home/you/.local/bin/claude" onChange={(e) => set({ claudePath: e.target.value })} />
          </label>
          <label className="field" style={{ gridColumn: '1 / -1' }}>
            codex CLI の場所（省略時は Runner が探します。nvm で入れたものも見つかります）
            <input className="input mono" value={draft.codexPath} autoCapitalize="off" placeholder="例: /home/you/.nvm/versions/node/v22/bin/codex" onChange={(e) => set({ codexPath: e.target.value })} />
          </label>
          <span className="edit-actions" style={{ gridColumn: '1 / -1' }}>
            <button className="btn" disabled={busy} onClick={() => setDraft(null)}>キャンセル</button>
            <button className="btn btn-primary" disabled={busy || !draft.id.trim() || !draft.host.trim()} onClick={() => void save()}>
              {busy ? '保存中…' : draft.editing ? '保存' : 'マシンを追加'}
            </button>
          </span>
        </div>
      ) : (
        <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--border-muted)' }}>
          <button className="btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} onClick={() => setDraft({ ...EMPTY_MACHINE })}>
            <IconPlus size={14} /> マシンを追加
          </button>
        </div>
      )}
      <details className="settings-help">
        <summary>SSH 接続の準備</summary>
        SSH でつないだマシンでは、CLI がそのマシンで動きます（Codex は、Codex の Driver が対応している版のときだけ）。つなぐ前に、そのマシンに Node.js と Runner（packages/runner）を入れて常駐させ、claude にログインしておき、このPCから鍵だけで ssh
        できるようにしてください（初めてのホストは、ターミナルで一度 ssh してホスト鍵を登録します）。回線が切れても CLI は止まらず、つなぎ直すと続きから届きます。
      </details>
    </Section>
  );
}

/** fullscreen: iPhone では「新しいプロジェクト」を全画面で開く */
/** 種類のチェックボックス（許可待ち・質問・完了・エラー・Todo） */
function KindChecks({ value, onChange, disabled }: { value: NoticeKind[]; onChange: (v: NoticeKind[]) => void; disabled?: boolean }) {
  return (
    <span style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px' }}>
      {NOTICE_KINDS.map((k) => (
        <label key={k} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <input
            type="checkbox"
            disabled={disabled}
            checked={value.includes(k)}
            onChange={(e) => onChange(NOTICE_KINDS.filter((x) => (x === k ? e.target.checked : value.includes(x))))}
          />
          {NOTICE_LABEL[k]}
        </label>
      ))}
    </span>
  );
}

/**
 * 通知（docs/architecture.md の 5.3）。知らせる種類と、届け方（画面の中のトースト・ブラウザの通知・Web Push・Hub のPCの Windows の通知）。
 * Hub のPCの Windows の通知だけは Hub の設定（全端末で共有）で、ほかは端末ごと
 */
function NotificationsSection() {
  const info = useStore((s) => s.info);
  const prefs = useNotifyPrefs();
  const [state, setState] = useState<PushState | null>(null);
  const [sys, setSys] = useState<SystemNotifyState>(() => systemNotifyState());
  const [busy, setBusy] = useState(false);
  const refresh = () => {
    setSys(systemNotifyState());
    void pushState().then(setState).catch(() => setState('unsupported'));
  };
  useEffect(refresh, []);
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await fn();
      if (done) showInfo(done);
    } catch (e) {
      showToast((e as Error).message);
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const label: Record<PushState, string> = {
    unsupported: 'このブラウザは Web Push に対応していません',
    'needs-install': 'iPhone / iPad は、Safari の共有メニューから「ホーム画面に追加」した AgentPWA の中で使えます',
    denied: '通知が拒否されています（ブラウザや OS の設定で、このサイトの通知を許可してください）',
    off: 'この端末には届きません',
    on: 'この端末に届きます',
  };
  const notify = info?.notify;
  const desktop = notify?.desktop;
  const saveDesktop = (patch: { enabled?: boolean; events?: NoticeKind[] }, done?: string) =>
    run(async () => {
      await api.updateNotify({ desktop: patch });
    }, done);
  const btnRow = { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } as const;
  const note = { display: 'block', fontSize: 12, marginTop: 4 } as const;
  const rules = prefs.rules ?? {};
  const setRules = (patch: NoticeRules) => void run(() => setNotifyPrefs({rules:{...rules,...patch}}));
  const quiet = rules.quiet;
  const testSystem = () => showSystemNotice({ title: 'AgentPWA の通知の試し', body: 'ブラウザの通知が届きます', url: '/', tag: 'agentpwa-test' });
  return (
    <Section title="通知">
      <Row label="知らせる種類">
        <KindChecks value={prefs.events} onChange={(events) => void run(() => setNotifyPrefs({ events }))} />
        <span className="muted" style={note}>
          この端末の、画面の中のトースト・ブラウザの通知・Web Push に使います。見ているセッションの出来事は知らせません。
        </span>
      </Row>
      <Row label="完了通知">
        <select className="select" value={rules.batch ?? 0} onChange={e => setRules({batch:Number(e.target.value)})}>
          <option value={0}>すぐ通知</option>
          {[5,15,30].map(n => <option key={n} value={n}>{n}分ごとにまとめる</option>)}
        </select>
      </Row>
      <Row label="確認待ち">
        <select className="select" value={rules.repeat ?? 0} onChange={e => setRules({repeat:Number(e.target.value)})}>
          <option value={0}>再通知しない</option>
          {[15,30,60].map(n => <option key={n} value={n}>{n}分後に一度だけ再通知</option>)}
        </select>
        <span className="muted" style={note}>他の端末で回答済みなら再通知しません。</span>
      </Row>
      <Row label="おやすみ時間">
        <label><input type="checkbox" checked={!!quiet} onChange={e => setRules({quiet:e.target.checked ? {
          start:'22:00',end:'07:00',bypass:false,zone:Intl.DateTimeFormat().resolvedOptions().timeZone
        } : undefined})}/>有効</label>
        {quiet && <div style={btnRow}>
          <input type="time" className="input" aria-label="開始" value={quiet.start} onChange={e => { if(e.target.value) setRules({quiet:{...quiet,start:e.target.value}}); }}/>
          <input type="time" className="input" aria-label="終了" value={quiet.end} onChange={e => { if(e.target.value) setRules({quiet:{...quiet,end:e.target.value}}); }}/>
          <label><input type="checkbox" checked={quiet.bypass} onChange={e => setRules({quiet:{...quiet,bypass:e.target.checked}})}/>許可待ちと質問は通知する</label>
        </div>}
      </Row>
      <Row label="プロジェクト別">
        <details><summary>この端末での通知を変更</summary>
          {info?.folders.filter(f => !f.archived).map(f => {
            const k = f.agent + ':' + f.path;
            return <label className="session-choice" key={k}><span className="ellipsis" data-hover={f.path}>{f.name}（{f.agent}）</span>
              <select className="select" value={rules.projects?.[k] ?? ''} onChange={e => {
                const projects = {...rules.projects};
                if (e.target.value) projects[k] = e.target.value as 'off'|'important';
                else delete projects[k];
                setRules({projects});
              }}>
                <option value="">端末設定に従う</option>
                <option value="important">許可・質問・エラーのみ</option>
                <option value="off">通知しない</option>
              </select>
            </label>;
          })}
        </details>
      </Row>
      <Row label="画面の中">
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <input type="checkbox" checked={prefs.inApp} onChange={(e) => void setNotifyPrefs({ inApp: e.target.checked })} />
          画面を見ているとき、画面の上にトーストを出す
        </label>
        <span className="muted" style={note}>
          ほかのセッションで許可や回答が必要なとき、または返答が終わったときに表示します。押すとそのセッションが開きます。オフにすると、Web Push に登録した端末では、画面を見ている間も Web Push で届きます。
        </span>
      </Row>
      <Row label="ブラウザの通知">
        {sys === 'unsupported' ? (
          <span className="muted">このブラウザは通知に対応していません</span>
        ) : sys === 'denied' ? (
          <span className="st-error">通知が拒否されています（ブラウザや OS の設定で、このサイトの通知を許可してください）</span>
        ) : prefs.system && sys === 'granted' ? (
          <>
            <span className="st-running">画面を開いている間、OS の通知で知らせます</span>
            <span style={btnRow}>
              <button className="btn" disabled={busy} onClick={() => void run(testSystem, '試しの通知を出しました')}>
                試しに出す
              </button>
              <button className="btn" disabled={busy} onClick={() => void run(() => setNotifyPrefs({ system: false }), 'ブラウザの通知をやめました')}>
                通知をオフにする
              </button>
            </span>
          </>
        ) : (
          <>
            <span>使っていません</span>
            <span style={btnRow}>
              <button className="btn" disabled={busy} onClick={() => void run(enableSystemNotify, 'ブラウザの通知を使うようにしました')}>
                ブラウザの通知を使う
              </button>
            </span>
          </>
        )}
        <span className="muted" style={note}>
          画面を開いたまま別のウィンドウを見ているときに、Windows のトーストや macOS の通知で知らせます。Web Push の登録は要りません（その代わり、画面を閉じると届きません）。Web Push に登録した端末では、Web Push で届きます。
        </span>
      </Row>
      <Row label="Web Push">
        <span className={state === 'on' ? 'st-running' : undefined}>{state ? label[state] : '確かめています…'}</span>
        <span style={btnRow}>
          {state === 'off' && (
            <button className="btn btn-primary" disabled={busy} onClick={() => void run(() => enablePush(prefs.events,prefs.rules), '通知を受けるようにしました')}>
              通知を受ける
            </button>
          )}
          {state === 'on' && (
            <>
              <button className="btn" disabled={busy} onClick={() => void run(testPush, '試しの通知を送りました')}>
                試しに送る
              </button>
              <button className="btn" disabled={busy} onClick={() => void run(disablePush, '通知をやめました')}>
                通知をオフにする
              </button>
            </>
          )}
        </span>
        <span className="muted" style={note}>
          画面を閉じていても届きます（パソコンはブラウザが動いている間。iPhone / iPad はホーム画面の AgentPWA）。押すとそのセッションや Todo を開きます。登録は端末ごとです。
        </span>
      </Row>
      {notify?.desktopAvailable && desktop && (
        <Row label="Hub のPC">
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <input
              type="checkbox"
              disabled={busy}
              checked={desktop.enabled}
              onChange={(e) => void saveDesktop({ enabled: e.target.checked }, e.target.checked ? 'Hub のPCに Windows の通知を出すようにしました' : 'Hub のPCの Windows の通知をやめました')}
            />
            Hub のPC（{info?.machine}）に Windows の通知を出す
          </label>
          {desktop.enabled && (
            <>
              <span style={{ display: 'block', marginTop: 8 }}>
                <KindChecks value={desktop.events} disabled={busy} onChange={(events) => void saveDesktop({ events })} />
              </span>
              <span style={btnRow}>
                <button className="btn" disabled={busy} onClick={() => void run(() => api.testDesktopNotify(), '試しの通知を出しました')}>
                  試しに出す
                </button>
              </span>
            </>
          )}
          <span className="muted" style={note}>
            Hub が直接 Windows のトーストを出します。ブラウザを開いていなくても届き、押すと既定のブラウザで AgentPWA を開きます。このPCで AgentPWA の画面を見ている間は出しません。設定は全端末で共通です（設定ファイルの desktopNotify）。
          </span>
        </Row>
      )}
    </Section>
  );
}

/** キーボードショートカット（iPad / Web。端末ごと。一覧は Alt+/ でも開ける） */
function ShortcutsSection() {
  return (
    <Section title="キーボードショートカット">
      <ShortcutList />
    </Section>
  );
}

export type SettingsTab = 'general' | 'projects' | 'keys' | 'notifications' | 'connection';

interface SettingsProps {
  fullscreen?: boolean;
  leave?: () => void;
  activeTab?: SettingsTab;
  onTabChange?: (tab: SettingsTab) => void;
}

export function Settings({ fullscreen, leave = () => {}, activeTab, onTabChange }: SettingsProps = {}) {
  const id = useId();
  const [localTab, setLocalTab] = useState<SettingsTab>('general');
  const current = activeTab ?? localTab;
  const select = onTabChange ?? setLocalTab;
  const info = useStore((s) => s.info);
  const connected = useStore((s) => s.connected);
  const usage = useStore((s) => s.usage);
  const now = useNow();
  const [adding, setAdding] = useState(false);
  // タブの並びと内容を一緒に定義する。iPhone にはペイン操作用のキー設定を出さない。
  const tabs: { key: SettingsTab; label: string; content: React.ReactNode }[] = [
    {
      key: 'general', label: t("一般", "General"),
      content: (
        <>
          <p className="settings-help">色や表示の切り替えはすぐに反映されます。入力内容は「保存」または「追加」で確定します。</p>
          <Search leave={leave} />
          <DelegationButton />
          <Section title="Hub">
            <Row label={t("スマホ", "Phone")}><PhoneConnect /></Row>
            <Row label={t("接続", "Connection")}>{connected ? <span className="st-running">{t("● 接続中", "● Connected")}</span> : <span className="st-error">{t("● 切断", "● Disconnected")}</span>}</Row>
            <Row label={t("マシン", "Machine")}>{info?.machine ?? '—'}</Row>
            <Row label={t("ユーザー", "User")}>{info?.user ?? t("このPCから直接", "Local connection")}</Row>
            <Row label={t("設定ファイル", "Configuration file")}>
              <span className="mono" style={{ fontSize: 12 }}>{info?.configPath ?? '—'}</span>
            </Row>
          </Section>
          <Section title={t("AI の利用枠", "AI usage limits")}>
            {AGENT_KINDS.map(a => (
              <Row key={a} label={agentLabel(a)}>
                {usage[a].length ? <UsageBars usage={usage[a]} now={now} /> : '未取得'}
              </Row>
            ))}
          </Section>
          <Section title="エージェント">
            {(info ? Object.keys(info.agents) as AgentKind[] : AGENT_KINDS).map((a) => {
              const ag = info?.agents[a];
              return (
                <Row key={a} label={agentLabel(a)}>
                  <span className={ag?.auth.ok ? 'st-running' : 'st-error'}>● {ag?.auth.ok ? t("利用できます", "Available") : t("利用できません", "Unavailable")}</span>
                  <span className="muted" style={{ display: 'block', fontSize: 12 }}>
                    {ag?.fake ? '表示確認用のフェイク Driver · ' : ''}
                    {ag?.auth.version ? `v${ag.auth.version} · ` : ''}
                    {ag?.auth.detail}
                  </span>
                  {!isAcpKind(a) && <AgentDefaultsEditor agent={a} />}
                </Row>
              );
            })}
            {info?.acpPresets && <AddAcp names={info.acpPresets.filter(name => !info.agents[`acp-${name}`])} />}
          </Section>
          {!fullscreen && <Section title="表示">
            <div style={{ padding: '10px 16px' }}>
              <button
                className="btn"
                onClick={() => {
                  void askConfirm({
                    title: 'ペインの並びを初期化しますか？',
                    body: ['この端末のペインの並びを初期状態に戻し、画面を読み直します。'],
                    confirmLabel: '初期化',
                  }).then((ok) => {
                    if (!ok) return;
                    resetLayout();
                    location.reload();
                  });
                }}
              >
                ペインの並びを初期化
              </button>
            </div>
          </Section>}
        </>
      ),
    },
    {
      key: 'projects', label: t("プロジェクト", "Projects"),
      content: (
        <Section title={t("プロジェクト", "Projects")}>
          <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--border-muted)' }}>
            <button className="btn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} onClick={() => setAdding(true)}>
              <IconPlus size={14} /> {t("新しいプロジェクト", "New project")}
            </button>
          </div>
          {(info?.folders ?? []).map((f, i, all) => (
            <Row key={`${f.agent}:${f.path}`} label={f.name}>
              <ProjectSettings folder={f} index={i} count={all.length} leave={f.archived ? undefined : leave} />
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                <button className="btn tap-44" onClick={() => void toggleArchive(f)}>{f.archived ? 'アーカイブを解除' : 'アーカイブ'}</button>
                <button className="btn btn-danger tap-44" onClick={() => void deleteProject(f)}>プロジェクトを削除</button>
              </div>
            </Row>
          ))}
          {!!info?.projectTrash?.length && <h3 style={{ padding: '10px 16px', fontSize: 14 }}>プロジェクトのごみ箱</h3>}
          {info?.projectTrash?.map((e) => (
            <Row key={e.id} label={e.machine ?? 'このPC'}>
              <span className="mono" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{e.path}</span>
              <div className="muted">{new Date(e.deletedAt).toLocaleString()}</div>
              <button className="btn tap-44" onClick={() => void restoreProject(e)}>元の場所に復元</button>
            </Row>
          ))}
          <details className="settings-help">
            <summary>プロジェクトの作成・並べ替え・非表示について</summary>
            <p>作成できるルートフォルダ（projectRoots）は <span className="mono">{info?.projectRoots.join(' / ') || '未設定'}</span> です。</p>
            <p>並び順は全端末で共有します。上下のボタンか、PC・iPad の一覧でドラッグして変更できます。</p>
            <p>非表示でも会話は残ります。対応待ち・作業中の会話と検索結果には表示します。</p>
            <p>「# の候補」は入力欄で # を打つと表示されます。プロジェクトの AI にも変更を依頼できます。</p>
            <p>アーカイブすると会話は閲覧専用になります。削除したフォルダは上のごみ箱から復元できます。</p>
          </details>
        </Section>
      ),
    },
    { key: 'keys', label: t("キー設定", "Shortcuts"), content: <ShortcutsSection /> },
    { key: 'notifications', label: t("通知", "Notifications"), content: <NotificationsSection /> },
    { key: 'connection', label: t("接続", "Connection"), content: <><TrafficSection /><AccessSection /><MachinesSection /></> },
  ];
  const visible = tabs.filter((tab) => !fullscreen || tab.key !== 'keys');
  return (
    <>
      <div className="settings-tabs" role="tablist" aria-label="設定の分類">
        {visible.map(({ key, label }, index) => (
          <button
            key={key}
            role="tab"
            id={`${id}-tab-${key}`}
            aria-controls={`${id}-panel-${key}`}
            aria-selected={current === key}
            tabIndex={current === key ? 0 : -1}
            onClick={() => select(key)}
            onKeyDown={(e) => {
              const n = visible.length;
              const to = e.key === 'ArrowRight' ? (index + 1) % n : e.key === 'ArrowLeft' ? (index + n - 1) % n
                : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
              if (to < 0) return;
              e.preventDefault();
              select(visible[to].key);
              document.getElementById(`${id}-tab-${visible[to].key}`)?.focus();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {visible.map(({ key, content }) => (
        <div
          key={key}
          className="settings settings-panel"
          {...autoScrollbar}
          role="tabpanel"
          id={`${id}-panel-${key}`}
          aria-labelledby={`${id}-tab-${key}`}
          hidden={current !== key}
          tabIndex={0}
        >
          {/* 編集中のプロジェクトとマシンの入力を保つ。非表示のキー設定はキーを受け取らない。 */}
          {(current === key || key !== 'keys') && content}
        </div>
      ))}
      {adding && <NewProjectForm leave={leave} fullscreen={fullscreen} onClose={() => setAdding(false)} onCreated={() => setAdding(false)} />}
    </>
  );
}

function AddAcp({ names }: { names: string[] }) {
  const [selected, select] = useState('');
  const [busy, setBusy] = useState(false);
  const name = names.includes(selected) ? selected : names[0];
  const add = async () => {
    setBusy(true);
    try {
      await api.addAcp(name);
      showInfo(`${name} (ACP) を登録しました。プロジェクトの追加で選べます`);
    } catch (error) {
      showToast((error as Error).message);
    } finally { setBusy(false); }
  };
  return <Row label="AI を追加">
    {name && <div style={{ display: 'flex', gap: 8 }}>
      <select className="select" aria-label="ACP エージェント" value={name} onChange={e => select(e.target.value)} disabled={busy}>
        {names.map(n => <option key={n} value={n}>{n}</option>)}
      </select>
      <button className="btn" disabled={busy} onClick={() => void add()}>追加</button>
    </div>}
    <p className="muted">この PC にインストールし、ログイン済みの ACP を使います。操作の確認範囲は各 CLI の設定に従います。独自の AI は設定ファイルの acpAgents に登録できます。</p>
  </Row>;
}
