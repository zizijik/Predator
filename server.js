// predator 로컬 서버: 127.0.0.1 전용. 화면 제공 + 실제 설치를 수행하는 API
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readState, updateState, addHistory, HOME, log, redact, DEFAULT_SETTINGS } from './lib/store.js';
import { runScan, reanalyze, recoverStaleScan } from './lib/scan.js';
import { checkUpdates } from './lib/updates.js';
import { tick } from './lib/tick.js';
import { approve, reject, restore, removeSkill, replacementPlan, verifyAll } from './lib/installer.js';
import { detectInstalled, skillsRoot, manifest, similarity } from './lib/skills.js';
import { saveToken, hasToken, clearTokenCache } from './lib/secret.js';
import { describe, nextSlot, lastSlot, registerTask, unregisterTask, taskStatus, dueCheck } from './lib/schedule.js';
import { claudeVersion, findClaude } from './lib/claude.js';
import { windowsToast } from './lib/notify.js';
import { runBench } from './lib/bench.js';
import { rateInfo } from './lib/github.js';

process.on('uncaughtException', (e) => { log('예상하지 못한 오류(서버 종료): ' + (e.stack || e)); console.error(e); process.exit(1); });
process.on('unhandledRejection', (e) => { log('처리되지 않은 오류: ' + (e?.stack || e)); console.error(e); });

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PREDATOR_PORT || 4317);
const CSRF = crypto.randomBytes(24).toString('hex'); // 다른 웹사이트가 이 서버에 설치 요청을 보내지 못하게 함
let CLAUDE_VER = null;
let scanPromise = null;
let updateJob = null; // 업데이트만 따로 확인할 때 진행 상태
const benchJobs = {};

function installedView(s) {
  const det = detectInstalled(s.settings);
  const nameCount = {};
  for (const d of det) nameCount[d.name] = (nameCount[d.name] || 0) + 1;
  return det.map(d => {
    const meta = d.kind === 'managed-root' ? s.installed[d.dirName] : null;
    const byPredator = meta?.installedBy === 'predator';
    let userModified = [];
    if (byPredator && meta.manifest) { try { const cur = manifest(d.dir); userModified = Object.keys(cur).filter(f => meta.manifest[f] !== cur[f]); } catch {} }
    const upInfo = s.updates?.results?.[d.dirName] || null;
    const upd = Object.values(s.recommendations).find(r => r.kind === 'update' && r.updateOf === d.dirName && ['new', 'failed'].includes(r.status));
    const similar = det.filter(o => o !== d && similarity(`${d.name} ${d.description}`, `${o.name} ${o.description}`) > 0.2).map(o => o.name).slice(0, 5);
    return {
      ...d, bodyPreview: undefined,
      origin: byPredator ? 'predator' : { 'managed-root': '외부 설치', symlink: '외부 설치(링크)', plugin: '플러그인', synced: 'claude.ai 동기화' }[d.kind],
      explanation: s.explanations[d.hash] || null,
      version: meta?.source?.commitSha || d.commit || d.version || (upInfo?.installedTreeSha ? '폴더 해시 ' + upInfo.installedTreeSha : null),
      sourceUrl: meta?.source?.url || upInfo?.repoUrl || null, sourceRepo: meta?.source?.repo || upInfo?.repo || null,
      updateInfo: upInfo, managedBy: upInfo?.manager || null,
      installedAt: meta?.installedAt || d.installedAt || null,
      lastVerifiedAt: meta?.lastVerifiedAt || null,
      verify: meta?.verify || (s.lastProbe?.ok ? { status: s.lastProbe.skills.includes(d.name) || s.lastProbe.skills.includes(d.dirName) ? 'verified' : 'not_seen', at: s.lastProbe.at } : null),
      update: upd ? { recId: upd.id, commitSha: upd.skill.commitSha, date: upd.skill.commitDate } : null,
      userModified, similar, nameConflict: nameCount[d.name] > 1,
      opId: meta?.opId || null,
    };
  });
}

