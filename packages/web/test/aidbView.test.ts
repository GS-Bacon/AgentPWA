// aidb の Todo の表示の組み立て（絞り込みの判定・ツリー・まとまり・集計）。データは架空のもの。
import { describe, expect, it } from 'vitest';
import { catalogSuppliers, hasPartList, matchesCatalog, partListRows } from '../src/lib/partList.ts';
import type { AidbCollection, AidbRecord } from '@agentpwa/hub/api';
import { answerField, buildDisplay, childSet, columnLayout, countBy, isQuestion, matchFilter, questionTextField, summaryField, treeField, valueColor } from '../src/lib/aidbView.ts';

const todo: AidbCollection = {
  name: 'todo',
  prefix: 'T',
  count: 0,
  human_create: true,
  human_delete: false,
  fields: {
    title: { type: 'text', required: true, ai: 'rw', human: 'rw' },
    status: { type: 'select', options: ['todo', 'doing', 'waiting', 'done', 'canceled'], ai: 'rw', human: 'rw' },
    kind: { type: 'select', options: ['作業', '質問'], ai: 'rw', human: 'r' },
    section: { type: 'text', ai: 'rw', human: 'r' },
    tags: { type: 'list', ai: 'rw', human: 'r' },
    parent: { type: 'relation', target: 'todo', ai: 'rw', human: 'r' },
    est: { type: 'number', ai: 'rw', human: 'rw' },
  },
  workflow: { status: 'status', open: ['todo'], active: 'doing', done: ['done', 'canceled'] },
  ui: { questions: { kind: '質問' }, group_by: 'section' },
};

const rec = (id: string, v: Record<string, unknown>): AidbRecord => ({ id, rev: 1, created_at: `2026-12-01T00:00:${id.slice(-2)}Z`, ...v });

describe('部品番号・型番一覧', () => {
  it('手配先の規格品とフレームをまとめ、型番未登録や他の手配先を除く', () => {
    expect(catalogSuppliers(['例規格品', '例フレーム', '別規格品'])).toEqual(['例']);
    const rows = ['例規格品', '別規格品', '例フレーム', '例規格品'].map((procure, i) => rec(String(i), { procure, catalog: i ? '規格' : '' }));
    expect(rows.filter(r => matchesCatalog(r, '例')).map(r => r.id)).toEqual(['2', '3']);
    expect(rows.filter(r => matchesCatalog(r, '*'))).toHaveLength(3);
  });
  it('対応するツリーだけで選べる', () => {
    expect(hasPartList(todo)).toBe(false);
    const text = todo.fields.title;
    const part = { ...todo, name: 'part', fields: { number: text, catalog: text, parent: { ...todo.fields.parent, target: 'part' } } };
    expect(hasPartList(part)).toBe(true);
    expect(hasPartList({ ...part, fields: { number: text, catalog: text } })).toBe(false);
  });

  it('番号と型番を対で補い、登録値を優先し、別案件・取消とツリー外の行は含めない', () => {
    const p = rec('P-01', { job: 'A', number: '01', catalog: '規格1' });
    const frame = rec('P-02', {});
    const rows = partListRows([p, frame, rec('P-03', { in_tree: false })], [
      rec('N-01', { part: p.id, no: '01', model: '旧規格' }),
      rec('N-02', { part: p.id, no: '02', job: 'B' }),
      rec('N-03', { part: p.id, no: '03', status: '取消' }),
      rec('N-04', { part: frame.id, no: '04', model: '短', status: '使用中' }),
      rec('N-05', { part: frame.id, no: '05', model: '長', status: '採番' }),
    ]);
    expect(rows.map(r => [r.id, r.number, r.catalog])).toEqual([[p.id, '01', '規格1'], [frame.id, '04', '短'], [frame.id, '05', '長']]);
    expect(frame.number).toBeUndefined();
  });

  it('未採番の型番も残す。別の番号に推測で結び付けない', () => {
    const rows = partListRows([rec('P-01', { catalog: '単品' })], [rec('N-01', { part: 'P-01', no: '別番号' })]);
    expect(rows.map(r => [r.number, r.catalog])).toEqual([['別番号', undefined], ['', '単品']]);
  });
});

const rs = [
  rec('T-01', { title: '親', status: 'doing', section: 'A' }),
  rec('T-02', { title: '子1', status: 'todo', parent: 'T-01', section: 'A', kind: '質問' }),
  rec('T-03', { title: '子2', status: 'done', parent: 'T-01', section: 'A' }),
  rec('T-04', { title: '孫', status: 'todo', parent: 'T-03', section: 'A', tags: ['x', 'y'], est: 3 }),
  rec('T-05', { title: '別', status: 'waiting', section: 'B' }),
  rec('T-06', { title: 'なし', status: 'todo' }),
];

