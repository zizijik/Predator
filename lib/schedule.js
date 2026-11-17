// 예약 탐색 일정: 시간대별 "가장 최근 예정 시각" 계산, 누락 감지, Windows 작업 스케줄러 등록
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME } from './store.js';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TASK_NAME = process.env.PREDATOR_TASK_NAME || 'predator-weekly-skill-scan';
const WD = ['일', '월', '화', '수', '목', '금', '토'];

function wallParts(date, timeZone) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' });
  const o = {}; for (const p of f.formatToParts(date)) o[p.type] = p.value;
  return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday) };
}
/** 해당 시간대의 벽시계 시각 → 실제 UTC 시각 */
function zonedToUtc(y, mo, d, h, mi, timeZone) {
  let guess = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 3; i++) {
    const w = wallParts(new Date(guess), timeZone);
    const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
    guess += Date.UTC(y, mo - 1, d, h, mi) - asUtc;
  }
  return new Date(guess);
}

/** now 이전(포함)의 가장 최근 예정 시각 */
export function lastSlot(sched, now = new Date()) {
  const w = wallParts(now, sched.timeZone);
  let back = (w.wd - sched.weekday + 7) % 7;
  const base = Date.UTC(w.y, w.mo - 1, w.d);
  for (let k = 0; k < 2; k++) {
    const day = new Date(base - (back + 7 * k) * 86400000);
    const slot = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), sched.hour, sched.minute, sched.timeZone);
    if (slot <= now) return slot;
  }
  return null;
}
export function nextSlot(sched, now = new Date()) {
  const l = lastSlot(sched, now);
  return l ? lastSlot(sched, new Date(l.getTime() + 8 * 86400000)) : null;
}
export function describe(sched) {
  return `매주 ${WD[sched.weekday]}요일 ${String(sched.hour).padStart(2, '0')}:${String(sched.minute).padStart(2, '0')} (${sched.timeZone})`;
}

/** 예약 실행이 필요한지 판단. 컴퓨터가 꺼져 있어 놓친 경우 missed=true */
export function dueCheck(settings, scanState, now = new Date()) {
  if (!settings.schedule.enabled) return { due: false };
  const slot = lastSlot(settings.schedule, now);
  if (!slot) return { due: false };
  const handled = scanState.lastSlotHandled ? new Date(scanState.lastSlotHandled) : null;
  if (handled && handled >= slot) return { due: false, slot };
  // 처음 설치한 경우: 설치 이전 슬롯은 누락으로 보지 않음
  if (!handled && scanState.firstSeenAt && new Date(scanState.firstSeenAt) > slot) return { due: false, slot, initOnly: true };
  const lateMin = (now - slot) / 60000;
  return { due: true, slot, missed: lateMin > 60, lateMin: Math.round(lateMin) };
}

/**
 * Windows 작업 스케줄러 등록: 1시간마다 + 로그온 시 "tick"을 실행.
 * tick은 설정된 요일·시간·시간대를 보고 실제 실행 여부를 결정하므로, 일정 변경 시 재등록이 필요 없고
 * 컴퓨터가 꺼져 있던 동안의 누락분도 다음 tick에서 처리된다. (StartWhenAvailable 사용)
 */
export function registerTask() {
  const node = process.execPath;
  const cli = path.join(APP_DIR, 'cli.js');
  const start = new Date(Date.now() + 120000).toISOString().slice(0, 19);
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>predator: Claude 스킬 주간 탐색 (설정한 요일·시간에만 실제 탐색)</Description></RegistrationInfo>
  <Triggers>
    <TimeTrigger><StartBoundary>${start}</StartBoundary><Enabled>true</Enabled><Repetition><Interval>PT1H</Interval></Repetition></TimeTrigger>
    <LogonTrigger><Enabled>true</Enabled><UserId>${xmlEsc(user)}</UserId><Delay>PT2M</Delay></LogonTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>${xmlEsc(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable><RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit><Enabled>true</Enabled><Hidden>false</Hidden>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEsc(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe'))}</Command><Arguments>--headless "${xmlEsc(node)}" "${xmlEsc(cli)}" tick</Arguments><WorkingDirectory>${xmlEsc(APP_DIR)}</WorkingDirectory></Exec></Actions>
</Task>`;
  const f = path.join(HOME, 'task.xml');
  fs.writeFileSync(f, '\uFEFF' + xml, 'utf16le');
  const r = spawnSync('schtasks.exe', ['/Create', '/TN', TASK_NAME, '/XML', f, '/F'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error('작업 스케줄러 등록 실패: ' + (r.stderr || r.stdout).trim());
  return taskStatus();
}
export function unregisterTask() {
  const r = spawnSync('schtasks.exe', ['/Delete', '/TN', TASK_NAME, '/F'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0;
}
export function taskStatus() {
  // schtasks 출력은 시스템 언어 인코딩(CP949 등)이라 깨질 수 있어 PowerShell 개체로 조회
  const ps = `$ErrorActionPreference='Stop'; try { $t = Get-ScheduledTask -TaskName '${TASK_NAME.replace(/'/g, "''")}'; $i = $t | Get-ScheduledTaskInfo;
[pscustomobject]@{ state = [string]$t.State; args = [string]$t.Actions[0].Arguments; last = if ($i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToString('o') } else { $null }; result = $i.LastTaskResult; next = if ($i.NextRunTime) { $i.NextRunTime.ToString('o') } else { $null } } | ConvertTo-Json -Compress } catch { 'null' }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  let j = null; try { j = JSON.parse((r.stdout || '').trim() || 'null'); } catch {}
  if (!j) return { registered: false };
  return { registered: true, pointsToThisApp: j.args.includes(path.join(APP_DIR, 'cli.js')), state: j.state, lastRun: j.last, lastResult: j.result, nextRun: j.next };
}
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
