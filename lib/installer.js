// 승인한 스킬만 설치·교체·제거·복원. 순서: 백업 → 임시 다운로드 → 검증 → 적용/기존 제거 → 확인 → (실패 시) 자동 복원
import fs from 'node:fs';
import path from 'node:path';
import { P, readState, updateState, addHistory, acquireLock, log, newId } from './store.js';
import { rawFile, gitBlobSha } from './github.js';
import { skillsRoot, validateSkill, parseFrontmatter, manifest, detectInstalled, listFiles } from './skills.js';
import { probeSkills } from './claude.js';

const now = () => new Date().toISOString();
const inFlight = new Set();

function step(opId, name, status, detail = '') {
  updateState(s => {
    const op = s.operations[opId]; if (!op) return;
    const ex = op.steps.find(x => x.name === name);
    if (ex) Object.assign(ex, { status, detail, at: now() }); else op.steps.push({ name, status, detail, at: now() });
  });
}
function setOp(opId, patch) { updateState(s => Object.assign(s.operations[opId], patch)); }

function copyDir(src, dst) { fs.cpSync(src, dst, { recursive: true, errorOnExist: false, force: true, verbatimSymlinks: true }); }
function renameRetry(a, b) {
  for (let i = 0; i < 10; i++) { try { fs.renameSync(a, b); return; } catch (e) { if (i === 9 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); } }
}
/** 백업 폴더는 Claude가 스킬로 읽지 않는 ~/.predator/backups 아래에 보관 */
function backupDir(opId) { return path.join(P.backups, opId); }

/** 교체 후보 계산: 승인 화면에 표시되는 정확한 제거 대상 */
export function replacementPlan(rec, state) {
  const installed = detectInstalled(state.settings);
  const byName = new Map(installed.map(s => [s.name, s]));
  const out = [];
  if (rec.kind === 'update' && rec.updateOf) {
    const s = installed.find(x => x.dirName === rec.updateOf && x.kind === 'managed-root');
    if (s) out.push({ dirName: s.dirName, name: s.name, relation: 'update', auto: true, reason: '같은 스킬의 새 버전으로 업데이트', manageable: true });
  }
  for (const c of rec.analysis?.comparisons || []) {
    const s = byName.get(c.installed);
    if (!s) continue;
    const manageable = s.kind === 'managed-root';
    if (c.relation === 'same' && c.confidence !== 'low') out.push({ dirName: s.dirName, name: s.name, relation: 'same', auto: manageable, manageable, reason: c.reason, losses: c.losses, gains: c.gains });
    else if (c.relation === 'replace_loses') out.push({ dirName: s.dirName, name: s.name, relation: 'replace_loses', auto: false, manageable, reason: c.reason, losses: c.losses, gains: c.gains });
    else if (c.relation === 'uncertain' || (c.relation === 'same' && c.confidence === 'low')) out.push({ dirName: s.dirName, name: s.name, relation: 'uncertain', auto: false, manageable, reason: c.reason, losses: c.losses, gains: c.gains });
  }
  // 같은 이름 충돌: 새 스킬 폴더 이름이 이미 쓰이고 있으면 표시
  const conflict = installed.find(x => x.kind === 'managed-root' && x.dirName === rec.skill.dirName && !out.some(o => o.dirName === x.dirName));
  return { targets: out, nameConflict: conflict ? { dirName: conflict.dirName, name: conflict.name } : null };
}

/**
 * 승인 실행. mode: install(신규) | replace(교체)
 * removeTargets: 승인 화면에서 표시·선택된 제거 대상 dirName 목록 (이 범위 밖은 절대 제거하지 않음)
 */