describe('matchFilter', () => {
  it('aidb と同じ演算子で判定する', () => {
    const r = rs[3];
    expect(matchFilter(r, { status: 'todo' }, todo)).toBe(true);
    expect(matchFilter(r, { tags: 'x' }, todo)).toBe(true); // 配列の項目は contains
    expect(matchFilter(r, { tags: { in: ['z', 'y'] } }, todo)).toBe(true);
    expect(matchFilter(r, { est: { gte: 3, lt: 4 } }, todo)).toBe(true);
    expect(matchFilter(r, { est: { gt: 3 } }, todo)).toBe(false);
    expect(matchFilter(r, { kind: { exists: false } }, todo)).toBe(true);
    expect(matchFilter(r, { kind: { ne: '質問' } }, todo)).toBe(true);
    expect(matchFilter(r, { title: { contains: '孫' } }, todo)).toBe(true);
    expect(matchFilter(r, { or: [{ status: 'done' }, { section: 'A' }] }, todo)).toBe(true);
    expect(matchFilter(r, { not: { section: 'A' } }, todo)).toBe(false);
    expect(matchFilter(r, { and: [{ status: 'todo' }, { status: { nin: ['todo'] } }] }, todo)).toBe(false);
  });

  it('人に聞くものは ui.questions に合い、完了していないもの', () => {
    expect(rs.filter((r) => isQuestion(todo, r)).map((r) => r.id)).toEqual(['T-02']);
    expect(isQuestion(todo, { ...rs[1], status: 'done' })).toBe(false);
  });
});

describe('buildDisplay', () => {
  const base = { c: todo, records: rs, titles: new Map<string, string>(), collapsed: new Set<string>(), groupsClosed: new Set<string>(), expandAll: false };
  const ids = (xs: ReturnType<typeof buildDisplay>) => xs.map((x) => (x.kind === 'group' ? `#${x.label}` : `${'.'.repeat(x.depth)}${x.rec.id}${x.dim ? '~' : ''}`));

  it('まとまりの中で親子の字下げにする。空のまとまりは最後', () => {
    const xs = buildDisplay({ ...base, visible: () => true, tree: 'parent', group: 'section' });
    expect(ids(xs)).toEqual(['#A', 'T-01', '.T-02', '.T-03', '..T-04', '#B', 'T-05', '#（なし）', 'T-06']);
  });

  it('合わない親も、合う子孫があれば薄く出す', () => {
    const xs = buildDisplay({ ...base, visible: (r) => r.status === 'todo', tree: 'parent' });
    expect(ids(xs)).toEqual(['T-01~', '.T-02', '.T-03~', '..T-04', 'T-06']);
  });

  it('畳んだ行の子孫と、畳んだまとまりの中は出さない（絞り込み中は開く）', () => {
    const closed = buildDisplay({ ...base, visible: () => true, tree: 'parent', group: 'section', collapsed: new Set(['T-01']), groupsClosed: new Set(['section|B']) });
    expect(ids(closed)).toEqual(['#A', 'T-01', '#B', '#（なし）', 'T-06']);
    const open = buildDisplay({ ...base, visible: () => true, tree: 'parent', collapsed: new Set(['T-01']), expandAll: true });
    expect(open.filter((x) => x.kind === 'row')).toHaveLength(6);
  });

  it('親子が循環していても止まり、全部を1回ずつ出す', () => {
    const loop = [rec('T-11', { title: 'a', parent: 'T-12' }), rec('T-12', { title: 'b', parent: 'T-11' })];
    const xs = buildDisplay({ ...base, records: loop, visible: () => true, tree: 'parent' });
    expect(xs.filter((x) => x.kind === 'row').map((x) => (x.kind === 'row' ? x.rec.id : '')).sort()).toEqual(['T-11', 'T-12']);
  });
});

describe('集計と色', () => {
  it('集計の項目は workflow の状態で、選択肢の順に数える', () => {
    expect(summaryField(todo)).toBe('status');
    expect(summaryField({ ...todo, ui: { ...todo.ui, 'x-agentpwa': { summary: 'kind' } } })).toBe('kind');
    expect(summaryField({ ...todo, ui: { ...todo.ui, 'x-agentpwa': { summary: 'section' } } })).toBe('status'); // select でなければ使わない
    expect(countBy(todo, 'status', rs).map((x) => `${x.value}:${x.n}`)).toEqual(['todo:3', 'doing:1', 'waiting:1', 'done:1']);
  });

  it('状態の色は段階で決める', () => {
    expect(valueColor(todo, 'status', 'doing')).toBe('var(--running)');
    expect(valueColor(todo, 'status', 'done')).toBe('var(--link)');
    expect(valueColor(todo, 'status', 'canceled')).toBe('var(--fg-faint)');
    expect(valueColor(todo, 'status', 'waiting')).toBe('var(--attention)');
  });

  it('親子の項目は ui.tree、無ければ自分への単数の relation が1つだけのとき', () => {
    expect(treeField(todo)).toBe('parent');
    expect(treeField({ ...todo, fields: { ...todo.fields, other: { type: 'relation', target: 'todo', ai: 'rw', human: 'r' } } })).toBeUndefined();
  });
});

