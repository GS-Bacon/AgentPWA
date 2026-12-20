// 公開用の構造だけを組み直す。自由記述や拡張フィールドは転記しない。
import { isDeepStrictEqual } from 'node:util';

const tables = new Set(['todo','decision','knowledge','order']);
const fields = new Set(('title status priority due tags detail blocked_by assignee memo question answer context decision consequences related topic body source verified item part_no supplier quantity unit_price needed_by approved url note').split(' '));
const options = new Set(('todo doing done canceled high mid low proposed accepted rejected superseded draft requested ordered delivered').split(' '));
const types = new Set(('text longtext number select multiselect list checkbox date relation url').split(' '));
const metadata = new Set(['id','rev','created_at','updated_at']);
const ensure = ok => { if (!ok) throw new Error('共有できない形式、権限、または未解決の参照があります'); };
function alias(values, safe, key) {
  ensure(Array.isArray(values) && values.length <= 128 && new Set(values).size === values.length);
  const names = new Map(values.map((v,i) => {
    ensure(typeof v === 'string' && v.length > 0);
    return [v, safe.has(v) ? v : key + (i + 1)];
  }));
  return v => { ensure(names.has(v)); return names.get(v); };
}

export function portable(schemas) {
  ensure(Array.isArray(schemas) && schemas.length && schemas.length <= 20);
  const table = alias(schemas.map(s=>s.name), tables, 'table');
  const names = new Map(schemas.map(s=>[s.name, alias(Object.keys(s.fields), fields, 'field')]));
  const result = schemas.map((s,i) => {
    const name = table(s.name);
    const prefix = ({todo:'T',decision:'D',knowledge:'K',order:'PO'})[name] ?? 'X'+String.fromCharCode(65+i);
    const out = {name, prefix, fields:{}};
    const field = names.get(s.name);
    const choices = new Map();
    ensure(!s.unique && Object.keys(s.fields).length > 0);
    for (const k of ['human_create','human_delete']) if (k in s) {
      ensure(typeof s[k] === 'boolean');
      out[k] = s[k];
    }
    for (const [k,f] of Object.entries(s.fields)) {
      ensure(types.has(f.type));
      const copy = out.fields[field(k)] = {type:f.type};
      for (const p of ['human','ai']) if (p in f) {
        ensure(['r','rw'].includes(f[p]));
        copy[p] = f[p];
      }
      for (const p of ['multiple','required','integer']) if (p in f) {
        ensure(typeof f[p] === 'boolean');
        copy[p] = f[p];
      }
      if (f.type === 'relation' && f.target) copy.target = table(f.target);
      if (['select','multiselect'].includes(f.type)) {
        const convert = alias(f.options, options, 'option');
        choices.set(k, convert);
        copy.options = f.options.map(convert);
        if (f.default !== undefined) copy.default = Array.isArray(f.default) ? f.default.map(convert) : convert(f.default);
      }
      if (f.type === 'checkbox' && typeof f.default === 'boolean') copy.default = f.default;
    }
    if (s.workflow) {
      const w = s.workflow;
      const convert = choices.get(w.status);
      ensure(convert);
      out.workflow = {status:field(w.status), open:w.open.map(convert), done:w.done.map(convert)};
      if (w.active) out.workflow.active = convert(w.active);
      for (const k of ['assignee','blocked_by']) if (w[k]) out.workflow[k] = field(w[k]);
      if (w.sort) out.workflow.sort = w.sort.split(',').map(field).join(',');
    }
    if (s.ui) {
      const u = s.ui;
      const view = out.ui = {};
      for (const k of ['title','tree','group_by']) if (u[k]) view[k]=field(u[k]);
      if (u.columns) view.columns = u.columns.map(c=>metadata.has(c) ? c : field(c));
      if (u.children) view.children = u.children.map(c=>({collection:table(c.collection), via:names.get(c.collection)(c.via)}));
      if (Number.isSafeInteger(u.order) && Math.abs(u.order) < 1000) view.order = u.order;
      if (u.questions) view.questions = Object.fromEntries(Object.entries(u.questions).map(([k,v]) => {
        ensure(typeof v?.exists === 'boolean' && Object.keys(v).length === 1);
        return [field(k),{exists:v.exists}];
      }));
    }
    return out;
  });
  return {format:'agentpwa-template-v1', tables:result};
}

export function validate(data) {
  ensure(isDeepStrictEqual(portable(data.tables), data));
  return data;
}
