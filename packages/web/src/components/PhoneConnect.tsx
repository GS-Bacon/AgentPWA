import { t } from '../lib/lang.ts';
import { useState } from 'react';
import { api } from '../lib/api.ts';

export function PhoneConnect() {
  const [result, setResult] = useState<{ message: string; url?: string; image?: string }>();
  const [busy, setBusy] = useState(false);
  async function check() {
    setBusy(true);
    setResult(undefined);
    try {
      const { url, message } = await api.phoneConnection();
      if (!url) { setResult({ message }); return; }
      const { default: qr } = await import('qrcode-generator');
      const code = qr(0, 'M');
      code.addData(url);
      code.make();
      setResult({ url, message, image: code.createDataURL(4) });
    } catch { setResult({ message: t("接続先を確認できません。Hub と Tailscale を確認してください。", "Check that both the Hub and Tailscale are running.") }); }
    finally { setBusy(false); }
  }
  return <>
    <button className="btn" disabled={busy} onClick={check}>{busy ? t("確認中…", "Checking…") : 'スマホ接続用 QR / Connect phone'}</button>
    {result && <div role="status" style={{ overflowWrap: 'anywhere' }}>
      <p>{result.message}</p>
      {result.image && <img src={result.image} alt={t("接続先の QR コード", "Scan to connect")} style={{maxWidth:'100%'}} />}
      {result.url && <p>{result.url}</p>}
    </div>}
  </>;
}
