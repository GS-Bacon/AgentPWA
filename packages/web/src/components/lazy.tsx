// 初めに読み込む JS を小さくするため、すぐには使わない画面（設定・Todo・ファイルビュワー）を別のファイル（chunk）に分け、
// 使うときに読み込む。読み込みは PWA のキャッシュから出るので、すぐに終わる。
// 初めて開くときに待たないよう、起動して少ししたら裏で読み込んでおく（prefetchLazy）。
import { lazy, Suspense, type ComponentProps } from 'react';

const loadSettings = () => import('./Settings.tsx');
const loadFileViewer = () => import('./FileViewer.tsx');
const loadTodoPane = () => import('./todo/TodoPane.tsx');
const loadTodoRefPane = () => import('./todo/TodoRefPane.tsx');

const SettingsLazy = lazy(() => loadSettings().then((m) => ({ default: m.Settings })));
const FileViewerLazy = lazy(() => loadFileViewer().then((m) => ({ default: m.FileViewer })));
const TodoPaneLazy = lazy(() => loadTodoPane().then((m) => ({ default: m.TodoPane })));
const TodoRefPaneLazy = lazy(() => loadTodoRefPane().then((m) => ({ default: m.TodoRefPane })));

export function Settings(p: ComponentProps<typeof import('./Settings.tsx').Settings>) {
  return (
    <Suspense fallback={null}>
      <SettingsLazy {...p} />
    </Suspense>
  );
}

export function FileViewer(p: ComponentProps<typeof import('./FileViewer.tsx').FileViewer>) {
  return (
    <Suspense fallback={null}>
      <FileViewerLazy {...p} />
    </Suspense>
  );
}

export function TodoPane(p: ComponentProps<typeof import('./todo/TodoPane.tsx').TodoPane>) {
  return (
    <Suspense fallback={null}>
      <TodoPaneLazy {...p} />
    </Suspense>
  );
}

export function TodoRefPane(p: ComponentProps<typeof import('./todo/TodoRefPane.tsx').TodoRefPane>) {
  return (
    <Suspense fallback={null}>
      <TodoRefPaneLazy {...p} />
    </Suspense>
  );
}

let prefetched = false;

/**
 * 分けた画面を裏で読み込んでおく（起動のあと、手が空いたときに 1 回だけ）。extra は App.tsx の画面（iPhone 用・iPad / Web 用）。
 * 読み込んでおけば、新しい版を配って古いファイルが無くなったあとでも、開いている画面はそのまま使える
 */
export function prefetchLazy(extra: (() => Promise<unknown>)[] = []): void {
  if (prefetched) return;
  prefetched = true;
  const run = () => {
    for (const load of [loadSettings, loadFileViewer, loadTodoPane, loadTodoRefPane, ...extra]) void load().catch(() => {});
  };
  setTimeout(() => (typeof requestIdleCallback === 'function' ? requestIdleCallback(run, { timeout: 5000 }) : run()), 3000);
}
