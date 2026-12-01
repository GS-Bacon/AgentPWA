// Hub のPCに直接出すデスクトップ通知（docs/architecture.md の 5.3）。いまは Windows のトーストだけ。
// 依存のパッケージを増やさず、Windows PowerShell から WinRT の ToastNotificationManager を呼ぶ。
// - 送り手の名前: HKCU\Software\Classes\AppUserModelId\AgentPWA.Hub に DisplayName（と IconUri）を書いて「AgentPWA」として出す
// - 押したとき: activationType="protocol" で、PWA の URL を既定のブラウザで開く
// - 中身は base64 の JSON を環境変数で渡す（PowerShell 5.1 はスクリプトの文字コードを取り違えるので、スクリプトは ASCII だけにする）
import { spawn } from 'node:child_process';
import fs from 'node:fs';

export const TOAST_APP_ID = 'AgentPWA.Hub';

export interface DesktopToast {
  title: string;
  body: string;
  /** 押したときに開く URL（http / https） */
  url: string;
  /** 同じ tag のトーストは置き換える（64 文字まで） */
  tag: string;
}

/** トーストの XML（テキストは XML の文字参照にする） */
export function toastXml(t: Pick<DesktopToast, 'title' | 'body' | 'url'>): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  // Windows のトーストは長い文を切るので、送る前に短くする
  const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const body = t.body ? `<text>${esc(cut(t.body, 300))}</text>` : '';
  return `<toast activationType="protocol" launch="${esc(t.url)}"><visual><binding template="ToastGeneric"><text>${esc(cut(t.title, 120))}</text>${body}</binding></visual><audio src="ms-winsoundevent:Notification.Default"/></toast>`;
}

/** Windows のトーストの tag は 64 文字まで（超えると例外になる） */
export function toastTag(tag: string): string {
  return tag.length <= 64 ? tag : tag.slice(0, 64);
}

const SCRIPT = `
$ErrorActionPreference = 'Stop'
$d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AGENTPWA_TOAST)) | ConvertFrom-Json
$key = "HKCU:\\Software\\Classes\\AppUserModelId\\$($d.appId)"
if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
Set-ItemProperty -Path $key -Name DisplayName -Value $d.appName
if ($d.icon) { Set-ItemProperty -Path $key -Name IconUri -Value $d.icon }
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml($d.xml)
$t = New-Object Windows.UI.Notifications.ToastNotification $x
$t.Tag = $d.tag
$t.Group = 'agentpwa'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($d.appId).Show($t)
`;

export interface DesktopNotifierOptions {
  /** トーストの送り手のアイコン（png の絶対パス。無ければ付けない） */
  iconPath?: string;
  /** 試験用: 既定は process.platform */
  platform?: NodeJS.Platform;
  /** 試験用: PowerShell を起動する代わりに呼ぶ */
  run?: (payload: string) => Promise<void>;
}

/** Windows のトーストを出す。同時に何個も PowerShell を起動しないよう、1件ずつ順に出す */
export class DesktopNotifier {
  readonly available: boolean;
  private queue: Promise<void> = Promise.resolve();
  private iconPath?: string;
  private runImpl: (payload: string) => Promise<void>;

  constructor(opts: DesktopNotifierOptions = {}) {
    this.available = (opts.platform ?? process.platform) === 'win32';
    this.iconPath = opts.iconPath && fs.existsSync(opts.iconPath) ? opts.iconPath : undefined;
    this.runImpl = opts.run ?? runPowerShell;
  }

  /** トーストを出す。出せたら true（失敗は警告にする） */
  show(t: DesktopToast): Promise<boolean> {
    if (!this.available) return Promise.resolve(false);
    const payload = Buffer.from(
      JSON.stringify({ appId: TOAST_APP_ID, appName: 'AgentPWA', icon: this.iconPath ?? '', tag: toastTag(t.tag), xml: toastXml(t) }),
    ).toString('base64');
    const done = this.queue.then(() => this.runImpl(payload));
    this.queue = done.catch(() => undefined);
    return done.then(
      () => true,
      (e: Error) => {
        console.warn(`[hub] Windows の通知を出せませんでした: ${e.message}`);
        return false;
      },
    );
  }
}

function runPowerShell(payload: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const exe = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
    const child = spawn(fs.existsSync(exe) ? exe : 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      env: { ...process.env, AGENTPWA_TOAST: payload },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (b: Buffer) => {
      if (err.length < 2000) err += b.toString();
    });
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(err.trim().split(/\r?\n/)[0] || `PowerShell が ${code} で終わりました`));
    });
  });
}