// 작업 스케줄러 조회는 PowerShell을 실행해 느리므로 1분간 재사용
let taskCache = { at: 0, v: null };
function cachedTaskStatus(force = false) {
  if (force || !taskCache.v || Date.now() - taskCache.at > 60000) taskCache = { at: Date.now(), v: taskStatus() };
  return taskCache.v;
}

function stateView() {
  if (!scanPromise) recoverStaleScan();
  const s = readState();
  const sched = s.settings.schedule;
  const recs = Object.values(s.recommendations).sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
  return {
    settings: s.settings, defaults: DEFAULT_SETTINGS, home: HOME, skillsRoot: skillsRoot(s.settings),
    env: { claudeVersion: CLAUDE_VER, claudeBin: !!findClaude(), platform: process.platform, node: process.version, hasToken: hasToken() },
    scan: { ...s.scan, runs: s.scan.runs.slice(0, 15), running: !!scanPromise || s.scan.running },
    github: { ...s.github, rateLimit: rateInfo('core') || s.github.rateLimit },
    schedule: { text: describe(sched), next: sched.enabled ? nextSlot(sched)?.toISOString() : null, last: lastSlot(sched)?.toISOString(), due: dueCheck(s.settings, s.scan), task: cachedTaskStatus() },
    unseen: s.unseenRecommendations,
    updates: { ...(s.updates || {}), running: !!updateJob, step: updateJob?.step || null },
    recommendations: recs.map(r => ({ ...r, plan: ['new', 'failed'].includes(r.status) ? replacementPlan(r, s) : null })),
    installed: installedView(s),
    history: s.history.slice(0, 300),
    operations: Object.values(s.operations).sort((a, b) => (b.startedAt > a.startedAt ? 1 : -1)).slice(0, 100),
    lastProbe: s.lastProbe || null,
    bench: benchJobs,
  };
}

async function body(req) {
  let b = ''; for await (const c of req) { b += c; if (b.length > 1e6) throw new Error('요청이 너무 큽니다'); }
  return b ? JSON.parse(b) : {};
}
function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }

