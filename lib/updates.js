// 이미 설치된 스킬의 업데이트 확인
// - predator가 설치한 스킬: 설치 기록의 저장소·경로·폴더 해시(treeSha)
// - skills 도구(npx skills)로 설치한 스킬: ~/.agents/.skill-lock.json 의 source·skillPath·skillFolderHash
//   (skillFolderHash는 GitHub 폴더 트리 SHA와 같은 값임을 로컬 파일로 확인함)
// 두 경우 모두 GitHub의 현재 폴더 트리 SHA와 비교해 정확히 판단한다. 출처를 모르는 스킬은 "확인 불가"로 표시한다.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ghJson, rawFile, RateLimitError, rateInfo } from './github.js';
import { readState, updateState, addHistory, log } from './store.js';
import { detectInstalled, parseFrontmatter, gitTreeSha, blobShas, alignLineEndings } from './skills.js';
import { evaluateRepo, evaluateSkill, skillKey, buildRecommendation } from './scan.js';

const LOCK_FILE = () => process.env.PREDATOR_SKILL_LOCK || path.join(os.homedir(), '.agents', '.skill-lock.json');
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export function readSkillsCliLock() {
  try { return JSON.parse(fs.readFileSync(LOCK_FILE(), 'utf8')).skills || {}; } catch { return {}; }
}

/** 설치된 스킬마다 출처(업데이트를 비교할 기준)를 찾는다 */
export function updateSources(settings, state, installed) {
  const useLock = !settings.skillsRootOverride || process.env.PREDATOR_SKILL_LOCK;
  const lock = useLock && settings.scope !== 'project' ? readSkillsCliLock() : {};
  return installed.map(d => {
    const meta = d.kind === 'managed-root' ? state.installed[d.dirName] : null;
    if (meta?.installedBy === 'predator' && meta.source?.repo) {
      return { d, manager: 'predator', repo: meta.source.repo, path: meta.source.path || '', treeSha: meta.source.treeSha, meta };
    }
    const l = lock[d.dirName];
    if (l && l.sourceType === 'github' && REPO_RE.test(l.source || '') && l.skillFolderHash && ['managed-root', 'symlink'].includes(d.kind)) {
      const dir = path.posix.dirname(String(l.skillPath || 'SKILL.md'));
      return { d, manager: 'skills-cli', repo: l.source, path: dir === '.' ? '' : dir, treeSha: l.skillFolderHash, recordedAt: l.updatedAt || l.installedAt };
    }
    return { d, manager: { plugin: 'plugin', synced: 'synced' }[d.kind] || 'unknown' };
  });
}

const NO_SOURCE = {
  plugin: '플러그인 스킬입니다. Claude Code에서 /plugin 메뉴로 업데이트합니다 (predator는 확인하지 않음).',
  synced: 'claude.ai 계정에서 동기화된 스킬입니다. claude.ai에서 관리됩니다.',
  unknown: '어디서 설치했는지 기록이 없어 업데이트를 확인할 수 없습니다.',
};

function diffFiles(oldMap, newMap) {
  const added = Object.keys(newMap).filter(f => !(f in oldMap));
  const removed = Object.keys(oldMap).filter(f => !(f in newMap));
  const changed = Object.keys(newMap).filter(f => f in oldMap && oldMap[f] !== newMap[f]);
  return { added, removed, changed };
}

/**
 * 업데이트 확인. GitHub 요청: 저장소당 2회 + 업데이트가 있는 스킬당 최대 1~2회.
 * predator가 설치한 스킬에 업데이트가 있으면 승인용 "업데이트 추천"도 만든다.
 */
