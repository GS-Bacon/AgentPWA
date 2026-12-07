import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { App } from './App.tsx';
import { Toast } from './components/common.tsx';
import { StandaloneViewer } from './components/StandaloneViewer.tsx';
import { installClientLog } from './lib/clientLog.ts';
import { connect } from './lib/store.ts';
import { installNotify } from './lib/notify.ts';
import { installSafeArea } from './lib/safeArea.ts';
import { standaloneViewerParams } from './lib/viewer.ts';
import './styles.css';

/** 別のウィンドウで開いたビュワー（/?viewer=…&path=…）なら、その画面だけを出す */
const standalone = standaloneViewerParams();

installClientLog();
// 通知はアプリの画面に任せる（別のウィンドウのビュワーからも出すと二重になる）
if (!standalone) installNotify();
installSafeArea();
connect();
registerSW({ immediate: true });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {standalone ? (
      <>
        <StandaloneViewer sessionId={standalone.sessionId} path={standalone.path} />
        <Toast />
      </>
    ) : (
      <App />
    )}
  </StrictMode>,
);
