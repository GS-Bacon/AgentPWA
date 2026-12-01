import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { App } from './App.tsx';
import { installClientLog } from './lib/clientLog.ts';
import { connect } from './lib/store.ts';
import { installNotify } from './lib/notify.ts';
import './styles.css';

installClientLog();
installNotify();
connect();
registerSW({ immediate: true });

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
