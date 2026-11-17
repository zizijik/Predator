// GitHub 탐색 → 평가 → (Claude) 한국어 설명·기능 비교 → 추천 저장 → 알림
import { ghJson, rawFile, markGithubResult, RateLimitError, rateInfo, allRates } from './github.js';
import { readState, updateState, addHistory, acquireLock, lockOwnerAlive, log, newId } from './store.js';
import { parseFrontmatter, validateSkill, analyzeRequirements, detectInstalled, similarity, contentHash } from './skills.js';
import { runClaudeJson, ANALYSIS_SCHEMA, buildAnalysisPrompt, EXPLAIN_SCHEMA, buildExplainPrompt } from './claude.js';
import { windowsToast } from './notify.js';
import { checkUpdates, updateSources } from './updates.js';

const DAY = 86400000;
const QUERIES = () => {
  const since = new Date(Date.now() - 180 * DAY).toISOString().slice(0, 10);
  return [
    'topic:claude-skills',
    'topic:claude-code-skills',
    'topic:agent-skills claude',
    `claude skills in:name,description pushed:>${since}`,
    `"SKILL.md" claude in:readme pushed:>${since}`,
    'agent skills in:name,description stars:>100',
  ];
};

export const skillKey = (repo, p) => `${repo.toLowerCase()}::${p || '.'}`;

/** 저장소 단위 평가와 개별 스킬 평가를 분리해서 계산. 값이 없으면 null(= 데이터 부족) */
export function evaluateRepo(repo, snapshots) {
  const days = (Date.now() - new Date(repo.pushed_at)) / DAY;
  const popularity = Math.min(1, Math.log10((repo.stargazers_count || 0) + 1) / 4.5);
  const maintenance = repo.archived ? 0 : days <= 30 ? 1 : days <= 90 ? 0.75 : days <= 365 ? 0.4 : 0.1;
  let trend = null, trendText = '데이터 부족 (이전 스타 기록이 아직 없음)';
  const snaps = (snapshots || []).filter(s => Date.now() - new Date(s.at) > 0.9 * DAY);
  if (snaps.length) {
    const prev = snaps[snaps.length - 1];
    const spanDays = (Date.now() - new Date(prev.at)) / DAY;
    const delta = repo.stargazers_count - prev.stars;
    const perWeek = delta / spanDays * 7;
    trend = Math.max(0, Math.min(1, perWeek / Math.max(20, prev.stars * 0.05)));
    trendText = `${spanDays.toFixed(1)}일 동안 ${delta >= 0 ? '+' : ''}${delta}개 (주당 약 ${perWeek.toFixed(1)}개)`;
  }
  return {
    stars: repo.stargazers_count, forks: repo.forks_count, openIssues: repo.open_issues_count,
    pushedAt: repo.pushed_at, daysSincePush: Math.round(days), archived: repo.archived, license: repo.license?.spdx_id || '알 수 없음',
    components: { popularity, trend, maintenance }, trendText,
  };
}

export function evaluateSkill(skillMd, files, hasReadme, installed) {
  const fm = parseFrontmatter(skillMd);
  const v = validateSkill({ skillMd, files });
  const len = fm.body.length;
  const hasExamples = /example|예시|usage|사용법|##\s*(how|when)/i.test(fm.body);
  const docs = Math.min(1, (len > 3000 ? 0.6 : len > 800 ? 0.4 : 0.15) + (hasExamples ? 0.25 : 0) + (hasReadme ? 0.15 : 0));
  const compat = !v.ok ? 0 : v.warnings.length ? 0.6 : 1;
  let best = { score: 0, name: null };
  for (const s of installed) {
    const sc = similarity(`${fm.data.name} ${fm.data.description}`, `${s.name} ${s.description}`);
    if (sc > best.score) best = { score: sc, name: s.name };
  }
  return { docs, compat, relevance: Math.min(1, best.score * 3), mostSimilar: best, validation: v, hasExamples, bodyLength: len };
}

