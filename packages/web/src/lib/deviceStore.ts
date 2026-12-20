// Hub に送る前の添付と送信内容はこのオリジンの端末内だけに置く。
type Bucket = 'files' | 'outbox';
let opening: Promise<IDBDatabase> | undefined;
function database() {
  return opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open('agentpwa-compose',1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('files');
      r.result.createObjectStore('outbox');
    };
    r.onerror = () => reject(r.error);
    r.onsuccess = () => resolve(r.result);
  });
}

export async function deviceOp<T>(bucket: Bucket, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(bucket,'readwrite');
    tx.onabort = () => reject(tx.error);
    const request = op(tx.objectStore(bucket));
    tx.oncomplete = () => resolve(request.result);
  });
}
