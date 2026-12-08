// 一覧の Todo の行の中身。Todo のペイン（TodoPane.tsx）は使うときに読み込むので（components/lazy.tsx）、こちらは別のファイルにする。
import { useStore } from '../../lib/store.ts';

/** 一覧のプロジェクトの下に出す「Todo n・? m」の行の中身 */
export function TodoCounts({ db }: { db: string }) {
  const st = useStore((s) => s.aidb[db]);
  if (!st) return <span className="muted">Todo</span>;
  if (st.state === 'error') {
    return (
      <>
        <span>{st.label ?? 'Todo'}</span>
        <span className="err ellipsis" data-hover={st.error}>
          つながりません
        </span>
      </>
    );
  }
  return (
    <>
      <span>{st.label ?? 'Todo'}</span>
      {st.remaining !== undefined && <span style={{ fontVariantNumeric: 'tabular-nums' }}>{st.remaining}</span>}
      {st.questions !== undefined && st.questions > 0 && <span className="q">· ? {st.questions}</span>}
    </>
  );
}
