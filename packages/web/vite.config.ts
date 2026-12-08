import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

// 開発時は Vite（127.0.0.1:5173）が /api と /ws を Hub に中継する
const hub = `http://127.0.0.1:${process.env.AGENTPWA_PORT ?? 8787}`;

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'AgentPWA',
        short_name: 'AgentPWA',
        description: 'Claude と Codex のセッションをまとめて操作する',
        lang: 'ja',
        display: 'standalone',
        background_color: '#0d1117',
        theme_color: '#151b23',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Web Push の受け取り（public/push-sw.js。docs/architecture.md の 5.3）
        importScripts: ['push-sw.js'],
        navigateFallback: '/index.html',
        // /files/ はファイルビュワーの iframe が開く。index.html を返さないようにする
        navigateFallbackDenylist: [/^\/api\//, /^\/ws/, /^\/files\//, /^\/aidb-files\//],
      },
    }),
  ],
  build: {
    rollupOptions: {
      output: {
        // 版を上げても変わらないライブラリは別のファイルにして、ブラウザと PWA のキャッシュを使い回す
        manualChunks(id) {
          // workbox-window（Service Worker の登録）は小さいので、Vite の既定の分け方に任せる
          if (!id.includes('node_modules') || id.includes('workbox-window')) return undefined;
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react';
          // 残りは Markdown の表示（react-markdown・remark-gfm とその依存）。会話を出すときに読み込む
          return 'markdown';
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: hub },
      '/ws': { target: hub, ws: true },
      '/files': { target: hub },
    },
  },
  preview: { host: '127.0.0.1' },
});
