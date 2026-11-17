// 상태 저장소: ~/.predator/state.json (원자적 쓰기 + 프로세스 간 잠금)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const HOME = process.env.PREDATOR_HOME || path.join(os.homedir(), '.predator');
export const P = {
  state: path.join(HOME, 'state.json'),
  backups: path.join(HOME, 'backups'),
  staging: path.join(HOME, 'staging'),
  bench: path.join(HOME, 'bench'),
  probe: path.join(HOME, 'probe-cwd'),
  logs: path.join(HOME, 'logs'),
  secret: path.join(HOME, 'github-token.dpapi'),
  locks: path.join(HOME, 'locks'),
};
for (const d of [HOME, P.backups, P.staging, P.bench, P.probe, P.logs, P.locks]) fs.mkdirSync(d, { recursive: true });

export const DEFAULT_SETTINGS = {
  claudeEnv: 'claude-code',            // 확인된 환경: Claude Code (CLI / 데스크톱 앱 Code 탭)
  scope: 'personal',                   // personal: ~/.claude/skills, project: <projectPath>/.claude/skills
  projectPath: '',
  skillsRootOverride: process.env.PREDATOR_SKILLS_DIR || '', // 테스트용
  schedule: { enabled: true, weekday: 1, hour: 9, minute: 0, timeZone: 'Asia/Seoul' }, // 월요일 09:00 KST
  notify: { windows: true },
  useClaude: true,                     // 한국어 설명·기능 비교에 claude -p 사용
  claudeModel: 'sonnet',
  maxRepos: 12,
  maxAnalyze: 8,
};

function emptyState() {
  return {
    version: 1,
    settings: structuredClone(DEFAULT_SETTINGS),
    recommendations: {},   // id -> rec
    decisions: {},         // skillKey -> { rejected: [{treeSha, files, at, reason}] }
    installed: {},         // dirName -> 관리 메타 (predator 설치분 또는 사용자가 관리 승인한 외부 스킬)
    explanations: {},      // contentHash -> 한국어 설명 캐시
    starSnapshots: {},     // owner/repo -> [{at, stars}]
    history: [],           // 이력
    operations: {},        // opId -> 진행 상태
    scan: { lastAttempt: null, lastSuccess: null, lastError: null, running: false, lastSlotHandled: null, runs: [] },
    github: { lastSuccess: null, lastError: null, rateLimit: null },
    unseenRecommendations: 0,
  };
}

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

export function lockOwnerAlive(name) {
  try { const info = JSON.parse(fs.readFileSync(path.join(P.locks, name + '.lock'), 'utf8')); return pidAlive(info.pid); } catch { return false; }
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

/** 프로세스 간 잠금. 이미 잡혀 있으면 wait=false일 때 null 반환 */
export function acquireLock(name, { wait = true, timeoutMs = 15000 } = {}) {
  const file = path.join(P.locks, name + '.lock');
  const start = Date.now();
  while (true) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
      return () => { try { fs.unlinkSync(file); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const info = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!pidAlive(info.pid)) { fs.unlinkSync(file); continue; } // 죽은 프로세스의 잠금 정리
      } catch { try { fs.unlinkSync(file); } catch {} continue; }
      if (!wait || Date.now() - start > timeoutMs) return null;
      sleepSync(50);
    }
  }
}

export function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(P.state, 'utf8'));
    const base = emptyState();
    return { ...base, ...s, settings: { ...base.settings, ...s.settings, schedule: { ...base.settings.schedule, ...(s.settings?.schedule || {}) }, notify: { ...base.settings.notify, ...(s.settings?.notify || {}) } }, scan: { ...base.scan, ...s.scan }, github: { ...base.github, ...s.github } };
  } catch (e) {
    if (e.code === 'ENOENT') return emptyState();
    // 손상된 경우 원본을 보존하고 새로 시작
    const bad = P.state + '.corrupt-' + Date.now();
    try { fs.copyFileSync(P.state, bad); } catch {}
    log('state.json 손상: ' + e.message + ' → ' + bad);
    return emptyState();
  }
}

function writeStateRaw(s) {
  const tmp = P.state + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
  for (let i = 0; i < 20; i++) {
    try { fs.renameSync(tmp, P.state); return; } catch (e) { if (i === 19) throw e; sleepSync(30); }
  }
}

/** 읽기-수정-쓰기를 잠금 안에서 수행 */
export function updateState(fn) {
  const release = acquireLock('state');
  if (!release) throw new Error('상태 파일 잠금을 얻지 못했습니다');
  try {
    const s = readState();
    const r = fn(s);
    writeStateRaw(s);
    return r;
  } finally { release(); }
}

export function addHistory(s, entry) {
  s.history.unshift({ id: crypto.randomUUID(), at: new Date().toISOString(), ...entry });
  if (s.history.length > 2000) s.history.length = 2000;
}

const SECRET_RE = /(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;
export function redact(str) { return String(str).replace(SECRET_RE, '[토큰 숨김]'); }

export function log(msg) {
  const line = `[${new Date().toISOString()}] ${redact(msg)}\n`;
  try { fs.appendFileSync(path.join(P.logs, 'predator.log'), line); } catch {}
}

export const newId = () => crypto.randomUUID();