export async function approve(recId, { mode, removeTargets = [] } = {}) {
  if (inFlight.has(recId)) return { ok: false, reason: '이미 처리 중입니다' };
  inFlight.add(recId);
  let opId = null;
  try {
    const st0 = readState();
    const rec0 = st0.recommendations[recId];
    if (!rec0) return { ok: false, reason: '추천을 찾을 수 없습니다' };
    const plan = replacementPlan(rec0, st0);
    const allowed = new Set(plan.targets.filter(t => t.manageable).map(t => t.dirName));
    removeTargets = [...new Set(removeTargets)];
    for (const t of removeTargets) if (!allowed.has(t)) return { ok: false, reason: `"${t}"은(는) 이 추천의 교체 대상으로 표시되지 않았거나 predator가 관리할 수 없는 스킬입니다` };
    if (mode === 'install' && removeTargets.length) return { ok: false, reason: '신규 설치에서는 기존 스킬을 제거하지 않습니다' };
    if (mode === 'replace' && !removeTargets.length) return { ok: false, reason: '교체할 기존 스킬이 선택되지 않았습니다' };
    if (plan.nameConflict && !removeTargets.includes(plan.nameConflict.dirName)) return { ok: false, reason: `같은 폴더 이름(${plan.nameConflict.dirName})의 스킬이 이미 있습니다. 교체 대상으로 선택하지 않으면 설치할 수 없습니다.` };

    // 중복 클릭·중복 실행 방지: 상태 잠금 안에서 상태 전환
    const root = skillsRoot(st0.settings);
    opId = newId();
    const claimed = updateState(s => {
      const rec = s.recommendations[recId];
      if (!['new', 'failed'].includes(rec.status)) return false;
      rec.status = 'in_progress'; rec.opId = opId;
      s.operations[opId] = {
        id: opId, type: mode === 'replace' ? (rec.kind === 'update' ? 'update' : 'replace') : 'install', recId, status: 'running', stage: null, startedAt: now(), steps: [],
        approval: {
          at: now(), repo: rec.repo.fullName, path: rec.skill.dir || '.', commitSha: rec.skill.commitSha, treeSha: rec.skill.treeSha,
          skillName: rec.skill.name, dirName: rec.skill.dirName, scope: s.settings.skillsRootOverride ? 'test' : s.settings.scope, root,
          removeTargets, fileCount: rec.skill.files.length,
        },
      };
      addHistory(s, { type: 'approve', opId, title: `${mode === 'replace' ? '교체' : '설치'} 승인: ${rec.skill.name}`, detail: `버전(커밋) ${rec.skill.commitSha.slice(0, 7)} · 설치 위치 ${root}` + (removeTargets.length ? ` · 제거 대상: ${removeTargets.join(', ')}` : '') });
      return true;
    });
    if (!claimed) return { ok: false, reason: '이미 처리되었거나 처리 중인 추천입니다' };
    const release = acquireLock('install', { wait: true, timeoutMs: 600000 });
    if (!release) throw new Error('다른 설치 작업이 끝나지 않았습니다');
    try { return await execute(opId); } finally { release(); }
  } finally { inFlight.delete(recId); }
}

