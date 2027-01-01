// 送ったメッセージ（ユーザーの発言）と、その下の操作（フォーク・巻き戻し・編集・コピー）。
// 並びと振る舞いは Claude のデスクトップアプリに合わせる:
// - 発言の下の右端に、送った時刻と操作のアイコンを出す（マウスではホバー、タッチでは長押し）
// - 編集: 発言がその場で入力欄になり、送信すると、この発言から後の会話を取り消して送り直す
// - 巻き戻し: 戻すもの（会話とコード / 会話だけ / コードだけ）を選ぶダイアログを出す。会話を戻したら発言を入力欄に戻す
// - フォーク: このターンまでの会話を引き継ぐ新しいセッションを作って開く
import { useEffect, useRef, useState } from 'react';
import { useDismiss, useLongPress } from './common.tsx';
import { Textarea } from './Textarea.tsx';
import { parsePeerMessage, splitAidbRefs, splitHandoffs, type AttachmentInfo, type PeerSession, type RewindRestore } from '@agentpwa/shared';
import type { SessionSummary } from '@agentpwa/hub/api';
import { api } from '../lib/api.ts';
import { openSession, run, setDraft, showInfo, showToast, useStore } from '../lib/store.ts';
import { elapsed } from '../lib/format.ts';
import { isActive } from '../lib/sessionActions.ts';
import { formatBytes } from '../lib/attachments.ts';
import { isSendEnter, isTouchDevice } from '../lib/keyboard.ts';
import { openRef, refIdRanges, sessionDb, useRefInfo, useRefPrefixes } from '../lib/aidbRefs.ts';
import { copyText } from './PathMarkdown.tsx';
import { IconCheck, IconCopy, IconFile, IconFork, IconPencil, IconRewind } from './Icons.tsx';
import { ChatThumbnail } from './ChatImage.tsx';
import { PeerMessage } from './PeerMessage.tsx';

export function AttachmentList({ sessionId, items }: { sessionId: string; items: AttachmentInfo[] }) {
  const images = items.flatMap(a => a.imageId ? [{
    ...a, src: `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(a.imageId)}`,
  }] : []);
  return (
    <div className="msg-attach">
      {items.map((a, i) => a.imageId ? (
        <ChatThumbnail key={a.imageId} image={images.find(image => image.imageId === a.imageId)!} images={images} />
      ) : (
        <span key={i} className="msg-attach-item" data-hover={`${a.name}（${a.mimeType}）`}>
          <IconFile size={12} />
          <span className="ellipsis">{a.name}</span>
          <span className="muted">{formatBytes(a.size)}</span>
        </span>
      ))}
    </div>
  );
}

export interface UserMessageProps {
  session: SessionSummary;
  historyKey?: string;
  messageId: string;
  text: string;
  at: string;
  attachments?: AttachmentInfo[];
  rewindable: boolean;
  /** 会話の最後の発言か（まだ終わっていないターンからはフォークできない） */
  last: boolean;
}

const RESTORE_OPTIONS: { value: RewindRestore; label: string; note: string }[] = [
  { value: 'both', label: '会話とコードを戻す', note: 'この発言から後の会話と、ファイルの変更を取り消します' },
  { value: 'conversation', label: '会話だけ戻す', note: 'ファイルはいまのまま残します' },
  { value: 'code', label: 'コードだけ戻す', note: '会話は残し、ファイルをこの発言を送る前の状態に戻します' },
];

