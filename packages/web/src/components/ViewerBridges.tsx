// 直接開いたビュワーのタブからの中継のページを、見えない iframe で読み込んでおく（lib/viewerDirect.ts。PC だけ）。
import { useEffect, useMemo } from 'react';
import { useStore } from '../lib/store.ts';
import { bridgeUrls, handleBridgeMessage, setBridge, trackActiveScreen } from '../lib/viewerDirect.ts';

export function ViewerBridges() {
  const folders = useStore((s) => s.info?.folders);
  // マウスの端末（PC）だけ。iPad は今までどおりクリップボード
  const fine = useMemo(() => !window.matchMedia('(pointer: coarse)').matches, []);
  const items = useMemo(() => {
    if (!fine) return [];
    const viewerUrls = (folders ?? []).map((f) => f.viewerUrl);
    const urls = bridgeUrls(viewerUrls, location.protocol);
    // 中継のページ → そのビュワーの URL（添付の「どの HTML で書き込んだか」に出す）
    return urls.map((url) => ({ url, viewerUrl: viewerUrls.find((v) => v && new URL('agentpwa-bridge.html', v).href === url) ?? url }));
  }, [folders, fine]);

  useEffect(() => {
    if (items.length === 0) return;
    trackActiveScreen();
    const onMessage = (e: MessageEvent) => void handleBridgeMessage(e);
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [items.length]);

  if (items.length === 0) return null;
  return (
    <div aria-hidden="true" style={{ position: 'fixed', width: 0, height: 0, overflow: 'hidden', pointerEvents: 'none' }}>
      {items.map(({ url, viewerUrl }) => (
        <iframe
          key={url}
          src={url}
          title="ビュワーの中継"
          tabIndex={-1}
          sandbox="allow-scripts allow-same-origin"
          style={{ width: 0, height: 0, border: 0 }}
          ref={(el) => setBridge(url, el?.contentWindow ?? null, viewerUrl)}
        />
      ))}
    </div>
  );
}