async function execute(opId) {
  const s0 = readState();
  const op = s0.operations[opId];
  const rec = s0.recommendations[op.recId];
  const { root, removeTargets, dirName } = op.approval;
  const bdir = backupDir(opId);
  const stage = path.join(P.staging, opId);
  const newDir = path.join(root, dirName);
  const moved = []; // [{from, to}] 활성 위치에서 옮긴 기존 스킬
  let placed = false;
  const rootExisted = fs.existsSync(root);
  try {
    // 1) 백업
    step(opId, '1. 기존 스킬 백업', 'running');
    fs.mkdirSync(bdir, { recursive: true });
    const modified = [];
    for (const t of removeTargets) {
      const src = path.join(root, t);
      if (!fs.existsSync(src)) throw new Error(`제거 대상 "${t}"이(가) 설치 위치에 없습니다`);
      copyDir(src, path.join(bdir, t));
      const meta = s0.installed[t];
      if (meta?.manifest) {
        const cur = manifest(src);
        for (const [f, h] of Object.entries(cur)) if (meta.manifest[f] !== h) modified.push(`${t}/${f}`);
      }
    }
    fs.writeFileSync(path.join(bdir, 'backup.json'), JSON.stringify({ opId, root, at: now(), targets: removeTargets, metas: Object.fromEntries(removeTargets.map(t => [t, s0.installed[t] || null])) }, null, 1));
    step(opId, '1. 기존 스킬 백업', 'done', removeTargets.length ? `${removeTargets.join(', ')} → ${bdir}` + (modified.length ? ` (사용자가 수정한 파일 ${modified.length}개 포함, 백업에 보존)` : '') : '제거 대상 없음');

    // 2) 임시 위치에 정확한 커밋 다운로드 + 파일 해시 검증
    step(opId, '2. 임시 위치에 다운로드', 'running');
    const [owner, name] = rec.repo.fullName.split('/');
    const sdir = path.join(stage, dirName);
    fs.mkdirSync(sdir, { recursive: true });
    const sizes = {};
    for (const f of rec.skill.files) {
      if (f.path.includes('..') || path.isAbsolute(f.path)) throw new Error('허용되지 않는 경로: ' + f.path);
      const repoPath = (rec.skill.dir ? rec.skill.dir + '/' : '') + f.path;
      const buf = await rawFile(owner, name, rec.skill.commitSha, repoPath);
      const sha = gitBlobSha(buf);
      if (sha !== f.sha) throw new Error(`파일 내용이 승인한 버전과 다릅니다: ${f.path} (기대 ${f.sha.slice(0, 7)}, 실제 ${sha.slice(0, 7)})`);
      const dst = path.join(sdir, ...f.path.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, buf);
      sizes[f.path] = buf.length;
    }
    setOp(opId, { stage: 'downloaded' });
    step(opId, '2. 임시 위치에 다운로드', 'done', `파일 ${rec.skill.files.length}개, 커밋 ${rec.skill.commitSha.slice(0, 7)}의 내용과 해시 일치 확인`);

    // 3) 구조·호환성 검증
    step(opId, '3. 파일 구조·호환성 검증', 'running');
    const md = fs.readFileSync(path.join(sdir, 'SKILL.md'), 'utf8');
    if (md !== rec.skill.skillMd && rec.skill.skillMd.length < 60000) throw new Error('SKILL.md가 승인 화면에서 검토한 내용과 다릅니다');
    const v = validateSkill({ skillMd: md, files: listFiles(sdir), sizes });
    if (!v.ok) throw new Error('검증 실패: ' + v.errors.join('; '));
    const skillName = parseFrontmatter(md).data.name || dirName;
    step(opId, '3. 파일 구조·호환성 검증', 'done', v.warnings.length ? '경고: ' + v.warnings.join(' / ') : 'SKILL.md 형식 정상');

    // 4) 적용: 기존 스킬을 활성 위치 밖으로 옮기고 새 스킬 배치
    step(opId, '4. 새 스킬 적용 및 기존 스킬 제거', 'running');
    fs.mkdirSync(root, { recursive: true });
    for (const t of removeTargets) {
      const from = path.join(root, t), to = path.join(stage, '__old__' + t);
      renameRetry(from, to); moved.push({ from, to });
    }
    if (fs.existsSync(newDir)) throw new Error(`설치 위치에 같은 이름의 폴더가 있습니다: ${newDir}`);
    renameRetry(sdir, newDir); placed = true;
    const man = manifest(newDir);
    setOp(opId, { stage: 'installed' });
    if (process.env.PREDATOR_FAULT === 'after-apply') throw new Error('테스트용 장애 주입: 적용 직후 실패');
    step(opId, '4. 새 스킬 적용 및 기존 스킬 제거', 'done', `${newDir}` + (removeTargets.length ? ` / 활성 위치에서 제거: ${removeTargets.join(', ')}` : ''));

    // 5) 적용 확인: 새 Claude Code 세션이 스킬을 인식하는지
    step(opId, '5. Claude 인식 확인', 'running');
    const probeCwd = readState().settings.scope === 'project' && readState().settings.projectPath ? readState().settings.projectPath : (process.env.PREDATOR_PROBE_CWD || P.probe);
    const pr = process.env.PREDATOR_SKIP_PROBE ? { ok: false, reason: '확인 생략(테스트 설정)' } : await probeSkills(probeCwd);
    let verify;
    if (pr.ok) {
      const seen = pr.skills.includes(skillName) || pr.skills.includes(dirName);
      const stillOld = removeTargets.filter(t => t !== dirName && pr.skills.includes(t));
      if (!seen) throw new Error(`새 Claude 세션의 스킬 목록에 "${skillName}"이(가) 보이지 않습니다`);
      if (stillOld.length) throw new Error(`제거한 스킬이 여전히 인식됩니다: ${stillOld.join(', ')}`);
      verify = { status: 'verified', at: now(), detail: `Claude Code ${pr.version} 새 세션에서 인식 확인` };
    } else verify = { status: 'unverified', at: now(), detail: '적용 확인 불가: ' + pr.reason };
    step(opId, '5. Claude 인식 확인', verify.status === 'verified' ? 'done' : 'warn', verify.detail);

    // 기록
    for (const m of moved) fs.rmSync(m.to, { recursive: true, force: true }); // 백업본은 bdir에 남아 있음
    fs.rmSync(stage, { recursive: true, force: true });
    updateState(s => {
      const removedMetas = {};
      for (const t of removeTargets) { removedMetas[t] = s.installed[t] || null; delete s.installed[t]; }
      s.installed[dirName] = {
        dirName, name: skillName, root, installedBy: 'predator', installedAt: now(), lastVerifiedAt: verify.status === 'verified' ? verify.at : null, verify,
        source: { repo: rec.repo.fullName, path: rec.skill.dir || '', commitSha: rec.skill.commitSha, treeSha: rec.skill.treeSha, url: rec.skill.url, commitDate: rec.skill.commitDate },
        manifest: man, opId, recId: rec.id,
      };
      const op = s.operations[opId];
      Object.assign(op, { status: 'success', stage: verify.status === 'verified' ? 'verified' : 'installed', finishedAt: now(), verify, removedMetas, restorable: true, newRootCreated: !rootExisted });
      s.recommendations[rec.id].status = 'installed';
      addHistory(s, { type: op.type, opId, title: `${{ install: '설치', replace: '교체', update: '업데이트' }[op.type]} 완료: ${skillName}`, detail: `${verify.status === 'verified' ? '적용 확인됨' : '설치 완료 · 적용 미확인'} — ${verify.detail}` + (removeTargets.length ? ` / 제거: ${removeTargets.join(', ')} (백업 보관)` : '') + (!rootExisted ? ' / 새 스킬 폴더를 만들었으므로 열려 있는 Claude Code 세션에서는 /reload-skills 실행 필요' : '') });
    });
    return { ok: true, opId, verify };
  } catch (e) {
    log(`작업 ${opId} 실패: ${e.stack}`);
    // 6) 자동 복원
    let restored = true, rdetail = [];
    try {
      if (placed && fs.existsSync(newDir)) { fs.rmSync(newDir, { recursive: true, force: true }); rdetail.push('새 스킬 제거'); }
      for (const m of moved.reverse()) {
        if (fs.existsSync(m.to)) renameRetry(m.to, m.from);
        else copyDir(path.join(bdir, path.basename(m.from)), m.from);
        rdetail.push(`${path.basename(m.from)} 복원`);
      }
      for (const t of removeTargets) if (!fs.existsSync(path.join(root, t)) && fs.existsSync(path.join(bdir, t))) { copyDir(path.join(bdir, t), path.join(root, t)); rdetail.push(`${t} 백업에서 복원`); }
      fs.rmSync(stage, { recursive: true, force: true });
    } catch (re) { restored = false; rdetail.push('복원 오류: ' + re.message); }
    step(opId, '6. 실패 → 기존 상태 복원', restored ? 'done' : 'error', rdetail.join(', ') || '변경 사항 없음');
    updateState(s => {
      const op = s.operations[opId];
      Object.assign(op, { status: restored ? 'failed_rolled_back' : 'failed', error: e.message, finishedAt: now(), restorable: false });
      s.recommendations[op.recId].status = 'failed';
      s.recommendations[op.recId].lastError = e.message;
      addHistory(s, { type: 'failed', opId, title: `실패: ${op.approval.skillName}`, detail: `${e.message} → ${restored ? '기존 상태로 자동 복원됨' : '복원 중 문제 발생, 백업 위치: ' + bdir}` });
    });
    return { ok: false, opId, reason: e.message, restored };
  }
}