describe('ほかのコレクションを混ぜる（ui.children）', () => {
  const part: AidbCollection = {
    name: 'part',
    prefix: 'P',
    count: 0,
    human_create: false,
    human_delete: false,
    fields: { title: { type: 'text', required: true, ai: 'rw', human: 'r' }, parent: { type: 'relation', target: 'part', ai: 'rw', human: 'r' } },
    ui: { tree: 'parent', children: [{ collection: 'todo', via: 'part' }] },
  };
  const parts = [rec('P-01', { title: '全体' }), rec('P-02', { title: '腕', parent: 'P-01' }), rec('P-03', { title: '台', parent: 'P-01' })];
  const todoWithPart: AidbCollection = { ...todo, fields: { ...todo.fields, part: { type: 'relation', target: 'part', ai: 'rw', human: 'rw' } } };
  const todos = [
    rec('T-21', { title: '腕を直す', status: 'todo', part: 'P-02' }),
    rec('T-22', { title: '腕は済み', status: 'done', part: 'P-02' }),
    rec('T-23', { title: '台を探す', status: 'doing', part: 'P-03' }),
  ];
  const base = { c: part, records: parts, titles: new Map<string, string>(), collapsed: new Set<string>(), groupsClosed: new Set<string>(), expandAll: false, tree: 'parent' };
  const ids = (xs: ReturnType<typeof buildDisplay>) => xs.map((x) => (x.kind === 'group' ? `#${x.label}` : x.kind === 'child' ? `${'.'.repeat(x.depth)}+${x.rec.id}` : `${'.'.repeat(x.depth)}${x.rec.id}`));

  it('各行の下に、結び付いたレコードを出す（完了は隠せる）', () => {
    const children = [childSet(todoWithPart, 'part', todos)];
    const xs = buildDisplay({ ...base, visible: () => true, children, childVisible: (cc, r) => !isDoneLike(cc, r) });
    expect(ids(xs)).toEqual(['P-01', '.P-02', '..+T-21', '.P-03', '..+T-23']);
  });

  it('畳んだ親の下には出さない。検索では、混ぜたレコードが合う行も出す', () => {
    const children = [childSet(todoWithPart, 'part', todos)];
    const closed = buildDisplay({ ...base, visible: () => true, children, collapsed: new Set(['P-01']) });
    expect(ids(closed)).toEqual(['P-01']);
    const found = buildDisplay({ ...base, visible: () => false, children, childSearch: (_cc, r) => String(r.title).includes('台を'), expandAll: true });
    expect(ids(found)).toEqual(['P-01', '.P-03', '..+T-23']);
  });

  it('答えの項目と質問の文', () => {
    const c: AidbCollection = { ...todo, fields: { ...todo.fields, detail: { type: 'longtext', ai: 'rw', human: 'r' }, answer: { type: 'longtext', ai: 'r', human: 'rw' }, memo: { type: 'longtext', ai: 'r', human: 'rw' } } };
    expect(answerField(c)).toBe('answer');
    expect(questionTextField(c)).toBe('detail');
    expect(answerField({ ...c, ui: { ...c.ui, 'x-agentpwa': { answer: 'memo' } } })).toBe('memo');
  });

  it('列の並びは好みを先にし、隠した列は出さない。好みに無い新しい列は既定どおり', () => {
    const all = ['id', 'title', 'status', 'kind', 'est'];
    const defaults = ['title', 'status'];
    expect(columnLayout(todo, defaults, all, null)).toEqual({ order: ['title', 'status', 'id', 'kind', 'est'], shown: ['title', 'status'] });
    const p = { columns: ['status', 'title', 'id'], hidden: ['id'] };
    expect(columnLayout(todo, [...defaults, 'kind'], all, p)).toEqual({ order: ['status', 'title', 'id', 'kind', 'est'], shown: ['status', 'title', 'kind'] });
  });
});

function isDoneLike(c: AidbCollection, r: AidbRecord): boolean {
  return !!c.workflow && c.workflow.done.includes(String(r[c.workflow.status]));
}
