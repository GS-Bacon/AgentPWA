import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { limit, type Format, type Reply, type Sheet } from './format.ts';
import { ViewerMode } from '../ViewerMode.tsx';
import { previewQueue } from '../../lib/previewQueue.ts';
import './product.css';

const schedule = previewQueue();
const ModelCanvas = lazy(() => import('./ModelCanvas.tsx'));

export default function ProductPreview({ url, size, format, source }: {
  url: string; size: number; format: Format; source: ReactNode;
}) {
  const [result, setResult] = useState<Reply>();
  const [raw, setRaw] = useState(false);
  useEffect(() => {
    setResult(undefined);
    return schedule(done => {
      let worker: Worker;
      try {
        limit(size, format);
        worker = new Worker(new URL('./preview.worker.ts', import.meta.url), { type: 'module' });
      } catch (err) {
        setResult({ kind: 'error', message: String(err) });
        done();
        return () => {};
      }
      function stop() { worker.terminate(); clearTimeout(timer); done(); }
      const timer = setTimeout(() => {
        stop();
        setResult({ kind: 'error', message: '解析が 90 秒を超えたため中止しました。' });
      }, 90000);
      worker.onmessage = (e: MessageEvent<Reply>) => { stop(); setResult(e.data); };
      worker.onerror = () => { stop(); setResult({ kind: 'error', message: '解析を開始できません。再読み込みしてください。' }); };
      try { worker.postMessage({ url, format }); }
      catch { stop(); setResult({ kind: 'error', message: '解析を開始できません。' }); }
      return stop;
    });
  }, [url, size, format]);

  const loading = <div className="empty" role="status">{format.toUpperCase()} を読み込み中…</div>;
  return <>
    {source && <ViewerMode source={raw} change={setRaw} />}
    {raw ? source : !result ? loading : result.kind === 'error' ? (
      <div className="empty" role="alert">{result.message}<a className="btn" href={url + '?download=1'} download>ダウンロード</a></div>
    ) : result.kind === 'table' ? <Table sheets={result.sheets} excel={format === 'xlsx'} /> :
      <Suspense fallback={loading}><ModelCanvas model={result} drawing={format === 'dxf'} /></Suspense>}
  </>;
}

function Table({ sheets, excel }: { sheets: Sheet[]; excel: boolean }) {
  const [index, setIndex] = useState(0);
  const [page, setPage] = useState(0);
  const { rows, truncated } = sheets[index];
  const cols = Math.max(0, ...Array.from(rows, r => r?.length ?? 0));
  const start = page * 100;
  return <>
    <div className="viewer-toolbar product-bar">
      {excel && <select className="select" value={index} aria-label="シート" onChange={e => { setIndex(+e.target.value); setPage(0); }}>
        {sheets.map((s, i) => <option key={i} value={i}>{s.name}</option>)}
      </select>}
      {rows.length > 100 && <>
        <button className="btn btn-sm" disabled={!page} onClick={() => setPage(page - 1)}>前へ</button>
        <span>{start + 1}〜{Math.min(start + 100, rows.length)} 行</span>
        <button className="btn btn-sm" disabled={start + 100 >= rows.length} onClick={() => setPage(page + 1)}>次へ</button>
      </>}
      <span>{truncated ? '先頭 1,000 行・64 列まで' : rows.length + ' 行 × ' + cols + ' 列'}</span>
      {excel && <span>保存済みの値のみ（書式・再計算なし）</span>}
    </div>
    {!cols ? <div className="empty">データがありません</div> :
      <div className="viewer-scroll" key={index + '-' + page}>
        <table className="product-table"><tbody>
          {Array.from(rows.slice(start, start + 100), (row, i) =>
            <tr key={i}><th scope="row">{start + i + 1}</th>
              {Array.from({ length: cols }, (_, j) => <td key={j}>{row?.[j]}</td>)}
            </tr>)}
        </tbody></table>
      </div>}
  </>;
}
