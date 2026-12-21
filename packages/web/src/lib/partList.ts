import type { AidbCollection, AidbDescribe, AidbRecord } from '@agentpwa/hub/api';
import { treeField } from './aidbView.ts';

/** 部品番号と型番を持つツリーだけに、列設定を変えずに使える一覧を出す。 */
export function hasPartList(c?: AidbCollection): boolean {
  return !!c && c.name === 'part' && !!treeField(c) && c.fields.number?.type === 'text' && c.fields.catalog?.type === 'text';
}

export function numberLedger(d: AidbDescribe, c: AidbCollection) {
  if (!hasPartList(c)) return;
  return d.collections.find(x => x.name === 'number' && x.fields.part?.target === c.name && x.fields.no && x.fields.model);
}

/** 「○○規格品」「○○フレーム」の両方がある手配先を、DB の表記のまま選べるようにする。 */
export function catalogSuppliers(options: string[] = []): string[] {
  return options.filter(s => s.endsWith('規格品')).map(s => s.slice(0, -3)).filter(s => s && options.includes(s + 'フレーム'));
}

export function matchesCatalog(r: AidbRecord, filter: string): boolean {
  if (!filter) return true;
  return !!r.catalog && (filter === '*' || r.procure === filter + '規格品' || r.procure === filter + 'フレーム');
}

/** 1 部品に複数の番号があるときも、台帳の番号と型番の組を崩さない。元の行は詳細・編集用に残す。 */
export function partListRows(parts: AidbRecord[], ledger: AidbRecord[]): AidbRecord[] {
  const byPart = new Map<string, AidbRecord[]>();
  for (const n of ledger) {
    if (typeof n.part !== 'string' || !n.no || (n.status && n.status !== '使用中' && n.status !== '採番')) continue;
    const rows = byPart.get(n.part) ?? [];
    rows.push(n);
    byPart.set(n.part, rows);
  }
  return parts.flatMap(p => {
    if (p.in_tree === false) return [];
    const pairs = new Map<string, unknown>();
    if (p.number) pairs.set(String(p.number), p.catalog);
    for (const n of byPart.get(p.id) ?? []) {
      if (n.job && p.job && n.job !== p.job) continue;
      const no = String(n.no);
      pairs.set(no, pairs.get(no) || n.model);
    }
    // 番号が空の部品に独自の型番があるとき、別の番号の型番と決めつけない。
    if (!pairs.size || (!p.number && p.catalog && ![...pairs.values()].includes(p.catalog))) pairs.set('', p.catalog);
    return [...pairs].map(([number, catalog]) => ({ ...p, number, catalog }));
  });
}