export const WEIGHTS = { popularity: 25, trend: 10, maintenance: 15, docs: 15, compat: 15, relevance: 10, improvement: 10 };
export function totalScore(c) {
  let sum = 0, w = 0; const missing = [];
  for (const [k, wt] of Object.entries(WEIGHTS)) {
    if (c[k] == null) { missing.push(k); continue; }
    sum += c[k] * wt; w += wt;
  }
  return { score: w ? Math.round(sum / w * 100) : null, missing };
}

function improvementFrom(analysis) {
  if (!analysis) return null;
  const rel = analysis.comparisons.map(c => c.relation);
  if (rel.includes('same') || rel.includes('replace_loses')) return analysis.performanceClaims.length ? 0.9 : 0.6;
  if (rel.includes('overlap')) return 0.4;
  return 0.5; // 새로운 기능 추가
}

/** 이전 거절 이후 중요한 변경이 있는지 */
function changeSinceRejection(rej, files, skillMd) {
  const before = new Map(rej.files.map(f => [f.path, f.sha]));
  const after = new Map(files.map(f => [f.path, f.sha]));
  const added = [...after.keys()].filter(k => !before.has(k));
  const removed = [...before.keys()].filter(k => !after.has(k));
  const changed = [...after.keys()].filter(k => before.has(k) && before.get(k) !== after.get(k));
  const oldLines = new Set((rej.skillMd || '').split('\n')), newLines = skillMd.split('\n');
  const diffRatio = newLines.filter(l => !oldLines.has(l)).length / Math.max(1, newLines.length);
  const important = added.length > 0 || removed.length > 0 || diffRatio >= 0.15;
  const parts = [];
  if (added.length) parts.push(`추가된 파일 ${added.length}개 (${added.slice(0, 5).join(', ')})`);
  if (removed.length) parts.push(`삭제된 파일 ${removed.length}개`);
  if (changed.length) parts.push(`변경된 파일 ${changed.length}개`);
  parts.push(`SKILL.md 줄 중 ${Math.round(diffRatio * 100)}%가 새로 바뀜`);
  return { important, summary: parts.join(', ') };
}

