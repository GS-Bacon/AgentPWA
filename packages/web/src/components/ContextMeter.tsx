// コンテキスト（会話の文脈）の使用量。
// セッションの見出しの下端の線（ContextLine）と、モデルのメニューの中の数字（ContextDetail）で示す。
// Driver が context イベントで送った値（直近の API 呼び出しのトークン数と、モデルの上限）を割合で示す。
import type { SessionSummary } from '@agentpwa/hub/api';
import { usageColor } from './common.tsx';

/** 27074 → 27k、1000000 → 1M */
function shortTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

interface Usage {
  used: number;
  window: number | undefined;
  /** 上限が分かるときの割合（0〜100） */
  percent: number | undefined;
}

function usageOf(s: SessionSummary | undefined): Usage | null {
  const c = s?.context;
  if (!c || c.usedTokens <= 0) return null;
  const percent = c.windowTokens ? Math.min(100, (c.usedTokens / c.windowTokens) * 100) : undefined;
  return { used: c.usedTokens, window: c.windowTokens || undefined, percent };
}

function percentText(p: number): string {
  return p > 0 && p < 1 ? '<1' : String(Math.round(p));
}

function usageTitle(u: Usage): string {
  if (u.percent === undefined) return `コンテキスト: ${u.used.toLocaleString()} トークン（上限はターンが終わると分かります）`;
  return `コンテキスト: ${u.used.toLocaleString()} / ${u.window!.toLocaleString()} トークン（${percentText(u.percent)}%）`;
}

/**
 * 見出しの下端の線（高さ 2px）。使った割合だけ色を塗る。見出しの下の境界線を兼ねるので、値が無くても線は出す。
 */
export function ContextLine({ session }: { session?: SessionSummary }) {
  const u = usageOf(session);
  if (!u || u.percent === undefined) return <div className="ctx-line" aria-hidden="true" data-hover={u ? usageTitle(u) : undefined} />;
  return (
    <div
      className="ctx-line"
      role="meter"
      aria-label="コンテキストの使用量"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(u.percent)}
      data-hover={usageTitle(u)}
    >
      <span style={{ width: `${u.percent}%`, background: usageColor(u.percent) }} />
    </div>
  );
}

function TokenDetail({ session }: { session: SessionSummary }) {
  const stats = session.context;
  if (!stats?.tokens && !stats?.totals) return null;
  return (
    <div className="token-breakdown">
      {(['tokens', 'totals'] as const).map(key => {
        const row = stats[key];
        if (!row) return null;
        const rate = row.input > 0 ? percentText(row.cached / row.input * 100) : undefined;
        return (
          <div key={key}>
            <strong>{key === 'tokens' ? '直近の呼び出し' : 'スレッド累計'}</strong>
            <div>入力 {row.input.toLocaleString()} ・ 出力 {row.output.toLocaleString()}</div>
            <div>入力のうち再利用 {row.cached.toLocaleString()}{rate && `（${rate}%）`}</div>
            <div>新規入力 {(row.input - row.cached).toLocaleString()}</div>
          </div>
        );
      })}
    </div>
  );
}

/** メニューの中の「コンテキスト」の欄（棒と数字）。値が無ければ出さない */
export function ContextDetail({ session }: { session: SessionSummary }) {
  const u = usageOf(session);
  if (!u) return null;
  const color = u.percent === undefined ? undefined : usageColor(u.percent);
  return (
    <>
      <div className="menu-head menu-sep">コンテキスト</div>
      <div className="ctx-detail" data-hover={usageTitle(u)}>
        {u.percent !== undefined && (
          <span className="ctx-bar" aria-hidden="true">
            <span style={{ width: `${u.percent}%`, background: color }} />
          </span>
        )}
        <span>
          {shortTokens(u.used)}
          {u.window ? ` / ${shortTokens(u.window)}` : ' トークン'}
          {u.percent !== undefined && (
            <>
              （<span style={{ color }}>{percentText(u.percent)}%</span>）
            </>
          )}
        </span>
      </div>
      <TokenDetail session={session} />
    </>
  );
}
