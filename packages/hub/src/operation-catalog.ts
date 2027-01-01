// 許可できる操作だけを列挙する。URL、メソッド、ヘッダーは依頼から受け取らない。
import { HttpError } from './sessions.ts';
import { safeDiagnostic } from './redact.ts';

export type Input = Record<string, unknown>;
type Method = 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE' | 'DEVICE' | 'HUB';

function op(label: string, method: Method, route: string, fields = '', read = false) {
  return { label, method, route, fields: fields.split(' ').filter(Boolean), read: read || method === 'GET' };
}
const device = (label: string, fields = '') => op(label, 'DEVICE', '', 'target ' + fields);
export const catalog: Record<string, ReturnType<typeof op>> = {
  'project.info': op('現在のプロジェクトの設定を参照', 'HUB', '', '', true),
  'project.sessions': op('会話一覧を参照', 'HUB', '', 'offset all', true),
  'project.messages': op('会話を検索・参照', 'HUB', '', 'id q before', true),
  'project.todo': op('関連 Todo を参照', 'HUB', '', 'id collection filter offset', true),
  'project.saveTodo': op('関連 Todo を登録・編集', 'HUB', '', 'id collection rev values'),
  'project.check': op('隔離環境で検証', 'HUB', '', 'kind file'),
  'workspace.add': op('このプロジェクトにフォルダを追加', 'HUB', '', 'workspace'),
  'workspace.replace': op('このプロジェクトの追加フォルダを全置換', 'HUB', '', 'workspace'),
  'projects.list': op('プロジェクト一覧・許可ルート・ごみ箱を共有', 'HUB', '', '', true),
  'project.update': op('プロジェクト設定を変更', 'HUB', '', 'path agent color tags viewerUrl hidden'),
  'project.create': op('プロジェクトを登録・作成', 'POST', '/projects', 'mode path folderName gitInit url machine name agent allowFullAuto defaultPermissionMode'),
  'project.order': op('全プロジェクトの順序を変更', 'PUT', '/projects/order', 'projects'),
  'project.archive': op('プロジェクトのアーカイブ設定を変更', 'HUB', '', 'path agent machine archived'),
  'project.preview': op('ごみ箱への移動範囲を共有', 'POST', '/projects/delete-preview', 'path agent machine', true),
  'project.trash': op('フォルダと全対象AIの登録をごみ箱に移動', 'HUB', '', 'path agent machine revision confirm'),
  'project.restore': op('ごみ箱から復元', 'POST', '/projects/restore', 'id'),
  'project.aidb': op('Todo の DB を準備', 'POST', '/projects/aidb', 'path template'),
  'project.notes': op('プロジェクトの指示文書を共有', 'GET', '/project-notes', 'path agent'),
  'folders.list': op('フォルダ一覧を共有', 'GET', '/fs/dirs', 'path machine'),
  'agent.defaults': op('AI の既定値を変更', 'PATCH', '/agent-defaults', 'agent model effort chrome'),
  'agent.models': op('モデル一覧を共有', 'GET', '/agents/:agent/models', 'agent'),
  'settings.read': op('AI 既定値・利用枠・通知設定を共有', 'HUB', '', '', true),
  'machine.list': op('実行先と接続状態を共有', 'GET', '/machines'),
  'machine.save': op('SSH 実行先を登録・変更（実行コマンドを含む）', 'POST', '/machines', 'id name host os roots claudePath codexPath runnerCommand'),
  'machine.delete': op('SSH 実行先を削除', 'DELETE', '/machines/:id', 'id'),
  'access.read': op('アクセス許可と申請一覧を共有', 'HUB', '', '', true),
  'access.personal': op('本人専用に切り替える（ホストPCのみ）', 'POST', '/access/personal', 'login'),
  'access.allow': op('Hub の利用者を追加（全機能へのアクセス）', 'POST', '/access/allow', 'login'),
  'access.revoke': op('Hub へのアクセスを取り消す', 'POST', '/access/revoke', 'login'),
  'access.dismiss': op('アクセス申請を非表示にする', 'POST', '/access/dismiss', 'login'),
  'phone.connection': op('スマホの接続先を共有', 'GET', '/phone-connection'),
  'notify.desktop': op('ホストPCの通知を変更', 'PATCH', '/notify', 'desktop'),
  'notify.test': op('ホストPCにテスト通知', 'POST', '/notify/test-desktop'),
  'session.list': op('全会話の一覧・タイトルを共有', 'HUB', '', '', true),
  'session.handoff': op('会話へ申し送り', 'HUB', '', 'id topic text'),
  'session.send': op('会話へ即時連絡', 'HUB', '', 'id text'),
  'session.create': op('会話を作成して依頼を送る', 'POST', '/sessions', 'agent cwd job model effort permissionMode title prompt'),
  'session.update': op('会話の設定を変更', 'PATCH', '/sessions/:id', 'id title archived muteUntil pinned unread later'),
  'session.delete': op('会話と履歴を完全に削除（元に戻せません）', 'DELETE', '/sessions/:id', 'id'),
  'session.resume': op('会話を再開', 'POST', '/sessions/:id/resume', 'id'),
  'session.stop': op('待機中の会話を停止', 'POST', '/sessions/:id/stop', 'id'),
  'session.fork': op('会話を分岐', 'POST', '/sessions/:id/fork', 'id messageId'),
  'session.job': op('会話の案件を設定', 'POST', '/sessions/:id/job', 'id job'),
  'session.read': op('既読位置を変更', 'POST', '/sessions/:id/read', 'id seq'),
  'session.action': op('会話のモデル・権限・巻き戻しを変更', 'POST', '/sessions/:id/action', 'id type mode model effort messageId restore'),
  'session.search': op('指定した会話の検索結果を共有', 'POST', '/sessions/:id/search', 'id q kind since archived', true),
  'session.mentions': op('会話のファイル・参照候補を共有', 'GET', '/sessions/:id/mentions', 'id q'),
  'output.link': op('成果物と Todo を関連付ける', 'POST', '/sessions/:id/outputs', 'id path db todo'),
  'file.info': op('ファイル情報を共有', 'GET', '/sessions/:id/file-info', 'id path'),
  'file.reveal': op('ホストPCでファイルの場所を開く', 'POST', '/sessions/:id/reveal', 'id path'),
  'viewer.read': op('ビュワーの保存値を共有', 'GET', '/sessions/:id/viewer-store', 'id path key'),
  'viewer.write': op('ビュワーの保存値を変更', 'PUT', '/sessions/:id/viewer-store', 'id path key value'),
  'todo.schema': op('Todo の項目定義を共有', 'GET', '/aidb/:db/describe', 'db'),
  'todo.list': op('Todo の一覧を共有', 'GET', '/aidb/:db/c/:collection', 'db collection filter sort fields limit offset'),
  'todo.read': op('Todo の内容を共有', 'GET', '/aidb/:db/r/:id', 'db id'),
  'todo.refs': op('Todo の関連セッションを共有', 'GET', '/aidb-refs/:db/:id', 'db id'),
  'todo.create': op('Todo を作成', 'POST', '/aidb/:db/c/:collection', 'db collection values'),
  'todo.update': op('Todo を変更', 'PATCH', '/aidb/:db/r/:id', 'db id rev values'),
  'todo.view': op('Todo の共有表示設定を変更', 'PUT', '/aidb-prefs/:db/:collection', 'db collection prefs'),
  'todo.preferences': op('Todo の表示設定を共有', 'GET', '/aidb-prefs/:db/:collection', 'db collection'),
  'device.todo': device('この端末で Todo を開く', 'db path agent collection id'),
  'device.assist': device('本人の操作が必要な画面を開く', 'action'),
  'device.read': device('この端末の通知・表示とキー設定を共有'),
  'device.notify': device('この端末の通知を変更', 'events rules inApp system'),
  'device.push': device('この端末のプッシュ通知を操作', 'action'),
  'device.shortcut': device('この端末のキー設定を変更', 'id combo reset'),
  'device.layout': device('この端末のペインを操作', 'action pane other zone width delta index open projectKey groupedProjects collapsed'),
  'device.open': device('この端末で会話を開く', 'sessionId'),
  'device.settings': device('この端末で設定を開く', 'tab'),
  'device.archive': device('この端末のアーカイブ一覧を開閉', 'open'),
};

