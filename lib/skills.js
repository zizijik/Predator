// 스킬 파일 해석·검사, 설치된 스킬 탐지
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

/** SKILL.md 앞부분 YAML frontmatter의 단순 키:값 해석 (여러 줄 >-, | 지원) */
export function parseFrontmatter(text) {
  text = text.replace(/^﻿/, '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { ok: false, data: {}, body: text };
  const data = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const km = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!km) continue;
    let [, k, v] = km;
    if (/^[>|][-+]?$/.test(v.trim())) {
      const parts = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === '')) parts.push(lines[++i].trim());
      v = v.trim().startsWith('>') ? parts.join(' ').trim() : parts.join('\n').trim();
    } else if (v === '') {
      const items = [];
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1])) items.push(lines[++i].replace(/^\s+-\s+/, '').trim());
      v = items.length ? items : '';
    } else v = v.trim().replace(/^(['"])(.*)\1$/, '$2');
    data[k] = v;
  }
  return { ok: true, data, body: text.slice(m[0].length) };
}

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const LIMITS = { maxFiles: 300, maxBytes: 20 * 1024 * 1024, maxFileBytes: 5 * 1024 * 1024 };

/** 스킬 폴더 정적 분석: 필요한 프로그램·권한·외부 서비스·비용 가능성 (실행하지 않고 텍스트만 검사) */
export function analyzeRequirements(skillMd, files) {
  const t = skillMd;
  const req = { programs: [], permissions: [], services: [], cost: '확인되지 않음', scripts: [], externalRefs: [], notes: [] };
  const add = (arr, v) => { if (!arr.includes(v)) arr.push(v); };
  const progs = { python: /\bpython3?\b|\.py\b|pip install/i, 'Node.js': /\bnode\b|npm |npx |\.m?js\b/i, git: /\bgit (clone|log|diff)/i, Docker: /\bdocker\b/i, ffmpeg: /\bffmpeg\b/i, LibreOffice: /libreoffice|soffice/i, pandoc: /\bpandoc\b/i, 'Playwright/브라우저': /playwright|puppeteer|chromium/i, 'GitHub CLI(gh)': /\bgh (pr|issue|api|repo)\b/i, uv: /\buvx?\b /i };
  for (const [k, re] of Object.entries(progs)) if (re.test(t)) add(req.programs, k);
  const fm = parseFrontmatter(t).data;
  if (fm['allowed-tools']) add(req.permissions, `미리 허용되는 도구: ${[].concat(fm['allowed-tools']).join(' ')}`);
  if (/\bBash\b|!`/.test(t)) add(req.permissions, '명령어 실행(Bash) 사용 가능성');
  if (/!`[^`]+`/.test(t)) add(req.notes, '스킬을 불러올 때 명령을 실행해 결과를 끼워 넣는 구문(!`명령`)이 있습니다. 내용을 확인하세요.');
  const svc = { 'OpenAI API': /openai/i, 'Anthropic API 키': /ANTHROPIC_API_KEY/, 'Google API': /googleapis|GOOGLE_API_KEY|gemini/i, Slack: /slack/i, Notion: /notion/i, 'AWS': /\baws\b|boto3/i, Firecrawl: /firecrawl/i, 'Stripe': /stripe/i, 'GitHub API': /api\.github\.com/i };
  for (const [k, re] of Object.entries(svc)) if (re.test(t)) add(req.services, k);
  if (/API[_ ]?KEY|TOKEN|SECRET/i.test(t)) add(req.notes, 'API 키나 토큰을 요구하는 문구가 있습니다.');
  const urls = [...new Set((t.match(/https?:\/\/[^\s)'"`>]+/g) || []).map(u => { try { return new URL(u).host; } catch { return null; } }).filter(Boolean))];
  if (urls.length) req.notes.push('문서에 언급된 외부 주소: ' + urls.slice(0, 8).join(', '));
  if (req.services.length) req.cost = '외부 유료 서비스일 수 있음(요금은 각 서비스에서 확인)';
  else if (!req.services.length) req.cost = '추가 외부 서비스 언급 없음 (Claude 사용량은 평소처럼 소모)';
  for (const f of files) if (/\.(py|sh|bash|ps1|js|mjs|cjs|ts|rb|exe|bat|cmd)$/i.test(f)) req.scripts.push(f);
  if (/\.\.\/|\$\{CLAUDE_PLUGIN_ROOT\}/.test(t)) add(req.externalRefs, '스킬 폴더 바깥 파일(../ 또는 플러그인 루트)을 참조합니다. 이 스킬만 설치하면 일부 기능이 동작하지 않을 수 있습니다.');
  return req;
}

/** 다운로드 전/후 파일 목록과 SKILL.md 검증 */
export function validateSkill({ skillMd, files, sizes = {} }) {
  const errors = [], warnings = [];
  const fm = parseFrontmatter(skillMd || '');
  if (!skillMd) errors.push('SKILL.md 파일이 없습니다');
  else if (!fm.ok) warnings.push('SKILL.md에 frontmatter(---)가 없습니다. Claude Code는 폴더 이름을 스킬 이름으로 사용합니다.');
  if (fm.ok && !fm.data.description) warnings.push('description(설명)이 없어 Claude가 언제 쓸지 판단하기 어렵습니다.');
  if (fm.data.name && !NAME_RE.test(fm.data.name)) warnings.push(`스킬 이름 "${fm.data.name}"은 권장 형식(영문 소문자·숫자·하이픈, 64자 이하)이 아닙니다.`);
  if (files.length > LIMITS.maxFiles) errors.push(`파일이 너무 많습니다 (${files.length}개 > ${LIMITS.maxFiles}개)`);
  let total = 0;
  for (const f of files) {
    if (f.includes('..') || path.isAbsolute(f) || /[:*?"<>|]/.test(f)) errors.push('허용되지 않는 파일 경로: ' + f);
    total += sizes[f] || 0;
    if ((sizes[f] || 0) > LIMITS.maxFileBytes) errors.push(`파일이 너무 큽니다: ${f}`);
  }
  if (total > LIMITS.maxBytes) errors.push(`전체 크기가 너무 큽니다 (${(total / 1048576).toFixed(1)} MB)`);
  return { ok: errors.length === 0, errors, warnings, frontmatter: fm.data };
}

export function skillsRoot(settings) {
  if (settings.skillsRootOverride) return settings.skillsRootOverride;
  if (settings.scope === 'project' && settings.projectPath) return path.join(settings.projectPath, '.claude', 'skills');
  return path.join(os.homedir(), '.claude', 'skills');
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}
export const listFiles = (dir) => walk(dir).sort();

export function hashFile(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
export function manifest(dir) {
  const m = {};
  for (const f of listFiles(dir)) m[f] = hashFile(path.join(dir, f));
  return m;
}
export function contentHash(text) { return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16); }

function readSkillDir(dir, extra) {
  const mdPath = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(mdPath)) return null;
  const text = fs.readFileSync(mdPath, 'utf8');
  const fm = parseFrontmatter(text);
  let stat; try { stat = fs.statSync(mdPath); } catch {}
  return {
    dirName: path.basename(dir), dir, name: fm.data.name || path.basename(dir),
    description: typeof fm.data.description === 'string' ? fm.data.description : '',
    bodyPreview: fm.body.slice(0, 1500), hash: contentHash(text), mtime: stat?.mtime?.toISOString() || null,
    ...extra,
  };
}

/**
 * 지원 경로의 스킬 탐지. kind:
 *  managed-root  : predator가 관리할 수 있는 활성 설치 위치(개인 또는 지정 프로젝트)
 *  symlink       : 다른 곳을 가리키는 링크 (외부 도구가 관리 → 읽기 전용)
 *  plugin        : 플러그인 소속 (Claude Code 플러그인이 관리 → 읽기 전용)
 *  synced        : claude.ai 계정에서 동기화 (읽기 전용)
 */
export function detectInstalled(settings) {
  const out = [];
  const root = skillsRoot(settings);
  const scopeLabel = settings.skillsRootOverride ? '테스트용 경로' : settings.scope === 'project' ? `프로젝트 (${settings.projectPath})` : '개인 (이 컴퓨터의 모든 로컬 프로젝트)';
  if (fs.existsSync(root)) {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      const p = path.join(root, e.name);
      if (e.name === 'synced') {
        // claude.ai 동기화 스킬: <id>/<skill>/SKILL.md
        for (const acct of safeDirs(p)) for (const sk of safeDirs(path.join(p, acct))) {
          const r = readSkillDir(path.join(p, acct, sk), { kind: 'synced', scope: 'claude.ai 계정 동기화', manageable: false });
          if (r) out.push(r);
        }
        continue;
      }
      let isLink = false, target = null;
      try { isLink = fs.lstatSync(p).isSymbolicLink(); if (isLink) target = fs.realpathSync(p); } catch {}
      let isDir = false; try { isDir = fs.statSync(p).isDirectory(); } catch {}
      if (!isDir) continue;
      const r = readSkillDir(p, { kind: isLink ? 'symlink' : 'managed-root', scope: scopeLabel, manageable: !isLink, linkTarget: target });
      if (r) out.push(r);
    }
  }
  if (!settings.skillsRootOverride) {
    // 플러그인 스킬
    try {
      const ip = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
      for (const [pid, arr] of Object.entries(ip.plugins || {})) for (const inst of arr) {
        const sd = path.join(inst.installPath, 'skills');
        for (const sk of safeDirs(sd)) {
          const r = readSkillDir(path.join(sd, sk), { kind: 'plugin', scope: `플러그인 ${pid} (${inst.scope})`, manageable: false, version: inst.version, commit: inst.gitCommitSha, installedAt: inst.installedAt });
          if (r) { r.name = `${pid.split('@')[0]}:${r.name}`; out.push(r); }
        }
      }
    } catch {}
  }
  return out;
}
function safeDirs(p) { try { return fs.readdirSync(p, { withFileTypes: true }).filter(e => e.isDirectory() || e.isSymbolicLink()).map(e => e.name); } catch { return []; } }

/** 키워드 기반 유사도 (보조 지표일 뿐, 이것만으로 교체 판단하지 않음) */
const STOP = new Set('the a an and or of to for in on with use when this that is are be it as by from your you can skill skills claude'.split(' '));
export function tokens(s) { return new Set(String(s).toLowerCase().split(/[^a-z0-9가-힣]+/).filter(w => w.length > 2 && !STOP.has(w))); }
export function similarity(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

/** 폴더의 git 트리 해시 (GitHub 트리 SHA·skills 도구의 skillFolderHash와 같은 방식). modeOf로 실행 권한 등 파일 모드를 지정 */
export function gitTreeSha(dir, modeOf = () => '100644', rel = '') {
  const obj = (type, buf) => crypto.createHash('sha1').update(`${type} ${buf.length}\0`).update(buf).digest();
  const ents = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.name !== '.git').map(e => {
    const p = path.join(dir, e.name), r = rel ? `${rel}/${e.name}` : e.name;
    const isDir = fs.statSync(p).isDirectory();
    return isDir ? { name: e.name, key: e.name + '/', mode: '40000', sha: Buffer.from(gitTreeSha(p, modeOf, r), 'hex') }
      : { name: e.name, key: e.name, mode: modeOf(r) || '100644', sha: obj('blob', fs.readFileSync(p)) };
  }).sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
  return obj('tree', Buffer.concat(ents.flatMap(e => [Buffer.from(`${e.mode} ${e.name}\0`), e.sha]))).toString('hex');
}
/** 폴더 안 파일별 git blob 해시 { 상대경로: sha } */
export function blobShas(dir, { lfToo = false } = {}) {
  const sha = (b) => crypto.createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
  const out = {};
  for (const f of listFiles(dir)) {
    const b = fs.readFileSync(path.join(dir, f));
    if (!lfToo) { out[f] = sha(b); continue; }
    // Windows에서 줄바꿈(CRLF)만 바뀐 사본도 같은 파일로 보기 위해 LF로 바꾼 해시도 함께 계산
    const lf = b.includes(13) ? sha(Buffer.from(b.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')) : null;
    out[f] = { raw: sha(b), lf };
  }
  return out;
}
/** 비교 대상(target)과 줄바꿈만 다르면 대상 해시로 맞춘 { 파일: sha } */
export function alignLineEndings(local, target) {
  return Object.fromEntries(Object.entries(local).map(([f, v]) => [f, v.lf && target[f] === v.lf ? v.lf : v.raw]));
}