export async function checkUpdates({ progress = () => {}, notes = [], scanId = null } = {}) {
  const st = readState();
  const settings = st.settings;
  const installed = detectInstalled(settings);
  const srcs = updateSources(settings, st, installed);
  const prev = st.updates?.results || {};
  const now = new Date().toISOString();
  const results = {};
  const newRecs = [];
  let error = null;

  for (const s of srcs.filter(x => !x.repo)) {
    results[s.d.dirName] = { dirName: s.d.dirName, name: s.d.name, manager: s.manager, status: 'no-source', reason: NO_SOURCE[s.manager], checkedAt: now };
  }
  const byRepo = new Map();
  for (const s of srcs.filter(x => x.repo)) { const k = s.repo.toLowerCase(); if (!byRepo.has(k)) byRepo.set(k, []); byRepo.get(k).push(s); }

  for (const list of byRepo.values()) {
    const repo = list[0].repo;
    const [owner, name] = repo.split('/');
    const base = (s) => ({ dirName: s.d.dirName, name: s.d.name, manager: s.manager, repo, path: s.path, repoUrl: `https://github.com/${repo}`, installedTreeSha: s.treeSha, recordedAt: s.recordedAt || s.meta?.installedAt || null, checkedAt: now });
    if (error) { for (const s of list) results[s.d.dirName] = keepPrev(prev[s.d.dirName], base(s), error); continue; }
    progress(`업데이트 확인: ${repo}`);
    try {
      const cm = await ghJson(`/repos/${owner}/${name}/commits/HEAD`);
      const commitSha = cm.sha, commitDate = cm.commit?.committer?.date || null;
      const tree = await ghJson(`/repos/${owner}/${name}/git/trees/${commitSha}?recursive=1`);
      const entries = tree.tree || [];
      for (const s of list) {
        const r = { ...base(s), remoteCommitSha: commitSha, remoteCommitDate: commitDate };
        const prefix = s.path ? s.path + '/' : '';
        const remoteTree = s.path ? entries.find(e => e.type === 'tree' && e.path === s.path)?.sha : tree.sha;
        const localDir = s.d.dir;
        if (!remoteTree) {
          Object.assign(r, tree.truncated ? { status: 'error', error: '저장소가 너무 커서 폴더 목록을 끝까지 받지 못했습니다' } : { status: 'missing', reason: `원본 저장소의 ${s.path || '루트'} 폴더가 없어졌습니다(이동·삭제). 저장소에서 새 위치를 확인하세요.` });
          results[s.d.dirName] = r; continue;
        }
        const remoteFiles = Object.fromEntries(entries.filter(e => e.type === 'blob' && (!prefix || e.path.startsWith(prefix))).map(e => [e.path.slice(prefix.length), { sha: e.sha, mode: e.mode, size: e.size }]));
        const remoteMap = Object.fromEntries(Object.entries(remoteFiles).map(([f, v]) => [f, v.sha]));
        r.remoteTreeSha = remoteTree;
        r.treeUrl = `https://github.com/${repo}/tree/${commitSha}/${s.path}`;
        let localRaw = {};
        try { localRaw = blobShas(localDir, { lfToo: true }); } catch {}
        const localMap = alignLineEndings(localRaw, remoteMap); // 줄바꿈만 다른 파일은 같은 파일로 봄
        // 내 컴퓨터 사본이 설치 당시 기록과 같은지 (실행 권한 등 파일 모드는 GitHub 기준으로 맞춰 계산)
        let localSame = null;
        try { localSame = gitTreeSha(localDir, (f) => remoteFiles[f]?.mode) === s.treeSha; } catch {}
        if (remoteTree === s.treeSha) {
          r.status = 'latest';
          if (localSame === false) { const d = diffFiles(remoteMap, localMap); r.localModified = [...d.changed, ...d.added, ...d.removed.map(f => f + ' (삭제됨)')]; }
          results[s.d.dirName] = r; continue;
        }
        r.status = 'update';
        // 업데이트하면 내 컴퓨터 사본에서 실제로 바뀌는 파일
        r.changes = diffFiles(localMap, remoteMap);
        if (localSame === false) {
          // 설치 당시 버전 목록을 받아 사용자가 직접 고친 파일을 구분 (업데이트 시 덮어써질 수 있음)
          try {
            const ot = await ghJson(`/repos/${owner}/${name}/git/trees/${s.treeSha}?recursive=1`);
            const oldMap = Object.fromEntries((ot.tree || []).filter(e => e.type === 'blob').map(e => [e.path, e.sha]));
            const d = diffFiles(oldMap, alignLineEndings(localRaw, oldMap));
            r.localModified = [...d.changed, ...d.added, ...d.removed.map(f => f + ' (삭제됨)')];
            r.upstreamChanges = diffFiles(oldMap, remoteMap);
          } catch (e) { if (e instanceof RateLimitError) throw e; r.localModified = ['(설치 당시 버전과 달라졌지만 어떤 파일인지 확인하지 못함)']; }
        }
        try {
          if (!rateInfo('core') || rateInfo('core').remaining > 5) {
            const lc = await ghJson(`/repos/${owner}/${name}/commits?sha=${commitSha}&per_page=1${s.path ? '&path=' + encodeURIComponent(s.path) : ''}`);
            if (lc[0]) r.lastPathCommit = { sha: lc[0].sha, date: lc[0].commit?.committer?.date, message: String(lc[0].commit?.message || '').split('\n')[0].slice(0, 160), url: lc[0].html_url };
          }
        } catch (e) { if (e instanceof RateLimitError) throw e; }
        r.compareUrl = `https://github.com/${repo}/commits/${commitSha}/${s.path}`;
        if (s.manager === 'skills-cli') {
          r.how = { type: 'command', command: `npx skills update -g ${s.d.dirName}` };
        } else if (s.manager === 'predator') {
          r.how = { type: 'predator' };
          const pending = Object.values(readState().recommendations).find(x => x.kind === 'update' && x.updateOf === s.d.dirName && x.skill.treeSha === remoteTree && ['new', 'failed', 'in_progress'].includes(x.status));
          if (pending) r.recId = pending.id;
          else {
            const rejected = (readState().decisions[skillKey(repo, s.path)]?.rejected || []).some(x => x.treeSha === remoteTree);
            if (rejected) r.rejected = true;
            else {
              try {
                progress(`업데이트 분석: ${s.d.name}`);
                const rec = await makeUpdateRec({ s, owner, name, repo, commitSha, commitDate, entries, tree, remoteTree, remoteFiles, scanId, settings, installed, notes });
                if (rec) { newRecs.push(rec); r.recId = rec.id; }
              } catch (e) { if (e instanceof RateLimitError) throw e; notes.push(`${s.d.name} 업데이트 추천 생성 실패: ${e.message}`); }
            }
          }
        }
        results[s.d.dirName] = r;
      }
    } catch (e) {
      if (e instanceof RateLimitError) error = e.message;
      for (const s of list) if (!results[s.d.dirName]) results[s.d.dirName] = keepPrev(prev[s.d.dirName], base(s), e instanceof RateLimitError ? e.message : `확인 실패: ${e.message}`);
    }
  }
  if (error) notes.push('업데이트 확인 일부 미완료: ' + error);
  const counts = { update: 0, latest: 0, unknown: 0 };
  for (const r of Object.values(results)) { if (r.status === 'update') counts.update++; else if (r.status === 'latest') counts.latest++; else counts.unknown++; }
  updateState(s => {
    for (const rec of newRecs) { s.recommendations[rec.id] = rec; s.unseenRecommendations++; }
    s.updates = { lastCheck: now, lastSuccess: error ? (s.updates?.lastSuccess || null) : now, lastError: error, results, counts };
    if (counts.update) addHistory(s, { type: 'scan', title: `업데이트 확인: ${counts.update}개 업데이트 필요`, detail: Object.values(results).filter(r => r.status === 'update').map(r => r.name).slice(0, 12).join(', ') });
  });
  log(`업데이트 확인: 업데이트 ${counts.update} · 최신 ${counts.latest} · 확인 불가 ${counts.unknown}${error ? ' · ' + error : ''}`);
  return { ok: !error, counts, results, error, newRecs: newRecs.length };
}