export function object(value: unknown): value is Input {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function fields(input: unknown, keys: string[]): asserts input is Input {
  if (!object(input) || Object.keys(input).some(key => !keys.includes(key))) throw new HttpError(400, '指定項目が正しくありません');
}

// 判定や表示で省略・置換が必要な値は、依頼そのものを断る。
export function sensitive(value: unknown, depth = 0): boolean {
  if (depth > 16) return true;
  if (typeof value === 'number' && !Number.isFinite(value)) return true;
  if (typeof value === 'string') return safeDiagnostic(value) !== value || /[\u202a-\u202e\u2066-\u2069]|-----BEGIN .*PRIVATE KEY|https?:\/\/[^\s/]+@/i.test(value);
  if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) =>
    /token|secret|password|credential|authorization|cookie|api[_-]?key|private[_-]?key|^(__proto__|constructor|prototype)$/i.test(k)
    || sensitive(k, depth + 1) || sensitive(v, depth + 1));
  return false;
}

export function requestFor(operation: string, input: Input) {
  const { method, route } = catalog[operation];
  const body = { ...input };
  const url = '/api' + route.replace(/:(\w+)/g, (_, key: string) => {
    const value = body[key];
    if (typeof value !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(value)) throw new HttpError(400, '対象の ID が不正です');
    delete body[key];
    return value;
  });
  const query = new URLSearchParams();
  if (method === 'GET') {
    for (const [key, value] of Object.entries(body)) query.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
  }
  if (operation === 'todo.update') {
    if (!Number.isSafeInteger(input.rev)) throw new HttpError(400, 'rev を指定してください');
    query.set('if_rev', String(input.rev));
  }
  const values = operation === 'todo.create' || operation === 'todo.update';
  if (values && !object(input.values)) throw new HttpError(400, 'values を指定してください');
  return { method, url: url + (query.size ? '?' + query : ''), payload: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(values ? input.values : body) };
}