/** 성공한 설치·교체·제거를 되돌리기 */
export async function restore(opId) {
  const release = acquireLock('install', { wait: false });
  if (!release) return { ok: false, reason: '다른 설치 작업이 진행 중입니다' };
  try {
    const claimed = updateState(s => {
      const op = s.operations[opId];
      if (!op || op.status !== 'success' || !op.restorable || op.restoring) return false;
      op.restoring = true; return true;
    });
    if (!claimed) return { ok: false, reason: '되돌릴 수 없는 작업입니다(이미 되돌렸거나 실패한 작업)' };
    const s0 = readState();
    const op = s0.operations[opId];
    const { root } = op.approval;
    const bdir = backupDir(opId);
    const rop = newId();
    const rbdir = backupDir(rop);
    const done = [];
    try {
      // 현재 설치된 새 스킬도 백업 후 제거
      if (op.type !== 'remove') {
        const cur = path.join(root, op.approval.dirName);
        if (fs.existsSync(cur)) { fs.mkdirSync(rbdir, { recursive: true }); copyDir(cur, path.join(rbdir, op.approval.dirName)); fs.rmSync(cur, { recursive: true, force: true }); done.push(`${op.approval.dirName} 제거(백업 ${rbdir})`); }
      }
      for (const t of op.approval.removeTargets) {
        const dst = path.join(root, t);
        if (fs.existsSync(dst)) throw new Error(`복원 위치에 이미 "${t}" 폴더가 있습니다`);
        copyDir(path.join(bdir, t), dst); done.push(`${t} 복원`);
      }
      const pr = process.env.PREDATOR_SKIP_PROBE ? { ok: false, reason: '확인 생략(테스트 설정)' } : await probeSkills(s0.settings.scope === 'project' && s0.settings.projectPath ? s0.settings.projectPath : (process.env.PREDATOR_PROBE_CWD || P.probe));
      const verify = pr.ok ? { status: op.approval.removeTargets.every(t => pr.skills.includes(t) || pr.skills.includes(op.removedMetas?.[t]?.name)) ? 'verified' : 'mismatch', detail: `Claude Code 새 세션 스킬 목록 확인` } : { status: 'unverified', detail: pr.reason };
      updateState(s => {
        const o = s.operations[opId];
        o.restorable = false; o.restoring = false; o.restoredBy = rop; o.restoredAt = now();
        if (o.type !== 'remove') delete s.installed[o.approval.dirName];
        for (const t of o.approval.removeTargets) {
          const m = o.removedMetas?.[t];
          if (m) s.installed[t] = { ...m, restoredAt: now() };
        }
        s.operations[rop] = { id: rop, type: 'restore', of: opId, status: 'success', startedAt: now(), finishedAt: now(), steps: done.map(d => ({ name: d, status: 'done', at: now() })), verify, approval: { root, dirName: o.approval.dirName, removeTargets: [] } };
        if (o.recId && s.recommendations[o.recId]) s.recommendations[o.recId].status = 'restored';
        addHistory(s, { type: 'restore', opId: rop, title: `복원 완료: ${o.approval.removeTargets.join(', ') || o.approval.dirName}`, detail: done.join(', ') + ` / 확인: ${verify.status === 'verified' ? '인식 확인됨' : verify.detail}` });
      });
      return { ok: true, verify };
    } catch (e) {
      updateState(s => { s.operations[opId].restoring = false; addHistory(s, { type: 'failed', title: '복원 실패', detail: e.message + ' / 진행된 단계: ' + done.join(', ') }); });
      return { ok: false, reason: e.message };
    }
  } finally { release(); }
}