async function listRepoSkills(full, branch, maxSkills = 40) {
  const [owner, name] = full.split('/');
  const br = await ghJson(`/repos/${owner}/${name}/branches/${encodeURIComponent(branch)}`);
  const commitSha = br.commit.sha;
  const commitDate = br.commit.commit?.committer?.date || br.commit.commit?.author?.date || null;
  const tree = await ghJson(`/repos/${owner}/${name}/git/trees/${commitSha}?recursive=1`);
  const entries = tree.tree || [];
  const dirs = entries.filter(e => e.type === 'blob' && /(^|\/)SKILL\.md$/.test(e.path) && !/node_modules|(^|\/)\.git(hub)?\//.test(e.path))
    .map(e => e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '');
  const hasReadme = entries.some(e => /^readme\.md$/i.test(e.path));
  const isPlugin = entries.some(e => e.path === '.claude-plugin/plugin.json' || e.path === '.claude-plugin/marketplace.json');
  const treeShaOf = (dir) => dir === '' ? tree.sha : entries.find(e => e.type === 'tree' && e.path === dir)?.sha;
  const skills = dirs.slice(0, maxSkills).map(dir => {
    const prefix = dir ? dir + '/' : '';
    const files = entries.filter(e => e.type === 'blob' && (dir === '' ? true : e.path.startsWith(prefix)))
      .map(e => ({ path: e.path.slice(prefix.length), sha: e.sha, size: e.size }))
      // 루트 스킬이면 다른 스킬 폴더는 제외
      .filter(f => dir !== '' || !dirs.some(d => d && (f.path.startsWith(d + '/'))));
    return { dir, treeSha: treeShaOf(dir), files };
  });
  return { owner, name, commitSha, commitDate, skills, totalSkills: dirs.length, truncated: !!tree.truncated, hasReadme, isPlugin };
}

let running = false;
/** 탐색 도중 앱이 종료된 경우: 기록에 "탐색 중"이 남아 화면이 멈춘 것처럼 보이므로 중단으로 정리 */
export function recoverStaleScan() {
  if (running || lockOwnerAlive('scan')) return false;
  let fixed = false;
  updateState(s => {
    if (!s.scan.running) return;
    const cur = s.scan.current || {};
    const msg = '앱이 종료되어 탐색이 중단되었습니다' + (cur.step ? ` (마지막 단계: ${cur.step})` : '') + '. "지금 추천 찾기"로 다시 실행하세요.';
    s.scan.running = false; s.scan.current = null;
    s.scan.lastError = { at: new Date().toISOString(), message: msg };
    s.scan.runs.unshift({ scanId: cur.scanId || null, trigger: cur.trigger || 'manual', slot: null, startedAt: cur.startedAt || null, finishedAt: new Date().toISOString(), ok: false, created: 0, analyzed: 0, error: msg, notes: [] });
    addHistory(s, { type: 'scan-failed', title: '탐색 중단', detail: msg });
    fixed = true;
  });
  if (fixed) log('중단된 탐색 기록 정리');
  return fixed;
}
/** 탐색 실행. trigger: manual | scheduled | missed */
export async function runScan({ trigger = 'manual', slot = null, onProgress = () => {} } = {}) {
  if (running) return { ok: false, skipped: true, reason: '이미 탐색 중입니다' };
  const release = acquireLock('scan', { wait: false });
  if (!release) return { ok: false, skipped: true, reason: '다른 프로세스에서 이미 탐색 중입니다' };
  running = true;
  const scanId = newId();
  const startedAt = new Date().toISOString();
  updateState(s => { s.scan.running = true; s.scan.lastAttempt = startedAt; s.scan.current = { scanId, trigger, startedAt, step: '시작' }; });
  const progress = (step) => { onProgress(step); try { updateState(s => { if (s.scan.current) s.scan.current.step = step; }); } catch {} };
  const notes = [];
  let created = 0, analyzed = 0, ok = false, errMsg = null;
  try {
    const state = readState();
    const settings = state.settings;
    const installed = detectInstalled(settings);
    // 0) 이미 가진 스킬의 업데이트 확인 (GitHub 요청 한도가 적으므로 새 스킬 검색보다 먼저)
    let upd = null;
    try { upd = await checkUpdates({ progress, notes, scanId }); } catch (e) { notes.push('업데이트 확인 실패: ' + e.message); }
    // 1) 저장소 검색
    progress('GitHub에서 저장소 검색 중');
    const repos = new Map();
    for (const q of QUERIES()) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await ghJson(`/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=25`);
          for (const it of r.items || []) if (!it.fork && !it.archived) repos.set(it.full_name, it);
          break;
        } catch (e) {
          // 검색 한도(비인증 분당 10회)는 1분 안에 풀리므로 잠시 기다렸다 다시 시도
          const wait = e instanceof RateLimitError ? new Date(e.resetAt) - Date.now() + 1500 : -1;
          if (attempt === 0 && wait > 0 && wait < 75000) { progress(`GitHub 검색 한도 대기 중 (${Math.ceil(wait / 1000)}초)`); await new Promise(r => setTimeout(r, wait)); continue; }
          notes.push(e instanceof RateLimitError ? e.message : `검색 실패 (${q}): ${e.message}`);
          break;
        }
      }
    }
    if (!repos.size) throw new Error('검색 결과를 가져오지 못했습니다. ' + notes.join(' / '));
    markGithubResult(true);
    // 사전 정렬: 스타(로그) + 최근 업데이트
    // 스킬 모음이 주목적인 저장소 우대 (큰 앱 저장소 안의 내부용 스킬보다)
    const focus = (r) => /skill/i.test(`${r.name} ${r.description || ''} ${(r.topics || []).join(' ')}`) ? 0.3 : 0;
    const preScore = (x) => x.ev.components.popularity * 0.5 + x.ev.components.maintenance * 0.3 + focus(x.r);
    const pre = [...repos.values()].map(r => ({ r, ev: evaluateRepo(r, state.starSnapshots[r.full_name]) }))
      .sort((a, b) => preScore(b) - preScore(a))
      .slice(0, settings.maxRepos);

    // 2) 저장소별 스킬 목록·SKILL.md (승인 대상이 될 정확한 커밋 고정)
    const candidates = [];
    for (const { r, ev } of pre) {
      progress(`저장소 검사: ${r.full_name}`);
      try {
        if (rateInfo('core') && rateInfo('core').remaining < 4) { notes.push('GitHub 요청 한도가 거의 소진되어 일부 저장소를 건너뜀'); break; }
        const info = await listRepoSkills(r.full_name, r.default_branch);
        if (info.totalSkills > info.skills.length) notes.push(`${r.full_name}: 스킬 ${info.totalSkills}개 중 ${info.skills.length}개만 검사`);
        for (const sk of info.skills) {
          const mdBuf = await rawFile(info.owner, info.name, info.commitSha, (sk.dir ? sk.dir + '/' : '') + 'SKILL.md').catch(() => null);
          if (!mdBuf) continue;
          const skillMd = mdBuf.toString('utf8');
          const fm = parseFrontmatter(skillMd);
          candidates.push({ repo: r, repoEval: ev, info, sk, skillMd, fm, name: fm.data.name || (sk.dir ? sk.dir.split('/').pop() : r.name) });
        }
      } catch (e) {
        if (e instanceof RateLimitError) { notes.push(e.message); break; }
        notes.push(`${r.full_name}: ${e.message}`);
      }
    }
    // 스타 기록 저장 (추세 계산용, 하루 1회)
    updateState(s => {
      for (const { r } of pre) {
        const arr = s.starSnapshots[r.full_name] ||= [];
        const last = arr[arr.length - 1];
        if (!last || Date.now() - new Date(last.at) > 0.9 * DAY) arr.push({ at: new Date().toISOString(), stars: r.stargazers_count });
        if (arr.length > 60) arr.splice(0, arr.length - 60);
      }
    });

    // 3) 필터: 거절 이력·설치 여부·중복
    const st = readState();
    // skills 도구로 설치한 스킬은 "업데이트 필요" 목록에서 다루므로 새 추천에서 제외
    const cliKeys = new Set(updateSources(settings, st, installed).filter(x => x.manager === 'skills-cli').map(x => skillKey(x.repo, x.path)));
    const managedByKey = new Map(Object.values(st.installed).filter(m => m.source?.repo).map(m => [skillKey(m.source.repo, m.source.path), m]));
    const pending = new Map(Object.values(st.recommendations).filter(x => ['new', 'failed'].includes(x.status)).map(x => [x.key + '@' + x.skill.treeSha, x]));
    const scored = [];
    for (const c of candidates) {
      const key = skillKey(c.repo.full_name, c.sk.dir);
      if (cliKeys.has(key)) continue;
      const installedMeta = managedByKey.get(key);
      let kind = 'new';
      if (installedMeta) {
        if (installedMeta.source.treeSha === c.sk.treeSha) continue; // 이미 같은 버전 설치
        kind = 'update';
      }
      if (installed.some(s => s.hash === contentHash(c.skillMd))) continue; // 동일 내용이 이미 설치됨(외부 설치)
      const rejs = st.decisions[key]?.rejected || [];
      let reRecommend = null;
      if (rejs.some(x => x.treeSha === c.sk.treeSha)) continue; // 같은 버전 거절 → 다시 추천하지 않음
      if (rejs.length) {
        const last = rejs[rejs.length - 1];
        const ch = changeSinceRejection(last, c.sk.files, c.skillMd);
        if (!ch.important) continue;
        reRecommend = { previousRejectedAt: last.at, previousReason: last.reason || '', changes: ch.summary };
      }
      if (pending.has(key + '@' + c.sk.treeSha)) continue; // 이미 대기 중인 동일 추천
      const se = evaluateSkill(c.skillMd, c.sk.files.map(f => f.path), c.info.hasReadme, installed);
      if (!se.validation.ok) continue;
      const comps = { ...c.repoEval.components, docs: se.docs, compat: se.compat, relevance: se.relevance, improvement: null };
      // 앱 저장소 내부 개발용 폴더(.claude/skills 등)의 스킬은 그 프로젝트 전용일 가능성이 높아 순위를 낮춤
      const internal = /^\.(claude|agents|github|cursor)\//.test(c.sk.dir) && !/skill/i.test(c.repo.name);
      scored.push({ ...c, key, kind, installedMeta, reRecommend, skillEval: se, comps, internal, pre: totalScore(comps).score * (internal ? 0.6 : 1) });
    }
    scored.sort((a, b) => b.pre - a.pre);
    const perRepo = {};
    const finalists = [];
    for (const c of scored) {
      if ((perRepo[c.repo.full_name] || 0) >= 2) continue;
      perRepo[c.repo.full_name] = (perRepo[c.repo.full_name] || 0) + 1;
      finalists.push(c);
      if (finalists.length >= settings.maxAnalyze + 3) break; // 특정 프로젝트 전용으로 판정되어 빠지는 경우 대비
    }

    // 4) 개별 스킬 최근 변경일 + Claude 한국어 분석
    const recs = [];
    const ctx = { scanId, settings, installed, notes, analyzed: 0 };
    for (const c of finalists) {
      if (recs.length >= settings.maxAnalyze) break;
      progress(`분석 중: ${c.name}`);
      const rec = await buildRecommendation(c, ctx);
      if (rec) recs.push(rec);
    }
    analyzed += ctx.analyzed;
    // 5) 설치된 스킬 한국어 설명 (내용 해시로 캐시)
    if (settings.useClaude) {
      const need = installed.filter(s => !st.explanations[s.hash]).slice(0, 24);
      for (let i = 0; i < need.length; i += 8) {
        progress(`내 스킬 설명 생성 중 (${i + 1}/${need.length})`);
        try {
          const batch = need.slice(i, i + 8);
          const r = await runClaudeJson(buildExplainPrompt(batch), EXPLAIN_SCHEMA, { model: settings.claudeModel });
          updateState(s => { for (const it of r.data.items) { const sk = batch.find(b => b.name === it.name); if (sk) s.explanations[sk.hash] = { ...it, at: new Date().toISOString(), source: 'claude' }; } });
        } catch (e) { notes.push('내 스킬 설명 생성 실패: ' + e.message); }
      }
    }
    // 6) 저장
    updateState(s => {
      for (const r of recs) s.recommendations[r.id] = r;
      created = recs.length;
      s.unseenRecommendations += recs.length;
      s.scan.lastSuccess = new Date().toISOString(); s.scan.lastError = null;
      s.scan.lastScanId = scanId;
      addHistory(s, { type: 'scan', title: `탐색 완료 (${triggerKo(trigger)})`, detail: `저장소 ${pre.length}개·스킬 ${candidates.length}개 검사, 새 추천 ${recs.length}개` + (notes.length ? ` / 참고: ${notes.slice(0, 3).join(' / ')}` : '') });
    });
    ok = true;
    const updN = upd?.counts?.update || 0;
    if ((recs.length || updN) && readState().settings.notify.windows) windowsToast('predator: 새 스킬 추천', [recs.length ? `새 추천 ${recs.length}개` : '', updN ? `업데이트 필요 ${updN}개` : ''].filter(Boolean).join(', ') + '를 찾았습니다. 앱에서 확인하세요.');
  } catch (e) {
    errMsg = e.message;
    markGithubResult(false, e);
    log('탐색 실패: ' + e.stack);
    updateState(s => { s.scan.lastError = { at: new Date().toISOString(), message: e.message }; addHistory(s, { type: 'scan-failed', title: `탐색 실패 (${triggerKo(trigger)})`, detail: e.message }); });
  } finally {
    updateState(s => {
      s.scan.running = false; s.scan.current = null;
      if (slot && ok) s.scan.lastSlotHandled = slot;
      s.scan.runs.unshift({ scanId, trigger, slot, startedAt, finishedAt: new Date().toISOString(), ok, created, analyzed, error: errMsg, notes: notes.slice(0, 10) });
      s.scan.runs.length = Math.min(s.scan.runs.length, 50);
      s.github.rateLimit = rateInfo('core'); s.github.rateLimits = allRates();
    });
    running = false; release();
  }
  return { ok, created, analyzed, notes, error: errMsg };
}
/** 후보 하나를 평가·분석해 추천 기록을 만든다 (탐색과 업데이트 확인에서 함께 사용). 제외되면 null */
export async function buildRecommendation(c, ctx) {
  const { scanId, settings, installed, notes } = ctx;
  let lastPathCommit = null;
  try {
    const cm = await ghJson(`/repos/${c.info.owner}/${c.info.name}/commits?sha=${c.info.commitSha}&per_page=1${c.sk.dir ? '&path=' + encodeURIComponent(c.sk.dir) : ''}`);
    if (cm[0]) lastPathCommit = { sha: cm[0].sha, date: cm[0].commit.committer?.date, message: cm[0].commit.message.split('\n')[0].slice(0, 120) };
  } catch (e) { if (e instanceof RateLimitError) notes.push(e.message); }
  const related = installed.map(s => ({ s, sc: similarity(`${c.fm.data.name} ${c.fm.data.description} ${c.fm.body.slice(0, 2000)}`, `${s.name} ${s.description} ${s.bodyPreview}`) }))
    .sort((a, b) => b.sc - a.sc).slice(0, 10).map(x => x.s);
  let analysis = null, analysisSource = 'heuristic', analysisError = null;
  if (settings.useClaude) {
    try {
      const r = await runClaudeJson(buildAnalysisPrompt({ repo: c.repo.full_name, path: c.sk.dir || '(저장소 루트)', skillMd: c.skillMd }, related), ANALYSIS_SCHEMA, { model: settings.claudeModel });
      analysis = r.data; analysisSource = 'claude'; ctx.analyzed++;
      analysis.comparisons = analysis.comparisons.filter(x => installed.some(s => s.name === x.installed));
    } catch (e) { analysisError = e.message; notes.push(`${c.name} 분석 실패: ${e.message}`); }
  }
  if (analysis?.generalUse === 'project_specific' && c.kind !== 'update') { notes.push(`${c.name}: 특정 프로젝트 전용 스킬로 판단되어 추천에서 제외 (${analysis.generalUseReason || ''})`.slice(0, 200)); return null; }
  if (!analysis) analysis = heuristicAnalysis(c, related);
  if (analysisSource !== 'claude' && c.internal) analysis.whenUseful += ' (주의: 저장소 내부 개발용 폴더에 있는 스킬이라 그 프로젝트 전용일 수 있습니다.)';
  c.comps.improvement = improvementFrom(analysisSource === 'claude' ? analysis : null);
  const total = totalScore(c.comps);
  const req = analyzeRequirements(c.skillMd, c.sk.files.map(f => f.path));
  const treeUrl = `https://github.com/${c.repo.full_name}/tree/${c.info.commitSha}/${c.sk.dir}`;
  return {
    id: newId(), key: c.key, kind: c.kind, scanId, createdAt: new Date().toISOString(), status: 'new', source: 'github-live',
    repo: { fullName: c.repo.full_name, url: c.repo.html_url, description: c.repo.description, topics: c.repo.topics, defaultBranch: c.repo.default_branch, isPlugin: c.info.isPlugin, totalSkills: c.info.totalSkills, eval: c.repoEval },
    skill: {
      name: c.name, dir: c.sk.dir, dirName: safeDirName(c.fm.data.name || (c.sk.dir ? c.sk.dir.split('/').pop() : c.repo.name)),
      description: typeof c.fm.data.description === 'string' ? c.fm.data.description : '', url: treeUrl,
      commitSha: c.info.commitSha, commitDate: c.info.commitDate, treeSha: c.sk.treeSha, files: c.sk.files, skillMd: c.skillMd.slice(0, 60000),
      lastPathCommit, eval: { docs: c.skillEval.docs, compat: c.skillEval.compat, relevance: c.skillEval.relevance, mostSimilar: c.skillEval.mostSimilar, warnings: c.skillEval.validation.warnings, hasExamples: c.skillEval.hasExamples },
    },
    components: c.comps, score: total.score, missing: total.missing,
    requirements: req, analysis, analysisSource, analysisError, reRecommend: c.reRecommend,
    updateOf: c.installedMeta?.dirName || null,
    checkedAt: new Date().toISOString(),
    evidence: [c.repo.html_url, treeUrl, `https://github.com/${c.repo.full_name}/commits/${c.info.commitSha}`],
  };
}

