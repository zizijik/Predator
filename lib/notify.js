// 알림: Windows 토스트 알림(PowerShell 내장 API) + 앱 안의 "새 추천" 배지
import { spawnSync } from 'node:child_process';
import { log } from './store.js';

export function windowsToast(title, body) {
  if (process.platform !== 'win32') return { ok: false, reason: 'Windows가 아님' };
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const xml = `<toast><visual><binding template="ToastGeneric"><text>${esc(title)}</text><text>${esc(body)}</text></binding></visual></toast>`;
  const script = `
$ErrorActionPreference='Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml([Console]::In.ReadToEnd())
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { input: xml, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (r.status !== 0) { log('알림 실패: ' + r.stderr); return { ok: false, reason: (r.stderr || '').slice(0, 200) }; }
  return { ok: true };
}