/** 제거(백업 후 활성 위치에서 이동). 외부 설치 스킬은 사용자가 명시적으로 승인한 경우에만 */
export async function removeSkill(dirName, { approvedExternal = false } = {}) {
  const release = acquireLock('install', { wait: false });
  if (!release) return { ok: false, reason: '다른 설치 작업이 진행 중입니다' };
  try {
    const s0 = readState();
    const root = skillsRoot(s0.settings);
    const sk = detectInstalled(s0.settings).find(x => x.dirName === dirName && x.kind === 'managed-root');
    if (!sk) return { ok: false, reason: 'predator가 관리할 수 있는 위치에 해당 스킬이 없습니다(플러그인·동기화·링크 스킬은 제거하지 않음)' };
    const managed = s0.installed[dirName]?.installedBy === 'predator';
    if (!managed && !approvedExternal) return { ok: false, reason: '외부에서 설치한 스킬은 제거 승인이 필요합니다' };
    const opId = newId();
    const bdir = backupDir(opId);
    fs.mkdirSync(bdir, { recursive: true });
    copyDir(sk.dir, path.join(bdir, dirName));
    fs.rmSync(sk.dir, { recursive: true, force: true });
    updateState(s => {
      const meta = s.installed[dirName] || null;
      delete s.installed[dirName];
      s.operations[opId] = { id: opId, type: 'remove', status: 'success', startedAt: now(), finishedAt: now(), restorable: true, removedMetas: { [dirName]: meta || { dirName, name: sk.name, installedBy: 'external' } }, steps: [{ name: '백업 후 제거', status: 'done', detail: bdir, at: now() }], approval: { at: now(), root, dirName, removeTargets: [dirName], skillName: sk.name } };
      addHistory(s, { type: 'remove', opId, title: `제거: ${sk.name}`, detail: `${managed ? 'predator 설치 스킬' : '외부 설치 스킬(사용자 승인)'} · 백업 ${bdir}` });
    });
    return { ok: true, opId };
  } finally { release(); }
}