const triggerKo = (t) => ({ manual: '수동 실행', scheduled: '예약 실행', missed: '누락된 예약 실행' }[t] || t);
export const safeDirName = (n) => String(n).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'skill';

function heuristicAnalysis(c, related) {
  const d = typeof c.fm.data.description === 'string' ? c.fm.data.description : '';
  return {
    oneLine: `(자동 번역 없음) ${d.slice(0, 200)}`,
    whenUseful: '설정에서 "Claude로 한국어 설명 생성"이 꺼져 있거나 분석에 실패해 원문 설명만 표시합니다.',
    howItWorks: 'Claude가 대화 내용과 이 스킬의 설명(description)을 비교해 필요할 때 지침(SKILL.md)을 불러와 따릅니다. 이름 앞에 /를 붙여 직접 부를 수도 있습니다.',
    example: `/${c.name}`, requirementsKo: '아래 "필요한 것" 항목(자동 검사 결과)을 확인하세요.', docQuality: c.skillMd.length > 3000 ? '충실' : c.skillMd.length > 800 ? '보통' : '부족',
    performanceClaims: [],
    comparisons: related.slice(0, 3).filter(s => similarity(`${c.fm.data.name} ${d}`, `${s.name} ${s.description}`) > 0.12)
      .map(s => ({ installed: s.name, relation: 'uncertain', confidence: 'low', reason: '키워드가 일부 비슷하지만, 자동 분석 없이 기능이 같은지 판단할 수 없습니다.', gains: '확인되지 않음', losses: '확인되지 않음' })),
  };
}

