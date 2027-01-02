// モデルとエフォートの選択肢（新規セッションの画面と、ペインの入力欄の上のメニューで共通に使う）。
import type { AgentKind, EffortLevel, ModelInfo } from '@agentpwa/shared';

/** value が空文字のものは「エージェントの既定」。正式名（claude-…）は版を固定したいとき用 */
export const MODELS: Record<AgentKind, { value: string; label: string }[]> = {
  claude: [
    { value: '', label: '既定' },
    { value: 'opus', label: 'Opus（最新）' },
    { value: 'claude-opus-5-5', label: 'Opus 5.5' },
    { value: 'claude-opus-5', label: 'Opus 5' },
    { value: 'sonnet', label: 'Sonnet' },
    { value: 'fable', label: 'Fable' },
    { value: 'haiku', label: 'Haiku' },
  ],
  // codex app-server の model/list で一覧に出す（visibility が list の）モデル。並びは priority の順。
  // 2026-12-12 に codex-cli 0.176.0 のモデル一覧で確かめた。増えたら足す（一覧にないモデルも、正式名なら Driver は受け付ける）
  codex: [
    { value: '', label: '既定' },
    { value: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
    { value: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' },
    { value: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { value: 'gpt-6.1-sol', label: 'GPT-6.1-Sol' },
    { value: 'gpt-6-astra', label: 'GPT-6-Astra' },
    { value: 'gpt-6-sol', label: 'GPT-6-Sol' },
    { value: 'gpt-6-luna', label: 'GPT-6-Luna' },
    { value: 'gpt-5.6-luna', label: 'GPT-5.6-Luna' },
  ],
};

/**
 * 選べるモデル（v17）。Hub が Driver から一覧（list）をもらえたらそれを、無ければ上の固定の一覧を使う。
 * 一覧の more（古い版など）は後ろに回す
 */
export function modelChoices(agent: AgentKind, list: readonly ModelInfo[] | undefined): { value: string; label: string }[] {
  if (!list?.length) return MODELS[agent] ?? [{ value: '', label: '既定' }];
  const ordered = [...list.filter((m) => !m.more), ...list.filter((m) => m.more)];
  return [{ value: '', label: '既定' }, ...ordered.map((m) => ({ value: m.value, label: m.label }))];
}

/**
 * そのモデルで選べるエフォート（低い順）。model を省くと既定のモデル（一覧の isDefault）。
 * 一覧が無い・一覧にないモデル・対応が分からないモデルは、AI ごとの全部（EFFORTS）
 */
export function effortChoices(agent: AgentKind, model: string | undefined, list: readonly ModelInfo[] | undefined): readonly EffortLevel[] {
  const m = list?.length ? (model ? list.find((x) => x.value === model) ?? list.find((x) => x.resolvedModel === model) : list.find((x) => x.isDefault)) : undefined;
  return m?.efforts ?? EFFORTS[agent] ?? [];
}

/** Driver の一覧の表示名（正式名 → 表示名）。固定の RESOLVED_LABEL に無い名前を引くのに使う */
const listedLabel = new Map<string, string>();

/** Driver の一覧をもらったら、表示名を覚える（resolvedModelLabel・modelLabel が使う） */
export function rememberModelLabels(list: readonly ModelInfo[]): void {
  for (const m of list) {
    listedLabel.set(m.value, m.label);
    if (m.resolvedModel && !listedLabel.has(m.resolvedModel)) listedLabel.set(m.resolvedModel, m.label);
  }
}

/** 解決済みの正式名を短い名前にする（一覧にないものは正式名のまま） */
const RESOLVED_LABEL: Record<string, string> = {
  'claude-opus-5-5': 'Opus 5.5',
  'claude-opus-5': 'Opus 5',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  'claude-sonnet-5': 'Sonnet 5',
  'claude-fable-5-2': 'Fable 5.2',
  'claude-fable-5-1': 'Fable 5.1',
  'claude-fable-5': 'Fable 5',
  'claude-haiku-5-5': 'Haiku 5.5',
  // Codex（model/list の displayName）
  'gpt-6.2-sol': 'GPT-6.2-Sol',
  'gpt-6.2-astra': 'GPT-6.2-Astra',
  'gpt-6.1-terra': 'GPT-6.1 Terra',
  'gpt-6.1-sol': 'GPT-6.1-Sol',
  'gpt-6-astra': 'GPT-6-Astra',
  'gpt-6-sol': 'GPT-6-Sol',
  'gpt-6-luna': 'GPT-6-Luna',
  'gpt-5.6-luna': 'GPT-5.6-Luna',
};

/**
 * エージェントごとに選べるエフォート（低い順）。
 * Codex は、上の一覧のどのモデルも low〜max に対応している（model/list の supportedReasoningEfforts。
 * ultra もあるが共有型に無いので出さない）。モデルが対応しない組を選んだときは、Driver が error で知らせて元の組を保つ
 */
export const EFFORTS: Record<AgentKind, readonly EffortLevel[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max'],
};

export const EFFORT_LABEL: Record<EffortLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
};

/** 実際に使われるモデル（Driver が解決した正式名）の表示名 */
export function resolvedModelLabel(resolved: string): string {
  return RESOLVED_LABEL[resolved] ?? listedLabel.get(resolved) ?? resolved;
}

/** モデルの表示名。一覧にない名前（正式名など）はそのまま出す */
export function modelLabel(agent: AgentKind, model: string | undefined): string {
  return MODELS[agent]?.find((m) => m.value === (model ?? ''))?.label ?? (model ? listedLabel.get(model) ?? resolvedModelLabel(model) : '既定');
}

// ---- 既定の覚え書き ----
// 既定のモデルは、既定で動いているセッションからしか分からない。分かったらこの端末に覚えておき、
// 別のモデルを選んでいるときや新規セッションの画面でも「既定（Opus 5.5）」と出せるようにする。

const DEFAULTS_KEY = 'agentpwa.agentDefaults';
type KnownDefault = { model?: string; effort?: EffortLevel };

function loadDefaults(): Partial<Record<AgentKind, KnownDefault>> {
  try {
    return JSON.parse(localStorage.getItem(DEFAULTS_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

/** 既定のモデル（とそのときの既定のエフォート）。まだ分からなければ空 */
export function knownDefault(agent: AgentKind): KnownDefault {
  return loadDefaults()[agent] ?? {};
}

/** セッションの設定から既定を覚える（モデルを指定していないセッションのときだけ） */
export function rememberDefault(agent: AgentKind, s: { model?: string; effort?: EffortLevel; resolvedModel?: string; resolvedEffort?: EffortLevel }): void {
  if (s.model || !s.resolvedModel) return;
  const all = loadDefaults();
  const prev = all[agent] ?? {};
  // エフォートの既定は、エフォートも指定していないときだけ分かる
  const next: KnownDefault = { model: s.resolvedModel, effort: s.effort ? (prev.model === s.resolvedModel ? prev.effort : undefined) : s.resolvedEffort };
  if (next.model === prev.model && next.effort === prev.effort) return;
  all[agent] = next;
  try {
    localStorage.setItem(DEFAULTS_KEY, JSON.stringify(all));
  } catch {
    /* 保存できなくても表示が減るだけ */
  }
}

// ---- 設定の既定 ----
// 設定タブで AI ごとに決める既定のモデルとエフォート（Hub の設定ファイルの agentDefaults。全端末で共有）。
// 新しいセッションでモデル・エフォートを「既定」のままにすると、Hub がこれを使う（無ければ CLI の既定）。
// ペインのメニューで「既定」に戻したときも同じ。

/** モデルの「既定」の選択肢の表示名。設定の既定があればそれ（例: 「既定（Opus（最新））」）、無ければ CLI の既定（分かっていれば） */
export function defaultModelOptionLabel(agent: AgentKind, configured: string | undefined, cliDefault: string | undefined): string {
  return configured ? `既定（${modelLabel(agent, configured)}）` : defaultModelLabel(cliDefault);
}

/** 「既定」の選択肢の表示名（例: 「既定（Opus 5.5）」） */
export function defaultModelLabel(resolved: string | undefined): string {
  return resolved ? `既定（${resolvedModelLabel(resolved)}）` : '既定';
}

/** エイリアス（opus など）の選択肢に、解決した版を添える（例: 「Opus（最新）— Opus 5.5」） */
export function aliasModelLabel(agent: AgentKind, value: string, resolved: string | undefined): string {
  const base = modelLabel(agent, value);
  if (!resolved || resolved === value) return base;
  return `${base} — ${resolvedModelLabel(resolved)}`;
}

/** エフォートの「既定」の表示名（例: 「既定（中）」） */
export function defaultEffortLabel(resolved: EffortLevel | undefined): string {
  return resolved ? `既定（${EFFORT_LABEL[resolved]}）` : '既定';
}

/** 入力欄の上のボタンに出す文字（例: 「Opus 5.5 · エフォート 中」）。既定でも解決した値が分かればそれを出す */
export function modelSummary(
  agent: AgentKind,
  model: string | undefined,
  effort: EffortLevel | undefined,
  resolved?: { model?: string; effort?: EffortLevel },
): string {
  // エイリアス（opus など）も、解決した版（Opus 5.5 など）で出す
  let m = resolved?.model ? resolvedModelLabel(resolved.model) : model ? modelLabel(agent, model) : '既定のモデル';
  if (!model && resolved?.model) m = `${m}（既定）`;
  const e = effort ?? resolved?.effort;
  if (!e) return m;
  return `${m} · エフォート ${EFFORT_LABEL[e]}${effort ? '' : '（既定）'}`;
}