const routes = {
  'GET /api/state': () => stateView(),
  'POST /api/scan': () => {
    if (scanPromise) return { ok: false, reason: '이미 탐색 중입니다' };
    scanPromise = runScan({ trigger: 'manual' }).finally(() => { scanPromise = null; });
    return { ok: true, started: true };
  },
  'POST /api/updates/check': () => {
    if (scanPromise) return { ok: false, reason: scanPromise === updateJob?.promise ? '이미 업데이트를 확인 중입니다' : '탐색이 진행 중입니다. 탐색에 업데이트 확인이 포함되어 있습니다.' };
    updateJob = { step: '시작', startedAt: new Date().toISOString() };
    updateJob.promise = scanPromise = checkUpdates({ progress: (t) => { if (updateJob) updateJob.step = t; } })
      .catch(e => { log('업데이트 확인 오류 ' + e.stack); updateState(s => { s.updates = { ...(s.updates || {}), lastCheck: new Date().toISOString(), lastError: e.message }; }); })
      .finally(() => { scanPromise = null; updateJob = null; });
    return { ok: true, started: true };
  },
  'POST /api/recs/:id/approve': (p, b) => approve(p.id, { mode: b.mode, removeTargets: b.removeTargets || [] }),
  'POST /api/recs/:id/reanalyze': (p) => reanalyze(p.id),
  'POST /api/recs/:id/reject': (p, b) => reject(p.id, b.reason || ''),
  'POST /api/recs/:id/bench': (p, b) => {
    const jid = p.id + ':' + Date.now();
    benchJobs[jid] = { status: 'running', recId: p.id, startedAt: new Date().toISOString() };
    runBench({ recId: p.id, baselineDirName: b.baseline, task: b.task, inputFile: b.inputFile, reps: b.reps, allowScripts: !!b.allowScripts })
      .then(r => { benchJobs[jid] = { status: 'done', recId: p.id, result: r }; })
      .catch(e => { benchJobs[jid] = { status: 'error', recId: p.id, error: e.message }; });
    return { ok: true, job: jid };
  },
  'POST /api/ops/:id/restore': (p) => restore(p.id),
  'POST /api/skills/:dir/remove': (p, b) => removeSkill(p.dir, { approvedExternal: !!b.approvedExternal }),
  'GET /api/skills/:dir/content': (p) => {
    const sk = detectInstalled(readState().settings).find(x => x.dirName === p.dir || x.name === p.dir);
    return sk ? { ok: true, text: fs.readFileSync(path.join(sk.dir, 'SKILL.md'), 'utf8'), dir: sk.dir } : { ok: false };
  },
  'POST /api/verify': () => verifyAll(),
  'POST /api/seen': () => { updateState(s => { s.unseenRecommendations = 0; }); return { ok: true }; },
  'POST /api/settings': (p, b) => {
    updateState(s => {
      const n = s.settings;
      if (b.scope && ['personal', 'project'].includes(b.scope)) n.scope = b.scope;
      if (typeof b.projectPath === 'string') {
        if (b.projectPath && !fs.existsSync(b.projectPath)) throw new Error('프로젝트 폴더가 없습니다: ' + b.projectPath);
        n.projectPath = b.projectPath;
      }
      if (b.schedule) {
        const sc = b.schedule;
        try { new Intl.DateTimeFormat('en-US', { timeZone: sc.timeZone }); } catch { throw new Error('알 수 없는 시간대: ' + sc.timeZone); }
        n.schedule = { enabled: !!sc.enabled, weekday: Math.max(0, Math.min(6, +sc.weekday)), hour: Math.max(0, Math.min(23, +sc.hour)), minute: Math.max(0, Math.min(59, +sc.minute)), timeZone: sc.timeZone };
        s.scan.lastSlotHandled = lastSlot(n.schedule)?.toISOString() || null; // 일정 변경 직후 과거 슬롯을 누락으로 보지 않음
      }
      if (b.notify) n.notify = { windows: !!b.notify.windows };
      if (typeof b.useClaude === 'boolean') n.useClaude = b.useClaude;
      if (b.claudeModel && /^[a-z0-9.\-\[\]]+$/i.test(b.claudeModel)) n.claudeModel = b.claudeModel;
      if (b.maxRepos) n.maxRepos = Math.max(1, Math.min(40, +b.maxRepos));
      if (b.maxAnalyze) n.maxAnalyze = Math.max(1, Math.min(20, +b.maxAnalyze));
      addHistory(s, { type: 'settings', title: '설정 변경', detail: Object.keys(b).join(', ') });
    });
    return { ok: true };
  },
  'POST /api/token': (p, b) => { saveToken(b.token || ''); clearTokenCache(); updateState(s => addHistory(s, { type: 'settings', title: b.token ? 'GitHub 토큰 저장(암호화)' : 'GitHub 토큰 삭제' })); return { ok: true, hasToken: hasToken() }; },
  'POST /api/schedule/register': () => { const r = registerTask(); cachedTaskStatus(true); updateState(s => addHistory(s, { type: 'settings', title: 'Windows 작업 스케줄러에 예약 등록' })); return { ok: true, task: r }; },
  'POST /api/schedule/unregister': () => { const ok = unregisterTask(); cachedTaskStatus(true); return { ok }; },
  'POST /api/notify/test': () => windowsToast('predator 알림 테스트', '알림이 정상적으로 표시됩니다.'),
};