/** 현재 설치된 스킬 기준으로 추천 하나를 다시 분석 (설치 상태가 바뀌었을 때) */
export async function reanalyze(recId) {
  const st = readState();
  const rec = st.recommendations[recId];
  if (!rec) return { ok: false, reason: '추천을 찾을 수 없습니다' };
  const installed = detectInstalled(st.settings);
  const fm = parseFrontmatter(rec.skill.skillMd);
  const related = installed.map(s => ({ s, sc: similarity(`${fm.data.name} ${fm.data.description} ${fm.body.slice(0, 2000)}`, `${s.name} ${s.description} ${s.bodyPreview}`) }))
    .sort((a, b) => b.sc - a.sc).slice(0, 10).map(x => x.s);
  const r = await runClaudeJson(buildAnalysisPrompt({ repo: rec.repo.fullName, path: rec.skill.dir || '(저장소 루트)', skillMd: rec.skill.skillMd }, related), ANALYSIS_SCHEMA, { model: st.settings.claudeModel });
  const analysis = r.data;
  analysis.comparisons = analysis.comparisons.filter(x => installed.some(s => s.name === x.installed));
  updateState(s => {
    const x = s.recommendations[recId];
    x.analysis = analysis; x.analysisSource = 'claude'; x.analysisError = null; x.reanalyzedAt = new Date().toISOString();
    x.components.improvement = improvementFrom(analysis);
    const t = totalScore(x.components); x.score = t.score; x.missing = t.missing;
    addHistory(s, { type: 'settings', title: `다시 비교: ${x.skill.name}`, detail: `설치 스킬 ${installed.length}개 기준` });
  });
  return { ok: true };
}