export function reject(recId, reason = '') {
  return updateState(s => {
    const rec = s.recommendations[recId];
    if (!rec || !['new', 'failed'].includes(rec.status)) return { ok: false, reason: '거절할 수 없는 상태입니다' };
    rec.status = 'rejected'; rec.rejectedAt = now();
    const d = s.decisions[rec.key] ||= { rejected: [] };
    d.rejected.push({ treeSha: rec.skill.treeSha, commitSha: rec.skill.commitSha, at: now(), reason, files: rec.skill.files.map(f => ({ path: f.path, sha: f.sha })), skillMd: rec.skill.skillMd.slice(0, 20000) });
    addHistory(s, { type: 'reject', title: `거절: ${rec.skill.name}`, detail: `${rec.repo.fullName} @ ${rec.skill.commitSha.slice(0, 7)}` + (reason ? ` · 사유: ${reason}` : '') + ' — 같은 버전은 다시 추천하지 않음' });
    return { ok: true };
  });
}

/** 외부에서 설치된 스킬도 포함해 Claude 인식 상태를 다시 확인 */
export async function verifyAll() {
  const s0 = readState();
  const pr = await probeSkills(s0.settings.scope === 'project' && s0.settings.projectPath ? s0.settings.projectPath : (process.env.PREDATOR_PROBE_CWD || P.probe));
  updateState(s => {
    s.lastProbe = { at: now(), ok: pr.ok, skills: pr.skills || [], reason: pr.reason, version: pr.version };
    for (const m of Object.values(s.installed)) {
      if (!pr.ok) continue;
      const seen = pr.skills.includes(m.name) || pr.skills.includes(m.dirName);
      m.verify = { status: seen ? 'verified' : 'not_seen', at: now(), detail: seen ? '새 세션에서 인식 확인' : '새 세션 목록에 없음' };
      if (seen) m.lastVerifiedAt = now();
    }
  });
  return pr;
}
