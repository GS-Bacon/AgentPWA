import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { english } from './lib/lang.ts';
import { App } from './App.tsx';
import { Toast } from './components/common.tsx';
import { HoverCardHost } from './components/HoverCard.tsx';
import { installClientLog } from './lib/clientLog.ts';
import { connect } from './lib/store.ts';
import { installNotify } from './lib/notify.ts';
import { installSafeArea } from './lib/safeArea.ts';
import { installViewport } from './lib/viewport.ts';
import { standaloneViewerParams } from './lib/viewer.ts';
import './styles.css';

/** 別のウィンドウで開いたビュワー（/?viewer=…&path=…）なら、その画面だけを出す */
const standalone = standaloneViewerParams();
// 別のウィンドウのビュワーでしか使わないので、使うときだけ読み込む
const StandaloneViewer = lazy(() => import('./components/StandaloneViewer.tsx').then((m) => ({ default: m.StandaloneViewer })));

if (english) document.documentElement.lang = 'en';
installClientLog();
// 通知はアプリの画面に任せる（別のウィンドウのビュワーからも出すと二重になる）
if (!standalone) installNotify();
installSafeArea();
installViewport();
connect();
registerSW({ immediate: true });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {standalone ? (
      <>
        <Suspense fallback={null}>
          <StandaloneViewer sessionId={standalone.sessionId} path={standalone.path} />
        </Suspense>
        <Toast />
        <HoverCardHost />
      </>
    ) : (
      <App />
    )}
  </StrictMode>,
);