function keepPrev(prev, base, error) {
  if (prev && prev.status !== 'error') return { ...prev, stale: true, error };
  return { ...base, status: 'error', error };
}

/** predator가 설치한 스킬의 새 버전을 기존 승인 절차(백업→검증→교체→확인→실패 시 복원)로 처리할 수 있게 추천으로 만든다 */
async function makeUpdateRec({ s, owner, name, repo, commitSha, commitDate, entries, tree, remoteTree, remoteFiles, scanId, settings, installed, notes }) {
  const md = await rawFile(owner, name, commitSha, (s.path ? s.path + '/' : '') + 'SKILL.md');
  const skillMd = md.toString('utf8');
  const fm = parseFrontmatter(skillMd);
  const r = await ghJson(`/repos/${owner}/${name}`);
  const repoEval = evaluateRepo(r, readState().starSnapshots[r.full_name]);
  const files = Object.entries(remoteFiles).map(([p, v]) => ({ path: p, sha: v.sha, size: v.size }));
  const hasReadme = entries.some(e => /^readme\.md$/i.test(e.path));
  const skillEval = evaluateSkill(skillMd, files.map(f => f.path), hasReadme, installed);
  const c = {
    repo: r, repoEval, skillMd, fm, name: fm.data.name || s.d.name,
    info: { owner, name, commitSha, commitDate, totalSkills: entries.filter(e => /(^|\/)SKILL\.md$/.test(e.path)).length, truncated: !!tree.truncated, hasReadme, isPlugin: entries.some(e => e.path.startsWith('.claude-plugin/')) },
    sk: { dir: s.path, treeSha: remoteTree, files },
    key: skillKey(repo, s.path), kind: 'update', installedMeta: s.meta, reRecommend: null, skillEval, internal: false,
    comps: { ...repoEval.components, docs: skillEval.docs, compat: skillEval.compat, relevance: skillEval.relevance, improvement: null },
  };
  if (!skillEval.validation.ok) { notes.push(`${s.d.name} 새 버전이 스킬 형식 검사를 통과하지 못해 업데이트 추천을 만들지 않음`); return null; }
  const ctx = { scanId, settings, installed, notes, analyzed: 0 };
  return buildRecommendation(c, ctx);
}
