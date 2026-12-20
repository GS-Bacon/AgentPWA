import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

// 開発時は Vite（127.0.0.1:5173）が /api と /ws を Hub に中継する
const hub = `http://127.0.0.1:${process.env.AGENTPWA_PORT ?? 8787}`;

// Vite のライセンス一覧には別ビルドの Worker が含まれないので、同梱の原文も配布する
function previewLicenses() {
  const resolve = createRequire(import.meta.url).resolve;
  const files: Record<string, string[]> = {
    'occt-import-js': ['dist/license.occt-import-js.txt', 'dist/license.occt.txt'],
    'dxf-parser': ['LICENSE'], loglevel: ['LICENSE-MIT'], papaparse: ['LICENSE'],
    fflate: ['LICENSE'], saxes: [], xmlchars: ['LICENSE'],
  };
  return Object.entries(files).map(([name, names]) => {
    const path = resolve(name + '/package.json');
    const pkg = JSON.parse(readFileSync(path, 'utf8'));
    return [name + ' ' + pkg.version + ' (' + pkg.license + ')', pkg.repository?.url ?? pkg.repository,
      ...names.map(file => readFileSync(join(dirname(path), file), 'utf8'))].join('\n');
  }).join('\n\n');
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'preview-licenses',
      apply: 'build',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'preview-licenses.txt', source: previewLicenses() });
      },
    },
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
        // CAD 変換用の WASM と 3D ライブラリは対象ファイルを開いたときだけ取得する
        globIgnores: ['**/occt-import-js-*.wasm', '**/three-*.js', '**/three.module-*.js'],
        // Web Push の受け取り（public/push-sw.js。docs/architecture.md の 5.3）
        importScripts: ['push-sw.js'],
        navigateFallback: '/index.html',
        // /files/ はファイルビュワーの iframe が開く。index.html を返さないようにする
        navigateFallbackDenylist: [/^\/api\//, /^\/ws/, /^\/files\//, /^\/aidb-files\//],
      },
    }),
  ],
  build: {
    license: { fileName: 'licenses.txt' },
    rollupOptions: {
      output: {
        // 版を上げても変わらないライブラリは別のファイルにして、ブラウザと PWA のキャッシュを使い回す
        manualChunks(id) {
          // workbox-window（Service Worker の登録）は小さいので、Vite の既定の分け方に任せる
          if (!id.includes('node_modules') || id.includes('workbox-window')) return undefined;
          if (/[\\/]node_modules[\\/]three[\\/]/.test(id)) return 'three';
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react';
          // 残りは Markdown の表示（react-markdown・remark-gfm とその依存）。会話を出すときに読み込む
          return 'markdown';
        },
      },
    },
  },
  worker: { format: 'es' },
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
