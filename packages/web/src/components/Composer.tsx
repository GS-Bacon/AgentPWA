import { english, t } from '../lib/lang.ts';
import { Textarea } from './Textarea.tsx';
// 入力欄: 指示の送信、ファイルの添付（選ぶ・貼り付け・ドロップ）、補完（/ でコマンド、@ でファイル、# でプロジェクトの候補）。
// 振る舞いは Claude のデスクトップアプリに合わせる（/ と @ で補完が出る、画像は貼り付けで添付できる）。
import { useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '@agentpwa/hub/api';
import { isAcpKind, findAidbRefIds } from '@agentpwa/shared';
import { api } from '../lib/api.ts';
import { clearDraft, getState, loadOlder, run, showInfo, useStore } from '../lib/store.ts';
import { isRunning } from '../lib/format.ts';
import { filterCommands, useCommands } from '../lib/commands.ts';
import { applyCompletion, filterTags, findTrigger, useMentions, type Trigger } from '../lib/completion.ts';
import { workspaceLabel } from '../lib/workspace.ts';
import { useSessionFolder, projectTags } from '../lib/projects.ts';
import { formatBytes, nameForPasted, type PendingFile } from '../lib/attachments.ts';
import { useDelivery, deliver, checkDelivery, cancelDelivery, restoreComposer, stopDelivery } from '../lib/outbox.ts';
import { addFiles, removePending, takeSent, usePending } from '../lib/pendingFiles.ts';
import { getDraftText, onDraftInserted, setDraftCaret, setDraftText, useDraftText } from '../lib/drafts.ts';
import { historyOf, wantsHistory } from '../lib/inputHistory.ts';
import { isSendEnter, isTouchDevice } from '../lib/keyboard.ts';
import { insertRefText, prefixesOf, openRef, refTargetFor, registerComposer, sessionDb, useComposerVersion, useDescribe, useModHeld, useRefInfo, useTodoHover } from '../lib/aidbRefs.ts';
import { defaultCollection } from '../lib/aidb.ts';
import { IconClose, IconFile, IconPaperclip, IconStop } from './Icons.tsx';
import { ChatThumbnail } from './ChatImage.tsx';
import { usePermissionSwitch } from './PermissionMode.tsx';

/**
 * 添付ファイルの一覧。セッションごとに lib/pendingFiles.ts に持つ（ペインへのドロップや、ファイルビュワーの HTML からも足せるように）。
 * 同じセッションを2枚のペインで開いていれば、同じ一覧を見る。
 */
export interface FilesState {
  files: PendingFile[];
  add: (files: File[]) => void;
  remove: (id: string) => void;
  /** 送信できた添付を外す */
  sent: (files: readonly PendingFile[]) => void;
}

export function useFiles(sessionId: string): FilesState {
  const files = usePending(sessionId);
  return {
    files,
    add: (list) => addFiles(sessionId, list),
    remove: (id) => removePending(sessionId, id),
    sent: (list) => takeSent(sessionId, list),
  };
}

/** 文から @ID を外す（後ろの空白も1つ） */
function removeRef(text: string, id: string): string {
  return text.replace(new RegExp(`(^|[^A-Za-z0-9_])[@＠]${id.replace(/-/g, '\\-')}(?![A-Za-z0-9_\\-]) ?`, 'g'), '$1');
}

/** 文の中の @ID（aidb のレコードの参照）のチップ。見出しは人が確かめるためだけに出す（AI には送らない） */
function RefChips({ db, ids, session, onRemove, disabled, flash }: { db: string; ids: string[]; session: SessionSummary; onRemove: (id: string) => void; disabled?: boolean; flash: string | null }) {
  if (ids.length === 0) return null;
  return (
    <div className="attach-list">
      {ids.map((id) => (
        <RefChip key={id} db={db} id={id} session={session} onRemove={() => onRemove(id)} disabled={disabled} flash={flash === id} />
      ))}
    </div>
  );
}

function RefChip({ db, id, session, onRemove, disabled, flash }: { db: string; id: string; session: SessionSummary; onRemove: () => void; disabled?: boolean; flash: boolean }) {
  const r = useRefInfo(db, id);
  return (
    <div className={`attach-chip ref-chip${flash ? ' flash' : ''}`} data-hover={r ? `${id} ${r.title}` : r === null ? `${id} は見つかりません` : id}>
      <button type="button" className="ref-chip-open" onClick={() => openRef(session.id, id, db)} data-hover={`${id} を Todo のペインで開く`}>
        <span className="ref-chip-id">{id}</span>
        {r?.label && <span className="muted">{r.label}</span>}
        <span className="ellipsis">{r === null ? '見つかりません' : (r?.title ?? '')}</span>
      </button>
      <button type="button" className="btn-x" aria-label={`${id} を外す`} disabled={disabled} onClick={onRemove}>
        <IconClose size={12} />
      </button>
    </div>
  );
}

function FileChips({ files, onRemove, disabled }: { files: PendingFile[]; onRemove: (id: string) => void; disabled?: boolean }) {
  if (files.length === 0) return null;
  const images = files.flatMap(f => f.preview ? [{ src: f.preview, name: f.file.name, size: f.file.size, caption: f.viewer?.caption }] : []);
  return (
    <div className="attach-list">
      {files.map((f) => (
        <div key={f.id} className="attach-chip" data-hover={f.preview ? undefined : f.viewer?.caption ? `${f.file.name}\n${f.viewer.caption}` : f.file.name}>
          {f.preview ? <ChatThumbnail image={images.find(a => a.src === f.preview)!} images={images} /> : <>
            <span className="attach-icon"><IconFile size={14} /></span>
            <span className="ellipsis">{f.file.name}</span>
            <span className="muted">{formatBytes(f.file.size)}</span>
          </>}
          <button className="btn-x" aria-label={`${f.file.name} を外す`} disabled={disabled} onClick={() => onRemove(f.id)}>
            <IconClose size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** 補完の候補の1行 */
interface MenuItem {
  key: string;
  /** 記号（/ @ #）の後ろに入る文字 */
  value: string;
  label: string;
  hint?: string;
  desc?: string;
  /** フォルダ（選んでも閉じず、中の候補を続けて出す） */
  dir?: boolean;
  /** aidb のレコード（@ID） */
  record?: boolean;
}

const MENU_LABEL: Record<Trigger['kind'], string> = { command: 'コマンド', file: 'ファイル', tag: '候補' };

function PendingMessage({ id, delivery, connected }: {
  id: string; delivery: NonNullable<ReturnType<typeof useDelivery>>; connected: boolean;
}) {
  const { status, original, names } = delivery;
  const label = {
    preparing: t('送信準備中', 'Preparing'),
    waiting: t('送信中', 'Sending'),
    queued: t('再接続後に送信します', 'Will send when reconnected'),
    sending: t('送信中', 'Sending'),
    checking: t('受付結果を確認中', 'Checking delivery'),
    unknown: t('受付結果が不明です。履歴を確認してください', 'Delivery uncertain. Check the conversation.'),
    expired: t('24時間経過したため自動送信を停止しました', 'Automatic delivery stopped after 24 hours'),
    canceling: connected ? t('取り消し中', 'Canceling') : t('再接続後に取り消しを確認します', 'Will check cancellation on reconnect'),
  }[status];
  return (
    <div className="pending-message">
      <div className="msg-user">
        {original.trimEnd()}
        {names.length > 0 && <div className="msg-attach">{names.map((name,i) =>
          <span className="msg-attach-item" key={i}><IconFile size={14} /><span className="ellipsis">{name}</span></span>)}</div>}
      </div>
      <div className="delivery">
        <span role="status">{label}</span>
        {status === 'waiting' && connected && <button className="btn btn-sm" onClick={() => checkDelivery(id)}>{t('今すぐ送信', 'Send now')}</button>}
        {(status === 'checking' || status === 'unknown') && <button className="btn btn-sm" disabled={!connected} onClick={() => checkDelivery(id)}>{t('再確認', 'Check again')}</button>}
        {status === 'unknown' && <button className="btn btn-sm" onClick={() => void run(() => stopDelivery(id))}>{t('自動送信を止める', 'Stop retrying')}</button>}
        {!delivery.cancel && <button className="btn btn-sm" onClick={() => void cancelDelivery(id)}>{t('送信を取り消す', 'Undo send')}</button>}
      </div>
    </div>
  );
}

// 権限モード・モデル・エフォートの切り替えは、セッションの見出しにある（SessionControls.tsx）。ここでは Shift+Tab の巡回だけ扱う
export function Composer({ session, files }: { session: SessionSummary; files: FilesState }) {
  // 書きかけの文はセッションごとに lib/drafts.ts に持つ（ペインを動かす・閉じる・読み直すと消えないように）
  const text = useDraftText(session.id);
  const setText = (t: string) => setDraftText(session.id, t);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const starting = session.status === 'starting';
  const running = !starting && isRunning(session);
  const stopped = !session.live && (session.status === 'stopped' || session.status === 'error' || session.status === 'idle');
  const isTouch = isTouchDevice();
  const sw = usePermissionSwitch(session);
  const archived = session.archived;
  const features = useStore((s) => s.info?.agents[session.agent]);
  const canAttach = features?.attachments === true;

  // 巻き戻した発言などを入力欄に入れる（store の setDraft）
  const draft = useStore((s) => (s.draft?.sessionId === session.id ? s.draft : null));
  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    const el = ref.current;
    if (el) {
      el.focus();
      el.setSelectionRange(draft.text.length, draft.text.length);
    }
    clearDraft(draft.n);
  }, [draft]);

  // ---- 補完（/ でコマンド、@ でファイル、# でプロジェクトの候補） ----
  // カーソルの位置で決まるので、入力と選択のたびに覚えておく
  const [caret, setCaret] = useState(0);
  const workspaceFolder = useSessionFolder(session);
  const tags = useStore((s) => projectTags(s.info, session));

  // ---- @ID（aidb のレコードの参照。lib/aidbRefs.ts） ----
  // Todo などの行の Ctrl+クリック・メニューから、カーソルの位置に入れる（まだ触っていなければ末尾に）
  const info = useStore((s) => s.info);
  const db = sessionDb(info, session);
  const describe = useDescribe(db);
  const refIds = db && describe ? findAidbRefIds(text, prefixesOf(describe)) : [];
  const caretRef = useRef<number | null>(null);
  const touchRef = useRef<() => void>(() => {});
  const [flashRef, setFlashRef] = useState<string | null>(null);
  useEffect(() => {
    if (archived) return;
    const reg = registerComposer(session.id, (ids) => {
      const cur = getDraftText(session.id);
      const r = insertRefText(cur, caretRef.current ?? cur.length, ids);
      if (r.added.length) {
        setDraftText(session.id, r.text);
        caretRef.current = r.caret;
        setCaret(r.caret);
        setDraftCaret(session.id, r.caret);
      }
      setFlashRef(ids[ids.length - 1] ?? null);
      return r.added;
    });
    touchRef.current = reg.touch;
    return reg.unregister;
  }, [session.id, archived]);
  // ビュワーの HTML から文字（&番号など）が入ったら、カーソルをその後ろに合わせる（lib/drafts.ts の insertDraftText）
  useEffect(
    () =>
      onDraftInserted(session.id, (c) => {
        caretRef.current = c;
        setCaret(c);
        const el = ref.current;
        // フォーカスは移さない（iPad で画面のキーボードが出ないように）。フォーカス中なら選択も合わせる
        if (el && document.activeElement === el) requestAnimationFrame(() => el.setSelectionRange(c, c));
      }),
    [session.id],
  );
  useEffect(() => {
    if (!flashRef) return;
    const t = setTimeout(() => setFlashRef(null), 900);
    return () => clearTimeout(t);
  }, [flashRef]);
  // Ctrl を押したまま、この DB の Todo のペインにマウスを乗せているとき、入る先なら枠を出す
  const modHeld = useModHeld();
  const hoverDb = useTodoHover();
  useComposerVersion();
  const sessions = useStore((s) => s.sessions);
  const isRefTarget = !!db && modHeld && hoverDb === db && refTargetFor(db, info, sessions) === session.id;
  const refColl = describe ? defaultCollection(describe) : undefined;
  const refLabel = refColl ? refColl.label || refColl.name : undefined;
  const found = archived ? null : findTrigger(text, Math.min(caret, text.length));
  const trigger: Trigger | null =
    found && (found.kind === 'command' || found.kind === 'file' || (found.kind === 'tag' && tags.length > 0)) ? found : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const menuWanted = trigger !== null && dismissed !== text;
  const commands = useCommands(session.id, !!features?.commands && menuWanted && trigger?.kind === 'command');
  const mentions = useMentions(session.id, menuWanted && trigger?.kind === 'file' ? trigger.query : null);
  const items: MenuItem[] = !menuWanted
    ? []
    : trigger.kind === 'command'
      ? filterCommands(db ? [{ name: 'todo', description: '直前の課題や指定した内容をTodoに登録' }, ...commands.list.filter(c => c.name !== 'todo')] : commands.list, trigger.query).map((c) => ({ key: c.name, value: c.name, label: `/${c.name}`, hint: c.argumentHint, desc: c.description }))
      : trigger.kind === 'tag'
        ? filterTags(tags, trigger.query).map((t) => ({ key: t.name, value: t.name, label: `#${t.name}`, desc: t.description }))
        : mentions.list.map((m) =>
            m.kind === 'record'
              ? { key: `r:${m.path}`, value: m.path, label: m.path, hint: m.collection, desc: m.title, record: true }
              : { key: m.path, value: m.path, label: workspaceLabel(workspaceFolder, m.path), dir: m.kind === 'dir' },
          );
  const source: { loading: boolean; error?: string } = trigger?.kind === 'command' ? commands : trigger?.kind === 'file' ? mentions : { loading: false };
  const menuOpen = menuWanted && (items.length > 0 || source.loading || !!source.error);
  const [sel, setSel] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => setSel(0), [trigger?.kind, trigger?.query]);
  useEffect(() => {
    menuRef.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const complete = (item: MenuItem) => {
    const el = ref.current;
    // 押したときに日本語入力が確定して文字が変わることがあるので、いまの入力欄から範囲を取り直す
    const cur = el?.value ?? text;
    const t = findTrigger(cur, el?.selectionStart ?? caret) ?? trigger;
    if (!t) return;
    const next = applyCompletion(cur, t, item.value, item.dir);
    setText(next.text);
    setCaret(next.caret);
    setDraftCaret(session.id, next.caret);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.caret, next.caret);
    });
  };

  // ---- 履歴（↑ / ↓ で、このセッションで前に送った発言を呼び出す。lib/inputHistory.ts） ----
  // イベントが届くたびに入力欄を描き直さないよう、履歴は呼び出すときに組み立てる
  // 見ている履歴の位置と、呼び出す前に書いていた文（↓ で最後まで戻ると元に戻す）。文字を打つと履歴を見るのをやめる
  const browse = useRef<{ offset: number; saved: string } | null>(null);
  useEffect(() => {
    browse.current = null;
  }, [session.id]);
  const recall = (dir: 'up' | 'down'): boolean => {
    const history = historyOf(getState().events[session.id]);
    const cur = browse.current;
    // 先頭に古いページが追加されても、閲覧位置を末尾から数えればずれない。
    const offset = (cur?.offset ?? 0) + (dir === 'up' ? 1 : -1);
    const index = history.length - offset;
    if (index < 0 && getState().older[session.id]) {
      const first = getState().events[session.id]?.[0];
      const el = ref.current;
      void loadOlder(session.id).then(() => {
        if (el && el === ref.current && el.value === text && browse.current === cur &&
            getState().events[session.id]?.[0] !== first) recall('up');
      });
      return true;
    }
    if (index < 0 || (!cur && dir === 'down')) return false;
    let next: string;
    if (index >= history.length) {
      next = cur?.saved ?? '';
      browse.current = null;
    } else {
      next = history[index];
      browse.current = { offset, saved: cur ? cur.saved : text };
    }
    setText(next);
    // 呼び出した文が / や @ で始まっていても、補完の候補は出さない（出すと ↑ / ↓ が候補の移動になる）
    setDismissed(next);
    setCaret(next.length);
    caretRef.current = next.length;
    setDraftCaret(session.id, next.length);
    const el = ref.current;
    requestAnimationFrame(() => el?.setSelectionRange(next.length, next.length));
    return true;
  };

  const delivery = useDelivery(session.id);
  const connected = useStore(s => s.connected);
  const [restoring,setRestoring] = useState(true);
  useEffect(() => {
    let live = true;
    setRestoring(true);
    void restoreComposer(session.id).then(() => { if (live) setRestoring(false); });
    return () => {live = false;};
  },[session.id]);
  const draftFiles = delivery ? files.files.filter(f => !delivery.fileIds.includes(f.id)) : files.files;
  const waitingAcp = isAcpKind(session.agent) && running;
  const cannotResume = isAcpKind(session.agent) && session.status === 'stopped' && !session.resumable;
  const canSend = !cannotResume && !waitingAcp && !restoring && !delivery && (!!text.trim() || draftFiles.length > 0) && !archived;
  const send = () => {
    if (!canSend) {
      if (cannotResume) showInfo(t('再開非対応です。新しい会話を開始してください', 'Start a new session. This agent cannot resume.'));
      if (waitingAcp) showInfo(t('応答が終わってから送信できます', 'Wait for the reply before sending.'));
      if (delivery && (text.trim() || draftFiles.length)) showInfo(t('前の送信が終わってから送れます', 'Wait for the previous message to finish sending.'));
      return;
    }
    browse.current = null;
    caretRef.current = 0;
    setCaret(0);
    setDraftCaret(session.id, 0);
    void run(() => deliver(session.id, text, draftFiles));
  };
  const interrupt = () => run(() => api.action(session.id, { type: 'interrupt' }));

  const placeholder = cannotResume
    ? t('再開非対応です。新しい会話を開始してください', 'Start a new session. This agent cannot resume.')
    : (waitingAcp || delivery) && !archived
    ? t("次の指示を下書きできます…", "Draft your next message…")
    : starting && !archived
    ? t("準備中も入力できます。送信すると準備後に届きます", "Type now. Messages will be delivered when ready.")
    : archived
    ? t("アーカイブを解除すると送信できます", "Unarchive this session to send a message")
    : stopped
      ? session.resumable
        ? t("送信するとセッションを再開します…", "Send to resume this session…")
        : t("送信すると新しく始めます…", "Send to start a new conversation…")
      : running
        ? t("作業中も追加の指示を送れます…", "Add instructions while the AI works…")
        : isTouch
          ? t("指示を入力（改行2回で送信）…", "Enter a message. Two line breaks send it…")
          : english ? "Message the AI (@ for files)…" : `指示を入力（${[features?.commands ? '/ でコマンド' : '', db && refLabel ? `@ でファイル・${refLabel}など` : '@ でファイル', tags.length > 0 ? '# で候補' : ''].filter(Boolean).join('、')}）…`;

  return (
    <footer className={`composer${isRefTarget ? ' ref-target' : ''}`} onPointerDownCapture={() => touchRef.current()}>
      {menuOpen && trigger && (
        <div className="slash-menu" role="listbox" aria-label={MENU_LABEL[trigger.kind]} ref={menuRef}>
          {items.length === 0 && (
            <div className="slash-empty">{source.loading ? `${MENU_LABEL[trigger.kind]}を読み込み中…` : (source.error ?? `一致する${MENU_LABEL[trigger.kind]}はありません`)}</div>
          )}
          {items.map((c, i) => (
            <button
              key={c.key}
              type="button"
              role="option"
              data-i={i}
              aria-selected={i === sel}
              className={i === sel ? 'slash-item sel' : 'slash-item'}
              // 押した瞬間に入力欄のフォーカスが外れないようにする
              onMouseDown={(e) => e.preventDefault()}
              // 止まったマウスの下に候補が開いたときに選ばれないよう、動かしたときだけ選ぶ
              onMouseMove={() => {
                if (sel !== i) setSel(i);
              }}
              onClick={() => complete(c)}
            >
              <span className={c.record ? 'slash-name slash-ref' : trigger.kind === 'file' ? 'slash-name slash-path' : 'slash-name'}>{c.label}</span>
              {c.hint && <span className="slash-hint">{c.hint}</span>}
              {c.desc && <span className="slash-desc ellipsis">{c.desc}</span>}
            </button>
          ))}
        </div>
      )}
      {delivery ? <PendingMessage id={session.id} delivery={delivery} connected={connected} /> :
        !connected && <div className="delivery" role="status">{t('オフライン・下書きを端末に保存', 'Offline · Draft saved on this device')}</div>}
      <FileChips files={draftFiles} onRemove={files.remove} />
      {db && <RefChips db={db} ids={refIds} session={session} flash={flashRef} disabled={archived} onRemove={(id) => setText(removeRef(text, id))} />}
      <div className="composer-row">
        {canAttach && (
          <>
            <button className="btn btn-ghost btn-icon composer-attach" aria-label="ファイルを添付" data-hover="ファイルを添付（貼り付け・ドロップでも添付できます）" disabled={archived} onClick={() => fileInput.current?.click()}>
              <IconPaperclip size={14} />
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                files.add([...(e.target.files ?? [])]);
                e.target.value = '';
              }}
            />
          </>
        )}
        <label className="sr-only" htmlFor={`c-${session.id}`}>指示を入力</label>
        <Textarea
          autoGrow
          autoComplete="off"
          id={`c-${session.id}`}
          ref={ref}
          rows={1}
          value={text}
          placeholder={placeholder}
          disabled={archived}
          style={{ fontSize: isTouch ? 16 : 14 }}
          aria-autocomplete="list"
          aria-expanded={menuOpen}
          onChange={(e) => {
            browse.current = null;
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            caretRef.current = e.target.selectionStart ?? e.target.value.length;
            setDraftCaret(session.id, caretRef.current);
          }}
          onSelect={(e) => {
            setCaret(e.currentTarget.selectionStart ?? 0);
            caretRef.current = e.currentTarget.selectionStart ?? 0;
            setDraftCaret(session.id, caretRef.current);
          }}
          onFocus={() => touchRef.current()}
          onPaste={(e) => {
            // スクリーンショットなどの画像・ファイルを貼り付けたら添付にする（文字だけなら普通に貼り付け）
            if (!canAttach) return;
            const pasted = [...e.clipboardData.files];
            if (pasted.length === 0) return;
            e.preventDefault();
            files.add(pasted.map(nameForPasted));
          }}
          onKeyDown={(e) => {
            const composing = e.nativeEvent.isComposing;
            // ⌘+Enter / Ctrl+Enter はどの端末でも送信（iPad のハードウェアキーボード向け。候補の一覧が出ていても補完せずに送る）
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !composing) {
              e.preventDefault();
              void send();
              return;
            }
            if (menuOpen && trigger && items.length > 0 && !composing) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const d = e.key === 'ArrowDown' ? 1 : -1;
                setSel((i) => (i + d + items.length) % items.length);
                return;
              }
              const picked = items[Math.min(sel, items.length - 1)];
              // Tab は補完。Enter も補完するが、コマンドを打ち終わっていれば（名前が同じなら）、そのまま送信する
              const typedCommand = trigger.kind === 'command' && picked.value === trigger.query;
              if ((e.key === 'Tab' && !e.shiftKey) || (e.key === 'Enter' && !e.shiftKey && !typedCommand)) {
                e.preventDefault();
                complete(picked);
                return;
              }
            }
            if (menuOpen && e.key === 'Escape') {
              e.preventDefault();
              setDismissed(text);
              return;
            }
            // ↑ / ↓ で前に送った発言を呼び出す（ターミナルの履歴のように。入力欄が空か、カーソルが先頭のときに ↑ で始まる）
            if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !composing && !menuOpen) {
              const el = e.currentTarget;
              const dir = e.key === 'ArrowUp' ? 'up' : 'down';
              if (wantsHistory(dir, el.value, el.selectionStart, el.selectionEnd, browse.current !== null) && recall(dir)) {
                e.preventDefault();
                return;
              }
            }
            // Shift+Tab で権限モードを順に切り替える（「すべて自動」は確認が要るので巡回に入れない）
            if (!isAcpKind(session.agent) && e.key === 'Tab' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !composing) {
              e.preventDefault();
              sw.cycle();
              return;
            }
            // Enter で送信（Shift+Enter で改行）。スマホと、iPad のソフトキーボードが出ているときは Enter で改行し、
            // 末尾でもう一度 Enter（改行2回）で送る（末尾の改行は send で取り除く。lib/keyboard.ts）
            if (isSendEnter(e)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {running && (waitingAcp || (!text.trim() && draftFiles.length === 0)) && !archived && (
          <button className="btn btn-icon" aria-label={t("中断", "Interrupt")} data-hover={t("中断", "Interrupt")} onClick={interrupt}>
            <IconStop size={14} />
          </button>
        )}
      </div>
    </footer>
  );
}