function match(method, url) {
  for (const [k, fn] of Object.entries(routes)) {
    const [m, pat] = k.split(' ');
    if (m !== method) continue;
    const keys = [];
    const re = new RegExp('^' + pat.replace(/:(\w+)/g, (_, n) => { keys.push(n); return '([^/]+)'; }) + '$');
    const mm = url.match(re);
    if (mm) return { fn, params: Object.fromEntries(keys.map((n, i) => [n, decodeURIComponent(mm[i + 1])])) };
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  try {
    const host = (req.headers.host || '').split(':')[0];
    if (!['127.0.0.1', 'localhost'].includes(host)) return send(res, 403, { error: '허용되지 않은 호스트' });
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = fs.readFileSync(path.join(DIR, 'public', 'index.html'), 'utf8').replace('__CSRF__', CSRF);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:" });
      return res.end(html);
    }
    if (url.pathname.startsWith('/static/')) {
      const f = path.join(DIR, 'public', path.basename(url.pathname));
      if (!fs.existsSync(f)) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(f));
    }
    const m = match(req.method, url.pathname);
    if (!m) return send(res, 404, { error: '없는 주소' });
    if (req.method !== 'GET' && req.headers['x-predator-token'] !== CSRF) return send(res, 403, { error: '요청 확인 토큰이 맞지 않습니다. 화면을 새로고침하세요.' });
    const b = req.method === 'POST' ? await body(req) : {};
    send(res, 200, await m.fn(m.params, b));
  } catch (e) {
    log('API 오류: ' + e.stack);
    send(res, 500, { ok: false, error: redact(e.message) });
  }
});

// 이전에 켠 predator 창이 아직 포트를 쓰고 있으면, 탐색 중이 아닐 때 그 서버를 끄고 새 서버로 교체한다
async function replaceOldServer() {
  let html = '';
  try { html = await (await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(5000) })).text(); } catch {}
  if (!html.includes('predator')) { console.error(`포트 ${PORT}을(를) 다른 프로그램이 사용 중입니다. 설정에서 PREDATOR_PORT로 다른 포트를 지정하세요.`); return false; }
  const ps = `(Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`;
  const pid = Number(spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 20000 }).stdout.trim());
  if (!pid || pid === process.pid) return false;
  let lockPid = null; try { lockPid = JSON.parse(fs.readFileSync(path.join(HOME, 'locks', 'scan.lock'), 'utf8')).pid; } catch {}
  if (lockPid === pid) { console.error('이전 predator 창에서 지금 탐색이 진행 중입니다. 그 창을 그대로 두고 브라우저 화면을 사용하세요.'); return false; }
  console.log(`이전에 실행한 predator 서버(프로세스 ${pid})를 종료하고 새로 시작합니다.`);
  log(`이전 서버 교체: pid ${pid}`);
  try { process.kill(pid); } catch (e) { console.error('이전 서버 종료 실패: ' + e.message); return false; }
  await new Promise(r => setTimeout(r, 1500));
  return true;
}
let listenRetried = false;
server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE' && !listenRetried) {
    listenRetried = true;
    if (await replaceOldServer()) { server.listen(PORT, '127.0.0.1'); return; }
    process.exit(1);
  }
  log('서버 오류: ' + (e.stack || e)); console.error(e); process.exit(1);
});
server.on('listening', () => { recoverStaleScan(); });
server.listen(PORT, '127.0.0.1', async () => {
  console.log(`predator 실행 중: http://127.0.0.1:${PORT}  (데이터: ${HOME})`);
  console.log('이 창을 닫으면 앱이 꺼지고 진행 중인 탐색도 중단됩니다. (작업 스케줄러에 등록한 주간 탐색은 따로 동작)');
  CLAUDE_VER = claudeVersion();
  // 앱이 켜져 있는 동안 1분마다 예약 확인 (작업 스케줄러가 없어도 동작, 누락분도 처리)
  const loop = async () => { if (!scanPromise) { scanPromise = tick('app').catch(e => log('tick 오류 ' + e.message)).finally(() => { scanPromise = null; }); } };
  if (!process.env.PREDATOR_NO_TICK) { setTimeout(loop, 3000); setInterval(loop, 60000); }
});