/** 巻き戻しのダイアログ。決めたら restore、やめたら null で閉じる */
function RewindDialog({ session, text, onClose }: { session: SessionSummary; text: string; onClose: (restore: RewindRestore | null) => void }) {
  const local = useStore((s) => s.info?.machine === session.machine);
  const conversationOnly = session.agent === 'codex' && !local;
  const [restore, setRestore] = useState<RewindRestore>(conversationOnly ? 'conversation' : 'both');
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    okRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="overlay" style={{ zIndex: 70 }} onMouseDown={(e) => e.target === e.currentTarget && onClose(null)}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="rewind-title" style={{ width: 'min(460px, 100%)' }}>
        <div className="dialog-head" style={{ padding: '12px 16px' }}>
          <h2 id="rewind-title">この発言まで巻き戻す</h2>
        </div>
        <div className="dialog-body" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="rewind-quote">{text}</div>
          <div className="rewind-options" role="radiogroup" aria-label="戻すもの">
            {RESTORE_OPTIONS.filter((o) => !conversationOnly || o.value === 'conversation').map((o) => (
              <label key={o.value} className={restore === o.value ? 'rewind-option sel' : 'rewind-option'}>
                <input type="radio" name="rewind-restore" value={o.value} checked={restore === o.value} onChange={() => setRestore(o.value)} />
                <span>
                  <span className="rewind-label">{o.label}</span>
                  <span className="rewind-note">{o.note}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="muted" style={{ fontSize: 12 }}>
            {restore !== 'code' && '戻した発言は入力欄に入ります。'}
            {conversationOnly && 'SSH 先の Codex では会話だけを戻せます。'}
            {restore !== 'conversation' && (session.agent === 'codex'
              ? 'この会話で Codex が編集ツールで変更した作業フォルダ内のファイルが対象です。コマンドや子エージェントによる変更は残ります。'
              : 'コードは Claude がファイル編集のツールで変えた分だけ戻ります（コマンドで変えたファイルは戻りません）。')}
          </p>
        </div>
        <div className="dialog-foot">
          <button className="btn" onClick={() => onClose(null)}>
            キャンセル
          </button>
          <button ref={okRef} className="btn btn-primary" onClick={() => onClose(restore)}>
            巻き戻す
          </button>
        </div>
      </div>
    </div>
  );
}

/** 発言をその場で直す入力欄。送信で onSubmit、Esc かキャンセルで onCancel */
function EditBox({ initial, busy, onSubmit, onCancel }: { initial: string; busy: boolean; onSubmit: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  const isTouch = isTouchDevice();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const canSend = !!text.trim() && !busy;
  return (
    <div className="msg-edit">
      <Textarea
        autoGrow
        autoComplete="off"
        ref={ref}
        rows={1}
        value={text}
        aria-label="発言を編集"
        disabled={busy}
        style={{ fontSize: isTouch ? 16 : 14 }}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          } else if ((e.key === 'Enter' && !e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey)) || isSendEnter(e)) {
            // Enter で送信（ソフトキーボードでは改行し、末尾の改行2回で送信）。どの端末でも ⌘+Enter / Ctrl+Enter で送信
            e.preventDefault();
            if (canSend) onSubmit(text.trim());
          }
        }}
      />
      <div className="msg-edit-foot">
        <span className="muted">
          この発言から後の会話を取り消して送り直します（画面キーボードは末尾で改行2回、物理キーボードはEnter）
        </span>
        <button className="btn btn-sm" onClick={onCancel} disabled={busy}>
          キャンセル
        </button>
      </div>
    </div>
  );
}

/**
 * 文の中の Todo の番号（@ID と、@ の無い T-1S7Q など）を、そのセッションの Todo の詳細のペインで開くリンクにする。
 * db は @ID を Hub が読み方を足した DB（無ければセッションのプロジェクトの DB を先に探す）
 */
