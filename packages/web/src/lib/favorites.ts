export interface Favorite {
  id: string;
  scope: string;
  name: string;
  text: string;
}

export function parseFavorites(raw: string | null): Favorite[] {
  const rows: unknown = JSON.parse(raw ?? '[]');
  if (!Array.isArray(rows) || !rows.every(r => r && ['id','name','scope','text'].every(k => typeof r[k] === 'string'))) {
    throw Error('お気に入りを読み込めません');
  }
  return rows;
}

export function findFavorites(rows: Favorite[], scope: string, query: string) {
  const q = query.trim().toLowerCase();
  return rows.filter(r => (!r.scope || r.scope === scope) && (r.name + '\n' + r.text).toLowerCase().includes(q));
}