function RefText({ text, db, session }: { text: string; db: string | undefined; session: SessionSummary }) {
  const prefixes = useRefPrefixes();
  const ranges = refIdRanges(text, prefixes);
  if (ranges.length === 0) return <>{text}</>;
  const out: React.ReactNode[] = [];
  let at = 0;
  for (const r of ranges) {
    if (r.start > at) out.push(text.slice(at, r.start));
    out.push(<RefLink key={r.start} db={db} id={r.id} session={session} label={text.slice(r.start, r.end)} />);
    at = r.end;
  }
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

function RefLink({ db, id, session, label }: { db: string | undefined; id: string; session: SessionSummary; label: string }) {
  const info = useStore((s) => s.info);
  const r = useRefInfo(db ?? sessionDb(info, session), id);
  return (
    <button type="button" className="inline-ref" data-hover={r ? `${id} ${r.title}` : id} onClick={() => openRef(session.id, id, db)}>
      {label}
    </button>
  );
}

function ActionButton({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" className="msg-action" data-hover={label} aria-label={label} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}

/** iPad ではマウスと指を併用できるので、端末の種類ではなく実際の入力で操作を出す。 */
function MessageFrame({ content, children, historyKey }: { content: React.ReactNode; children: React.ReactNode; historyKey?: string }) {
  const [shown, setShown] = useState<'hover' | 'touch' | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const press = useLongPress(() => setShown('touch'));
  useDismiss(shown === 'touch', frame, () => setShown(null));

  return (
    <div ref={frame} className="msg-user-wrap" data-actions={shown ?? undefined} data-history-key={historyKey}
      onPointerEnter={e => { if (e.pointerType === 'mouse') setShown('hover'); }}
      onPointerLeave={e => { if (e.pointerType === 'mouse') setShown(null); }}>
      <div className="msg-user" {...press}
        onPointerDown={e => {
          if (e.pointerType === 'touch') setShown(null);
          if (!(e.target as Element).closest('button, a')) press.onPointerDown(e);
        }}>
        {content}
      </div>
      {children}
    </div>
  );
}

function MessageActions({ at, text, children }: { at: string; text: string; children?: React.ReactNode }) {
  const [copied, setCopied] = useState(false);
  // 時刻の表示を1分ごとに更新する
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = async () => {
    if (await copyText(text)) setCopied(true);
    else showToast('コピーできませんでした');
  };
  return (
    <div className="msg-actions">
      <span className="msg-time" data-hover={new Date(at).toLocaleString()}>
        {elapsed(at)}前
      </span>
      {children}
      <ActionButton label={copied ? 'コピーしました' : 'コピー'} onClick={() => void copy()}>
        {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
      </ActionButton>
    </div>
  );
}

export function SentMessage({ session, to, text, at }: Pick<UserMessageProps, 'session' | 'text' | 'at'> & { to: PeerSession }) {
  return (
    <PeerMessage direction="sent" peer={to} text={text}>
      <MessageFrame content={<RefText text={text} db={undefined} session={session} />}>
        <MessageActions at={at} text={text} />
      </MessageFrame>
    </PeerMessage>
  );
}

export function UserMessage({ session, historyKey, messageId, text: raw, at, attachments, rewindable, last }: UserMessageProps) {
  // 要約にも全文にも、Hub が付けた送り元や @ID の読み方の段落を含めない。
  const { text: main, notes } = splitHandoffs(raw);
  const peer = parsePeerMessage(main);
  const refs = splitAidbRefs(peer?.text ?? main);
  const text = refs?.text ?? peer?.text ?? main;
  const features = useStore((s) => s.info?.agents[session.agent]);
  const [mode, setMode] = useState<'view' | 'edit' | 'rewind'>('view');
  const [busy, setBusy] = useState(false);
  const active = isActive(session);
  const canChange = rewindable && !session.archived;
  const canRewind = canChange && features?.rewind === true;
  const canFork = canChange && features?.fork === true;
  const busyNote = '作業中は使えません（中断してから操作してください）';

  const fork = async () => {
    setBusy(true);
    const s = await run(() => api.fork(session.id, messageId));
    setBusy(false);
    if (s) openSession(s.id);
  };

  const rewind = async (restore: RewindRestore) => {
    setMode('view');
    setBusy(true);
    const ok = await run(() => api.action(session.id, { type: 'rewind', messageId, restore }));
    setBusy(false);
    if (!ok) return;
    if (restore === 'code') showInfo('対象のファイル編集を取り消しました');
    // 会話を戻したら、戻した発言を入力欄に入れる（CLI の /rewind と同じ）
    else setDraft(session.id, text);
  };

  const submitEdit = async (next: string) => {
    setBusy(true);
    const rewound = await run(() => api.action(session.id, { type: 'rewind', messageId, restore: 'conversation' }));
    if (!rewound) {
      setBusy(false);
      return;
    }
    // 巻き戻した後に送れなかったら、直した文を入力欄に残す（巻き戻しの後はこの発言は消えている）
    const sent = await run(() => api.action(session.id, { type: 'send', text: next }));
    if (!sent) setDraft(session.id, next);
    setBusy(false);
    setMode('view');
  };

  const body = mode === 'edit' ? (
    <div className="msg-user-wrap" data-history-key={historyKey}>
      <EditBox initial={text} busy={busy} onSubmit={(t) => void submitEdit(t)} onCancel={() => setMode('view')} />
    </div>
  ) : (
    <MessageFrame historyKey={historyKey} content={<>
      <RefText text={text} db={refs?.db} session={session} />
      {attachments && attachments.length > 0 && <AttachmentList sessionId={session.id} items={attachments} />}
    </>}>
      <MessageActions at={at} text={text}>
        {canFork && (
          <ActionButton label={last && active ? 'このターンが終わるとフォークできます' : 'ここからフォーク'} disabled={busy || (last && active)} onClick={() => void fork()}>
            <IconFork size={14} />
          </ActionButton>
        )}
        {canRewind && (
          <ActionButton label={active ? busyNote : 'ここまで巻き戻す'} disabled={busy || active} onClick={() => setMode('rewind')}>
            <IconRewind size={14} />
          </ActionButton>
        )}
        {canRewind && (
          <ActionButton label={active ? busyNote : '編集'} disabled={busy || active} onClick={() => setMode('edit')}>
            <IconPencil size={14} />
          </ActionButton>
        )}
      </MessageActions>
    </MessageFrame>
  );
  return <>
    {peer ? <PeerMessage direction="received" peer={peer.from} text={text}>{body}</PeerMessage> : body}
    {mode === 'rewind' && <RewindDialog session={session} text={text} onClose={(r) => (r ? void rewind(r) : setMode('view'))} />}
    {notes.map(({ from, topic, text }) => (
      <PeerMessage key={from.sessionId + ':' + topic} direction="received" peer={from} text={`申し送り（${topic}）${text}`}>
        <div className="msg-user-wrap"><div className="msg-user">申し送り（{topic}）{'\n'}{text}</div></div>
      </PeerMessage>
    ))}
  </>;
}
