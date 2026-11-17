// predator 화면 (의존성 없음)
const CSRF = document.querySelector('meta[name=csrf]').content;
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => /^https:\/\/(github\.com|raw\.githubusercontent\.com)\//.test(u || '') ? u : '#';
const link = (u, t) => `<a href="${esc(safeUrl(u))}" target="_blank" rel="noopener noreferrer">${esc(t || u)}</a>`;
const fmt = (iso) => { if (!iso) return '알 수 없음'; const d = new Date(iso); return isNaN(d) ? '알 수 없음' : d.toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' }); };
const days = (iso) => iso ? Math.round((Date.now() - new Date(iso)) / 864e5) : null;
const pct = (v) => v == null ? '<span class="chip warn">데이터 부족</span>' : `<span class="bar"><i style="width:${Math.round(v * 100)}%"></i></span> ${Math.round(v * 100)}점`;
const short = (sha) => sha ? esc(sha.slice(0, 7)) : '알 수 없음';
const WD = ['일', '월', '화', '수', '목', '금', '토'];

let S = null, tab = location.hash.slice(1) || 'recs', compareRec = null, showOld = false, filt = { q: '', cat: '', origin: '', upd: '' }, showUpdOthers = false;

async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', 'X-Predator-Token': CSRF }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({ ok: false, error: '응답 오류' }));
  if (!r.ok && j.error) throw new Error(j.error);
  return j;
}
function toast(msg, ms = 4000) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, ms); }
function modal(html) { $('#modalBody').innerHTML = html; $('#modal').hidden = false; }
function closeModal() { $('#modal').hidden = true; }
$('#modalX').onclick = closeModal;
$('#modal').onclick = (e) => { if (e.target.id === 'modal') closeModal(); };

async function load(force = true) {
  try {
    S = await api('GET', '/api/state');
    // 자동 새로고침 때는 입력 중인 양식(설정·비교)을 지우지 않도록 상태 표시줄만 갱신
    if (force || !['settings', 'compare'].includes(tab)) render(); else renderStatus();
  }
  catch (e) { $('#status').innerHTML = `<span class="chip bad">서버에 연결할 수 없습니다: ${esc(e.message)}</span>`; }
  clearTimeout(load.t);
  load.t = setTimeout(() => load(false),S?.scan?.running || S?.updates?.running || Object.values(S?.bench || {}).some(b => b.status === 'running') || S?.recommendations?.some(r => r.status === 'in_progress') ? 2500 : 20000);
}

function renderStatus() {
  const sc = S.scan, gh = S.github;
  const parts = [];
  if (sc.running) parts.push(`<span class="chip info">탐색 중… ${esc(sc.current?.step || '')}</span>`);
  if (S.updates?.running) parts.push(`<span class="chip info">업데이트 확인 중… ${esc(S.updates.step || '')}</span>`);
  const updN = Object.values(S.updates?.results || {}).filter(u => u.status === 'update').length;
  if (updN) parts.push(`<span class="chip warn">업데이트 필요한 스킬 ${updN}개</span>`);
  parts.push(`마지막 성공 탐색: <b>${fmt(sc.lastSuccess)}</b>`);
  parts.push(`다음 예약: <b>${S.settings.schedule.enabled ? fmt(S.schedule.next) : '꺼짐'}</b>`);
  if (sc.lastError && (!sc.lastSuccess || sc.lastError.at > sc.lastSuccess)) parts.push(`<span class="chip bad">최근 탐색 실패: ${esc(sc.lastError.message).slice(0, 120)}</span>`);
  if (sc.missedNotice) parts.push(`<span class="chip warn">컴퓨터가 꺼져 있어 놓친 예약(${fmt(sc.missedNotice.slot)})을 ${fmt(sc.missedNotice.detectedAt)}에 실행함</span>`);
  if (gh.rateLimit && gh.rateLimit.remaining < 10 && new Date(gh.rateLimit.resetAt) > Date.now()) parts.push(`<span class="chip warn">GitHub 남은 요청 ${gh.rateLimit.remaining}회 (초기화 ${fmt(gh.rateLimit.resetAt)})</span>`);
  $('#status').innerHTML = parts.join('');
  $('#scanBtn').disabled = sc.running;
  $('#scanBtn').textContent = sc.running ? '탐색 중…' : '지금 추천 찾기';
  const b = $('#badge'); b.hidden = !S.unseen; b.textContent = S.unseen;
}

function render() {
  renderStatus();
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  const m = $('#main');
  const keep = document.activeElement?.id;
  m.innerHTML = ({ recs: viewRecs, compare: viewCompare, mine: viewMine, history: viewHistory, settings: viewSettings }[tab] || viewRecs)();
  if (keep && document.getElementById(keep)) { const el = document.getElementById(keep); el.focus(); if (el.setSelectionRange && el.value) el.setSelectionRange(el.value.length, el.value.length); }
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { tab = b.dataset.tab; location.hash = tab; if (tab === 'recs' && S?.unseen) api('POST', '/api/seen').then(load); render(); });
$('#scanBtn').onclick = async () => { const r = await api('POST', '/api/scan'); toast(r.ok ? 'GitHub 탐색을 시작했습니다. 몇 분 걸릴 수 있습니다.' : r.reason); load(); };

/* ───────── 추천 ───────── */
const REL = { same: ['동일 기능 — 교체 가능', 'good'], overlap: ['일부 겹침 — 함께 사용 가치 있음', 'info'], replace_loses: ['대체 시 기존 기능 일부 사라짐', 'warn'], unrelated: ['관련 없음', ''], uncertain: ['교체 여부 확인 필요', 'warn'], update: ['같은 스킬의 새 버전', 'good'] };
const relChip = (r) => { const [t, c] = REL[r] || [r, '']; return `<span class="chip ${c}">${esc(t)}</span>`; };
const STATUS = { new: ['검토 대기', 'info'], in_progress: ['처리 중…', 'warn'], installed: ['설치됨', 'good'], rejected: ['거절함', ''], failed: ['실패 (기존 상태 복원됨)', 'bad'], restored: ['되돌림', ''] };

function reasonText(r) {
  const out = [];
  const ev = r.repo.eval;
  if (r.kind === 'update') out.push(`설치된 "${r.updateOf}"의 새 버전이 나왔습니다.`);
  if (r.reRecommend) out.push(`이전에 거절했지만(${fmt(r.reRecommend.previousRejectedAt)}) 중요한 변경이 있어 다시 추천합니다: ${r.reRecommend.changes}`);
  if (ev.stars >= 1000) out.push(`저장소가 널리 쓰입니다 (스타 ${ev.stars.toLocaleString()}개).`); else if (ev.stars >= 100) out.push(`저장소 스타 ${ev.stars.toLocaleString()}개.`);
  if (ev.daysSincePush <= 30) out.push(`${ev.daysSincePush === 0 ? '오늘' : ev.daysSincePush + '일 전'} 업데이트되는 등 꾸준히 관리되고 있습니다.`);
  if (r.components.docs >= 0.7) out.push('설명서와 예시가 충실합니다.');
  const cmp = (r.analysis?.comparisons || []).filter(c => ['same', 'replace_loses'].includes(c.relation));
  if (cmp.length) out.push(`설치된 ${cmp.map(c => `"${c.installed}"`).join(', ')}을(를) 대신할 수 있습니다.`);
  else if ((r.analysis?.comparisons || []).length === 0) out.push('지금 설치된 스킬에 없는 새 기능입니다.');
  if (r.analysis?.performanceClaims?.length) out.push('개발자가 성능 개선을 주장합니다(직접 검증 전).');
  return out;
}

function recCard(r) {
  const a = r.analysis || {};
  const ev = r.repo.eval, se = r.skill.eval;
  const plan = r.plan || { targets: [] };
  const autoT = plan.targets.filter(t => t.auto);
  const busy = r.status === 'in_progress';
  const actionable = ['new', 'failed'].includes(r.status);
  const req = r.requirements;
  return `<article class="card ${actionable || busy ? '' : 'dim'}" id="rec-${esc(r.id)}">
  <div class="row spread">
    <div>
      <h3 style="margin:0">${esc(r.skill.name)} ${r.kind === 'update' ? '<span class="chip good">업데이트</span>' : ''}</h3>
      <div class="small muted">${link(r.skill.url, `${r.repo.fullName}${r.skill.dir ? ' / ' + r.skill.dir : ''}`)} · 버전(커밋) ${short(r.skill.commitSha)}
        · <span class="chip ${r.source === 'github-live' ? 'good' : 'warn'}">${r.source === 'github-live' ? '실제 GitHub 조회 결과' : '예제 데이터'}</span>
        <span class="chip ${STATUS[r.status]?.[1] || ''}">${esc(STATUS[r.status]?.[0] || r.status)}</span></div>
    </div>
    <div class="score">${r.score ?? '–'}<small>종합 점수(100점)</small></div>
  </div>
  <p class="one">${esc(a.oneLine)}</p>
  ${r.analysisSource !== 'claude' ? `<div class="box warn">한국어 자동 분석이 없어 원문 설명을 그대로 보여줍니다.${r.analysisError ? ' (' + esc(r.analysisError).slice(0, 150) + ')' : ''}</div>` : ''}
  <div class="grid2">
    <div class="sec"><div class="t">이럴 때 유용해요</div>${esc(a.whenUseful)}</div>
    <div class="sec"><div class="t">어떻게 작동하나요</div>${esc(a.howItWorks)}</div>
  </div>
  <div class="sec"><div class="t">사용 예시</div><span class="chip info">${esc(a.example)}</span></div>
  <div class="sec"><div class="t">이번에 추천한 이유</div><ul style="margin:2px 0">${reasonText(r).map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>
  <div class="grid2">
    <div class="sec"><div class="t">저장소 전체 평가</div>
      스타 ${ev.stars?.toLocaleString()}개 · 최근 증가: ${ev.components.trend == null ? '<span class="chip warn">데이터 부족</span>' : esc(ev.trendText)}<br>
      저장소 최근 업데이트: ${fmt(ev.pushedAt)} (${ev.daysSincePush}일 전) ${ev.archived ? '<span class="chip bad">보관됨</span>' : ''}<br>라이선스: ${esc(ev.license)}</div>
    <div class="sec"><div class="t">이 스킬 자체 평가</div>
      이 스킬 폴더 최근 변경: ${r.skill.lastPathCommit ? fmt(r.skill.lastPathCommit.date) : '<span class="chip warn">데이터 부족</span>'}<br>
      문서 충실도 ${pct(se.docs)}<br>Claude Code 형식 호환 ${pct(se.compat)} ${se.warnings?.length ? `<span class="chip warn" title="${esc(se.warnings.join(' / '))}">경고 ${se.warnings.length}</span>` : ''}</div>
  </div>
  <div class="sec"><div class="t">필요한 것 (프로그램·권한·외부 서비스·비용)</div>
    ${esc(a.requirementsKo)}<br>
    <span class="small muted">자동 검사: 프로그램 ${req.programs.length ? req.programs.map(esc).join(', ') : '언급 없음'} · 외부 서비스 ${req.services.length ? req.services.map(esc).join(', ') : '언급 없음'} · 비용: ${esc(req.cost)}${req.scripts.length ? ` · 스크립트 파일 ${req.scripts.length}개 포함` : ''}</span>
    ${req.externalRefs.map(t => `<div class="box warn">${esc(t)}</div>`).join('')}</div>
  <div class="sec"><div class="t">현재 설치된 유사 스킬</div>
    ${(a.comparisons || []).length ? (a.comparisons).map(c => `<div>${relChip(c.relation)} <b>${esc(c.installed)}</b> — <span class="small">${esc(c.reason)}</span></div>`).join('') : '<span class="muted">비슷한 설치 스킬 없음</span>'}</div>
  ${plan.targets.length ? `<div class="sec"><div class="t">설치 시 교체될 기존 스킬</div>
    ${plan.targets.map(t => `<div class="box ${t.auto ? 'info' : 'warn'}">${relChip(t.relation)} <b>${esc(t.name)}</b> ${t.auto ? '(승인 후 교체 시 자동 제거)' : t.manageable ? '(자동 제거 대상 아님 — 승인 화면에서 직접 선택해야 제거)' : '(플러그인·동기화 스킬이라 predator가 제거하지 않음)'}
      <div class="small">이유: ${esc(t.reason)}</div>
      ${t.gains ? `<div class="small">얻는 점: ${esc(t.gains)}</div>` : ''}${t.losses ? `<div class="small">잃을 수 있는 기능: ${esc(t.losses)}</div>` : ''}</div>`).join('')}</div>` : ''}
  ${plan.nameConflict ? `<div class="box warn">같은 폴더 이름의 스킬 "${esc(plan.nameConflict.name)}"이(가) 이미 있어 신규 설치는 막힙니다. 교체 대상으로 선택해야 합니다.</div>` : ''}
  ${r.status === 'failed' ? `<div class="box bad">지난 시도 실패: ${esc(r.lastError)} — 기존 스킬은 그대로입니다.</div>` : ''}
  <div class="small muted sec">정보 확인: ${fmt(r.checkedAt)} · 근거: ${r.evidence.map(u => link(u, u.replace('https://github.com/', ''))).join(' · ')}</div>
  <div class="actions">
    ${actionable ? `<button class="primary" data-act="install" data-id="${esc(r.id)}" ${plan.nameConflict ? 'disabled' : ''}>승인 후 설치</button>
    <button class="primary" data-act="replace" data-id="${esc(r.id)}" ${plan.targets.some(t => t.manageable) ? '' : 'disabled title="교체할 기존 스킬이 없습니다"'}>승인 후 교체${autoT.length ? ` (${autoT.length}개)` : ''}</button>
    <button data-act="reject" data-id="${esc(r.id)}">거절</button>` : ''}
    <button data-act="detail" data-id="${esc(r.id)}">자세히 보기</button>
    ${busy ? '<span class="chip warn">설치 진행 중… 다시 누르지 않아도 됩니다</span>' : ''}
  </div></article>`;
}

function viewRecs() {
  const recs = S.recommendations;
  const latest = S.scan.lastScanId;
  const cur = recs.filter(r => r.scanId === latest || ['new', 'failed', 'in_progress'].includes(r.status));
  const old = recs.filter(r => !cur.includes(r));
  return `${viewUpdates()}<h2>이번 주 추천</h2><p class="lead">GitHub에서 찾은 Claude Code 스킬입니다. 승인한 것만 설치합니다. 거절한 같은 버전은 다시 추천하지 않습니다.</p>
  ${cur.length ? cur.map(recCard).join('') : `<div class="card empty">${S.scan.lastSuccess ? '새 추천이 없습니다.' : '아직 탐색 기록이 없습니다. 위의 "지금 추천 찾기"를 눌러 보세요.'}</div>`}
  ${old.length ? `<button id="toggleOld">${showOld ? '지난 추천 숨기기' : `지난 추천 ${old.length}개 보기`}</button>${showOld ? old.map(recCard).join('') : ''}` : ''}`;
}

// ── 업데이트 필요한 내 스킬 ──
const MANAGER = { predator: 'predator가 설치', 'skills-cli': 'skills 도구(npx skills)로 설치', plugin: '플러그인', synced: 'claude.ai 동기화', unknown: '출처 기록 없음' };
const UPD_CHIP = { update: ['업데이트 필요', 'warn'], latest: ['최신 버전', 'good'], missing: ['원본에서 사라짐', 'bad'], error: ['확인 실패', 'bad'], 'no-source': ['업데이트 확인 불가', ''] };
const updChip = (u) => { if (!u) return '<span class="chip">업데이트 확인 전</span>'; const [t, c] = UPD_CHIP[u.status] || [u.status, '']; return `<span class="chip ${c}">${t}${u.stale ? ' (이전 확인 결과)' : ''}</span>`; };
const fileList = (arr, n = 6) => arr.length ? esc(arr.slice(0, n).join(', ')) + (arr.length > n ? ` 외 ${arr.length - n}개` : '') : '';
function changeText(ch) {
  if (!ch) return '데이터 부족';
  const p = [];
  if (ch.changed.length) p.push(`바뀌는 파일 ${ch.changed.length}개 (${fileList(ch.changed)})`);
  if (ch.added.length) p.push(`새 파일 ${ch.added.length}개 (${fileList(ch.added)})`);
  if (ch.removed.length) p.push(`없어지는 파일 ${ch.removed.length}개 (${fileList(ch.removed)})`);
  return p.join('<br>') || '파일 내용 차이 없음 (파일 권한 등만 다름)';
}
function updCard(u) {
  const how = u.how?.type === 'command'
    ? `<div class="sec"><div class="t">업데이트 방법</div>이 스킬은 <b>skills 도구</b>로 설치되어, 같은 도구로 업데이트해야 설치 기록이 어긋나지 않습니다. predator는 외부 프로그램을 대신 실행하지 않으므로, 터미널(PowerShell)에 아래 명령을 붙여 넣어 실행하세요.
        <div class="row" style="margin-top:6px"><code class="cmd">${esc(u.how.command)}</code><button class="small" data-copy="${esc(u.how.command)}">명령 복사</button></div>
        <div class="small muted">이 명령은 npm에서 skills 도구를 내려받아 실행하며, 원본 저장소의 <b>실행 시점 최신 버전</b>을 설치합니다. 다른 AI 도구용으로 함께 설치된 사본도 같이 바뀝니다.</div></div>`
    : u.how?.type === 'predator'
      ? (u.recId ? `<div class="actions"><button class="primary" data-act="goto-rec" data-id="${esc(u.recId)}">업데이트 검토·승인</button><span class="small muted">승인하면 백업 → 검증 → 교체 → Claude 인식 확인 순서로 진행하고, 실패하면 자동 복원합니다.</span></div>`
        : u.rejected ? '<div class="box info">이 버전은 이전에 거절하셨습니다. 다음 업데이트가 나오면 다시 알려드립니다.</div>' : '<div class="box warn">업데이트 추천을 만들지 못했습니다. 다시 확인해 보세요.</div>')
      : '';
  return `<div class="card"><div class="row spread"><h3 style="margin:0">${esc(u.name)}</h3><div>${updChip(u)}<span class="chip info">${esc(MANAGER[u.manager] || u.manager)}</span></div></div>
    <dl class="kv small" style="margin-top:8px">
      <dt>원본</dt><dd>${link(u.treeUrl || u.repoUrl, u.repo + (u.path ? '/' + u.path : ''))}</dd>
      <dt>내 버전</dt><dd>폴더 해시 ${short(u.installedTreeSha)}${u.recordedAt ? ` · 설치/업데이트 ${fmt(u.recordedAt)}` : ''}</dd>
      <dt>최신 버전</dt><dd>폴더 해시 ${short(u.remoteTreeSha)} · 저장소 커밋 ${short(u.remoteCommitSha)} (${fmt(u.remoteCommitDate)})</dd>
      <dt>이 스킬의 최근 변경</dt><dd>${u.lastPathCommit ? `${fmt(u.lastPathCommit.date)} — "${esc(u.lastPathCommit.message)}" ${link(u.compareUrl, '변경 기록 보기')}` : '데이터 부족 (GitHub 요청 한도 때문에 확인하지 않음)'}</dd>
      <dt>업데이트하면</dt><dd>${changeText(u.changes)}</dd>
      ${u.localModified?.length ? `<dt>내가 고친 파일</dt><dd><span class="chip warn">설치 후 직접 바뀐 파일 ${u.localModified.length}개</span> ${fileList(u.localModified)} — 업데이트하면 덮어써질 수 있으니 필요하면 먼저 복사해 두세요.</dd>` : ''}
      <dt>확인 시각</dt><dd>${fmt(u.checkedAt)}${u.error ? ` <span class="chip bad">${esc(u.error)}</span>` : ''}</dd>
    </dl>${how}</div>`;
}
function viewUpdates() {
  const U = S.updates || {};
  const all = Object.values(U.results || {});
  const need = all.filter(u => u.status === 'update');
  const others = all.filter(u => u.status !== 'update');
  const cnt = (st) => all.filter(u => u.status === st).length;
  const failed = all.filter(u => u.status === 'error' || u.stale).length;
  const busy = U.running || S.scan.running;
  return `<div class="row spread"><h2 style="margin:0">업데이트 필요한 내 스킬 ${need.length ? `<span class="badge">${need.length}</span>` : ''}</h2>
    <button id="updBtn" ${busy ? 'disabled' : ''}>${U.running ? '확인 중… ' + esc(U.step || '') : '지금 업데이트 확인'}</button></div>
    <p class="lead">이미 설치된 스킬을 원본 GitHub 저장소의 최신 버전과 비교합니다. 폴더 해시를 비교하므로 내용이 조금만 바뀌어도 찾아냅니다. 매주 탐색할 때도 함께 확인합니다.<br>
    ${U.lastCheck ? `마지막 확인: <b>${fmt(U.lastCheck)}</b> — 업데이트 필요 ${need.length}개 · 최신 ${cnt('latest')}개${failed ? ` · <b>확인 실패 ${failed}개</b>` : ''} · 확인 불가(출처 없음·플러그인 등) ${cnt('no-source')}개` : '아직 확인하지 않았습니다. "지금 업데이트 확인"을 눌러 보세요.'}</p>
    ${U.lastError ? `<div class="box warn">일부를 확인하지 못했습니다: ${esc(U.lastError)} — GitHub 토큰을 설정하면 요청 한도가 시간당 60회에서 5,000회로 늘어납니다(설정 화면).</div>` : ''}
    ${need.length ? need.map(updCard).join('') : U.lastCheck && !failed ? '<div class="card empty" style="padding:20px">업데이트가 필요한 스킬이 없습니다.</div>' : ''}
    ${others.length ? `<button id="toggleUpdOthers">${showUpdOthers ? '나머지 스킬 숨기기' : `나머지 스킬 ${others.length}개의 확인 결과 보기`}</button>
      ${showUpdOthers ? `<div class="card"><table><tr><th>스킬</th><th>상태</th><th>설명</th></tr>${others.sort((a, b) => a.status.localeCompare(b.status)).map(u => `<tr><td>${esc(u.name)}</td><td>${updChip(u)}</td><td class="small">${u.status === 'latest' ? esc(MANAGER[u.manager]) + ' · ' + link(u.treeUrl || u.repoUrl, u.repo) + (u.localModified?.length ? ` <span class="chip warn">내가 고친 파일 ${u.localModified.length}개</span>` : '') : esc(u.reason || u.error || '')}</td></tr>`).join('')}</table></div>` : ''}` : ''}
  <hr class="sep">`;
}
document.addEventListener('click', async (e) => {
  if (e.target.id === 'toggleUpdOthers') { showUpdOthers = !showUpdOthers; render(); return; }
  if (e.target.id === 'updBtn') { e.target.disabled = true; const r = await api('POST', '/api/updates/check'); toast(r.ok ? '업데이트 확인을 시작했습니다.' : r.reason); load(); return; }
  const c = e.target.closest('[data-copy]');
  if (c) { try { await navigator.clipboard.writeText(c.dataset.copy); toast('명령을 복사했습니다. PowerShell에 붙여 넣어 실행하세요.'); } catch { toast('복사하지 못했습니다. 명령을 직접 선택해 복사하세요.'); } }
});

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (e.target.id === 'toggleOld') { showOld = !showOld; render(); return; }
  if (!b) return;
  const id = b.dataset.id, r = S.recommendations.find(x => x.id === id);
  const act = b.dataset.act;
  try {
    if (act === 'install' || act === 'replace') return approveDialog(r, act);
    if (act === 'reject') {
      modal(`<h3>거절: ${esc(r.skill.name)}</h3><p>이번 추천에서 제외합니다. 같은 버전(${short(r.skill.commitSha)})은 다시 추천하지 않으며, 중요한 업데이트가 생기면 달라진 점과 함께 다시 보여드립니다.</p>
      <input id="rejReason" placeholder="거절 이유 (선택)" style="width:100%"><div class="actions"><button class="primary" id="rejGo">거절하기</button><button id="rejNo">취소</button></div>`);
      $('#rejNo').onclick = closeModal;
      $('#rejGo').onclick = async () => { const res = await api('POST', `/api/recs/${id}/reject`, { reason: $('#rejReason').value }); closeModal(); toast(res.ok ? '거절했습니다.' : res.reason); load(); };
      return;
    }
    if (act === 'detail') { compareRec = id; tab = 'compare'; location.hash = 'compare'; render(); window.scrollTo(0, 0); return; }
    if (act === 'restore') {
      if (!confirm('이 작업을 되돌려 이전 스킬 상태로 복원할까요? 현재 설치된 새 스킬은 백업 후 제거됩니다.')) return;
      b.disabled = true; toast('복원 중…');
      const res = await api('POST', `/api/ops/${id}/restore`); toast(res.ok ? `복원 완료 (${res.verify?.status === 'verified' ? 'Claude 인식 확인됨' : '적용 미확인: ' + (res.verify?.detail || '')})` : '복원 실패: ' + res.reason, 7000); load(); return;
    }
    if (act === 'remove') return removeDialog(b.dataset.dir);
    if (act === 'view') { const res = await api('GET', `/api/skills/${encodeURIComponent(b.dataset.dir)}/content`); modal(`<h3>${esc(b.dataset.dir)}</h3><div class="small muted">${esc(res.dir)}</div><pre>${esc(res.text)}</pre>`); return; }
    if (act === 'skillmd') { modal(`<h3>${esc(r.skill.name)} — SKILL.md (커밋 ${short(r.skill.commitSha)})</h3><pre>${esc(r.skill.skillMd)}</pre><h3>설치될 파일 ${r.skill.files.length}개</h3><pre>${esc(r.skill.files.map(f => `${f.path}  (${f.size ?? '?'} bytes)`).join('\n'))}</pre>`); return; }
    if (act === 'reanalyze') { b.disabled = true; toast('Claude로 다시 비교 중… (1분 정도)'); const res = await api('POST', `/api/recs/${id}/reanalyze`); toast(res.ok ? '다시 비교했습니다.' : res.reason || res.error); load(); return; }
    if (act === 'goto-upd') { tab = 'recs'; location.hash = 'recs'; render(); window.scrollTo(0, 0); return; }
    if (act === 'goto-rec') { tab = 'recs'; location.hash = 'recs'; render(); document.getElementById('rec-' + id)?.scrollIntoView(); return; }
  } catch (err) { toast('오류: ' + err.message, 7000); }
});

function approveDialog(r, mode) {
  const plan = r.plan || { targets: [] };
  const req = r.requirements;
  const root = S.skillsRoot;
  const targets = plan.targets.filter(t => t.manageable);
  modal(`<h2>${mode === 'replace' ? '승인 후 교체' : '승인 후 설치'}: ${esc(r.skill.name)}</h2>
  <p class="lead">아래 내용을 확인하고 한 번만 승인하면, 표시된 범위 안에서 다운로드·검증·설치${mode === 'replace' ? '·기존 스킬 제거' : ''}·적용 확인을 자동으로 처리합니다.</p>
  <dl class="kv">
    <dt>설치할 정확한 버전</dt><dd>${esc(r.repo.fullName)} 커밋 <b>${esc(r.skill.commitSha)}</b> (${fmt(r.skill.commitDate)})<br><span class="small muted">승인 뒤 저장소가 바뀌어도 이 커밋의 파일만, 해시를 대조해 설치합니다.</span></dd>
    <dt>설치할 파일</dt><dd>${r.skill.files.length}개 — 이 스킬 폴더만 (${esc(r.skill.dir || '저장소 루트')}) <button class="small" data-act="skillmd" data-id="${esc(r.id)}">내용 보기</button></dd>
    <dt>설치 위치·범위</dt><dd>${esc(root)}\\${esc(r.skill.dirName)}<br><span class="small muted">${S.settings.scope === 'personal' ? '개인 범위: 이 컴퓨터의 모든 로컬 Claude Code 프로젝트에서 사용됩니다(Cowork·클라우드 세션 제외).' : '프로젝트 범위: 지정한 프로젝트에서만 사용됩니다.'}</span></dd>
    <dt>외부 명령·데이터 전송</dt><dd>설치 과정에서는 GitHub(raw.githubusercontent.com)에서 파일을 내려받고, 설치 확인을 위해 Claude Code를 잠깐 실행합니다(모델 응답 전 종료). 다운로드한 스크립트나 설치 명령은 <b>실행하지 않습니다</b>.
      ${req.scripts.length ? `<div class="box warn">이 스킬에는 스크립트 ${req.scripts.length}개(${req.scripts.slice(0, 5).map(esc).join(', ')})가 들어 있습니다. 설치만 하고 실행하지 않지만, 나중에 스킬을 쓸 때 Claude가 실행하려 할 수 있으며 그때는 Claude Code의 권한 확인을 거칩니다.</div>` : ''}
      ${req.services.length ? `<div class="box warn">사용 시 외부 서비스(${req.services.map(esc).join(', ')})로 데이터가 전송될 수 있습니다.</div>` : ''}
      ${req.notes.map(n => `<div class="small muted">· ${esc(n)}</div>`).join('')}</dd>
  </dl>
  ${mode === 'replace' ? `<h3 style="margin-top:16px">제거할 기존 스킬</h3>
    <p class="small muted">체크된 스킬만 백업 후 활성 위치에서 제거합니다. "동일 기능"만 미리 체크되어 있습니다. 백업은 Claude가 읽지 않는 별도 폴더(${esc(S.home)}\\backups)에 보관되고, 언제든 "이전 스킬로 복원"할 수 있습니다.</p>
    ${targets.map(t => `<label class="ck"><input type="checkbox" class="rmT" value="${esc(t.dirName)}" ${t.auto ? 'checked' : ''}><span>${relChip(t.relation)} <b>${esc(t.name)}</b><br><span class="small">${esc(t.reason)}</span>${t.losses ? `<br><span class="small">잃을 수 있는 기능: ${esc(t.losses)}</span>` : ''}${!t.auto ? '<br><span class="small" style="color:var(--warn)">자동 교체 대상이 아닙니다. 직접 확인한 경우에만 체크하세요.</span>' : ''}</span></label>`).join('')}` : ''}
  <div class="actions"><button class="primary" id="goApprove">${mode === 'replace' ? '승인하고 교체하기' : '승인하고 설치하기'}</button><button id="noApprove">취소</button></div>
  <div id="approveOut"></div>`);
  $('#noApprove').onclick = closeModal;
  $('#goApprove').onclick = async () => {
    const removeTargets = mode === 'replace' ? [...document.querySelectorAll('.rmT:checked')].map(x => x.value) : [];
    if (mode === 'replace' && !removeTargets.length) { toast('제거할 기존 스킬을 하나 이상 선택하세요.'); return; }
    $('#goApprove').disabled = true; $('#noApprove').disabled = true;
    $('#approveOut').innerHTML = '<div class="box info">진행 중입니다… (다운로드 → 검증 → 적용 → Claude 인식 확인)</div>';
    try {
      const res = await api('POST', `/api/recs/${r.id}/approve`, { mode, removeTargets });
      await load();
      const op = S.operations.find(o => o.id === res.opId);
      $('#approveOut').innerHTML = (res.ok
        ? `<div class="box good"><b>${res.verify.status === 'verified' ? '적용 확인 완료' : '설치 완료 (적용 미확인)'}</b> — ${esc(res.verify.detail)}</div>`
        : `<div class="box bad"><b>실패</b>: ${esc(res.reason || res.error)}${res.restored ? '<br>기존 스킬은 자동으로 원래대로 복원되었습니다.' : ''}</div>`) + (op ? stepsHtml(op) : '')
        + (res.ok ? `<div class="box info">Claude Code는 스킬 폴더 변경을 자동으로 감지합니다. 이미 열려 있는 세션에서 보이지 않으면 새 세션을 시작하거나 <b>/reload-skills</b>를 입력하세요.</div>` : '');
      $('#noApprove').disabled = false; $('#noApprove').textContent = '닫기';
    } catch (e) { $('#approveOut').innerHTML = `<div class="box bad">${esc(e.message)}</div>`; $('#noApprove').disabled = false; }
  };
}
const STEP_ICON = { done: '✔', running: '…', warn: '⚠', error: '✖' };
const stepsHtml = (op) => `<ol class="steps small">${op.steps.map(s => `<li>${STEP_ICON[s.status] || ''} ${esc(s.name)} <span class="muted">${esc(s.detail || '')}</span></li>`).join('')}</ol>`;

/* ───────── 비교 ───────── */
function viewCompare() {
  const recs = S.recommendations;
  if (!recs.length) return '<h2>스킬 비교</h2><div class="card empty">비교할 추천이 없습니다.</div>';
  const r = recs.find(x => x.id === compareRec) || recs[0];
  compareRec = r.id;
  const a = r.analysis || {};
  const comps = a.comparisons || [];
  const inst = S.installed;
  const benches = r.benchmarks || [];
  const evidence = benches.length ? ['직접 검증됨', 'good'] : a.performanceClaims?.length ? ['개발자 주장', 'warn'] : ['확인되지 않음', ''];
  const jobs = Object.values(S.bench).filter(j => j.recId === r.id && j.status !== 'done');
  return `<h2>스킬 비교</h2><p class="lead">새 스킬과 이미 설치된 스킬이 하는 일, 바꾸면 얻는 점과 잃는 점을 비교합니다.</p>
  <div class="filters"><select id="cmpSel">${recs.map(x => `<option value="${esc(x.id)}" ${x.id === r.id ? 'selected' : ''}>${esc(x.skill.name)} (${esc(x.repo.fullName)}) — ${esc(STATUS[x.status]?.[0] || '')}</option>`).join('')}</select>
  <button data-act="skillmd" data-id="${esc(r.id)}">SKILL.md 원문·파일 목록</button><button data-act="reanalyze" data-id="${esc(r.id)}">현재 설치 스킬 기준으로 다시 비교</button></div>
  <div class="card"><h3>새 스킬 B: ${esc(r.skill.name)}</h3><p class="one">${esc(a.oneLine)}</p>
    <dl class="kv"><dt>하는 일</dt><dd>${esc(a.howItWorks)}</dd><dt>유용한 상황</dt><dd>${esc(a.whenUseful)}</dd><dt>원문 설명</dt><dd class="small">${esc(r.skill.description)}</dd>
    <dt>문서 품질</dt><dd>${esc(a.docQuality)}</dd><dt>분석 출처</dt><dd>${r.analysisSource === 'claude' ? `Claude(${esc(S.settings.claudeModel)})가 SKILL.md를 읽고 작성한 설명 — 사실 확인은 원문으로` : '자동 분석 없음(원문 표시)'}</dd></dl></div>
  ${comps.length ? comps.map(c => {
    const s = inst.find(i => i.name === c.installed);
    return `<div class="card"><div class="row spread"><h3>기존 스킬 A: ${esc(c.installed)}</h3>${relChip(c.relation)}</div>
      <div class="grid2"><div><div class="t small muted"><b>기존 A가 하는 일</b></div>${esc(s?.explanation?.oneLine || s?.description || '알 수 없음')}</div>
      <div><div class="t small muted"><b>새 B가 하는 일</b></div>${esc(a.oneLine)}</div></div>
      <dl class="kv sec"><dt>판단 근거</dt><dd>${esc(c.reason)} <span class="chip">${{ high: '확신 높음', medium: '확신 보통', low: '확신 낮음' }[c.confidence]}</span></dd>
      <dt>개선되는 점</dt><dd>${esc(c.gains)}</dd><dt>잃을 수 있는 기능</dt><dd>${esc(c.losses)}</dd>
      <dt>교체 권장</dt><dd>${c.relation === 'same' && c.confidence !== 'low' ? '권장 — 같은 일을 하며 잃는 기능이 거의 없습니다.' : c.relation === 'replace_loses' ? '조건부 — 위의 잃는 기능이 필요 없을 때만.' : c.relation === 'overlap' ? '권장하지 않음 — 함께 쓰는 것이 낫습니다.' : '판단 보류 — 직접 확인이 필요합니다.'}</dd></dl></div>`;
  }).join('') : '<div class="card muted">비슷한 설치 스킬이 없어 비교 대상이 없습니다. 새로운 기능을 추가하는 스킬입니다.</div>'}
  <div class="card"><div class="row spread"><h3>성능 근거</h3><span class="chip ${evidence[1]}">${evidence[0]}</span></div>
    ${a.performanceClaims?.length ? `<div class="t small muted"><b>개발자 주장</b> (직접 검증 전)</div><ul>${a.performanceClaims.map(p => `<li>${esc(p.claim)} <span class="small muted">— 원문: “${esc(p.quote)}”</span></li>`).join('')}</ul>` : '<p class="muted">문서에 성능 주장이 없습니다. 설명이 짧다는 이유만으로 효율이 좋다고 판단하지 않습니다.</p>'}
    ${benches.map(benchHtml).join('')}
    ${jobs.map(j => j.status === 'running' ? '<div class="box info">직접 비교 실행 중… (반복 횟수에 따라 수 분 걸립니다)</div>' : `<div class="box bad">직접 비교 실패: ${esc(j.error)}</div>`).join('')}
    <h3 class="sec">직접 비교 실행</h3>
    <p class="small muted">같은 입력 문서·모델(${esc(S.settings.claudeModel)})·작업으로 A와 B를 번갈아 실행해 토큰(입력·출력·캐시 구분)과 처리 시간(초)을 측정합니다. 입력 문서는 복사본만 사용하고 원본은 수정하지 않습니다. Claude 사용량이 소모됩니다. 새 스킬 B는 검토한 커밋으로 임시 폴더에만 내려받습니다(설치 아님).</p>
    <div class="form-row"><label>기존 스킬 A</label><select id="bBase">${inst.filter(i => i.kind !== 'synced').map(i => `<option value="${esc(i.dirName)}" ${comps[0]?.installed === i.name ? 'selected' : ''}>${esc(i.name)}</option>`).join('')}</select></div>
    <div class="form-row"><label>작업 지시</label><input id="bTask" style="flex:1" placeholder="예: 입력 PDF의 3쪽 표를 마크다운으로 추출해줘"></div>
    <div class="form-row"><label>입력 파일 경로(선택)</label><input id="bFile" style="flex:1" placeholder="예: D:\\논문\\sample.pdf"></div>
    <div class="form-row"><label>반복 횟수</label><input id="bReps" type="number" min="1" max="10" value="3" style="width:80px"></div>
    <div class="form-row"><label></label><label><input type="checkbox" id="bScripts"> 스킬 스크립트 실행 허용 (기본: 읽기 도구만 허용 — 다운로드한 스크립트 검토 후에만 켜세요)</label></div>
    <button id="bGo" ${jobs.some(j => j.status === 'running') ? 'disabled' : ''}>직접 비교 시작</button></div>`;
}
function benchHtml(b) {
  const row = (k, l, unit = '') => `<tr><td>${l}</td><td>${b.A[k] == null ? '–' : b.A[k].toFixed(1)}${unit}</td><td>${b.B[k] == null ? '–' : b.B[k].toFixed(1)}${unit}</td></tr>`;
  const rate = (x, l) => `<li>${l}: ${x.value == null ? `<span class="chip warn">계산 안 함</span> ${esc(x.note)}` : `<b>${x.value}%</b> <span class="small muted">= ${esc(x.note)}</span>`}</li>`;
  return `<div class="box info"><b>직접 검증 결과</b> (${fmt(b.at)}) · 기존 A: ${esc(b.baseline)} · 반복 ${b.reps}회 · 모델 ${esc(b.model)} · 작업: ${esc(b.task)}
  <table class="sec"><tr><th>평균값 (1회당)</th><th>기존 A</th><th>새 B</th></tr>${row('input', '입력 토큰')}${row('output', '출력 토큰')}${row('cacheWrite', '캐시 생성 토큰')}${row('cacheRead', '캐시 읽기 토큰')}${row('total', '토큰 합계')}${row('timeSec', '처리 시간', '초')}
  <tr><td>성공 횟수</td><td>${b.A.okRuns}/${b.reps}</td><td>${b.B.okRuns}/${b.reps}</td></tr></table>
  <ul>${rate(b.rates.tokens, '토큰 절감률')}${rate(b.rates.time, '처리 시간 단축률')}</ul>
  ${b.reps < 3 ? '<div class="box warn">반복이 3회 미만입니다. 먼저 실행한 쪽이 만든 캐시를 다음 실행이 읽는 등 순서 효과가 커서 참고용으로만 보세요.</div>' : ''}<div class="small">조건 동일 여부: ${b.sameConditions ? '동일(같은 모델·입력·작업, 모든 실행 성공)' : '<b>다름</b> — 개선율을 계산하지 않았습니다'} · 결과 품질은 자동 판단하지 않습니다. 결과물 저장 위치: ${esc(b.dir)}</div></div>`;
}
document.addEventListener('change', (e) => { if (e.target.id === 'cmpSel') { compareRec = e.target.value; render(); } });
document.addEventListener('click', async (e) => {
  if (e.target.id !== 'bGo') return;
  const task = $('#bTask').value.trim(); if (!task) return toast('작업 지시를 입력하세요.');
  if (!confirm('직접 비교를 실행합니다. 기존·새 스킬로 Claude를 반복 실행하므로 사용량이 소모됩니다. 진행할까요?')) return;
  const res = await api('POST', `/api/recs/${compareRec}/bench`, { baseline: $('#bBase').value, task, inputFile: $('#bFile').value.trim(), reps: +$('#bReps').value, allowScripts: $('#bScripts').checked });
  toast(res.ok ? '직접 비교를 시작했습니다.' : res.error); load();
});

/* ───────── 내 스킬 ───────── */
const ORIGIN_CHIP = { predator: 'good', '외부 설치': 'info', '외부 설치(링크)': 'info', '플러그인': '', 'claude.ai 동기화': '' };
const VERIFY = { verified: ['적용 확인됨', 'good'], unverified: ['적용 미확인', 'warn'], not_seen: ['새 세션에서 안 보임', 'bad'], mismatch: ['확인 필요', 'warn'] };
function viewMine() {
  const list = S.installed;
  const cats = [...new Set(list.map(s => s.explanation?.category).filter(Boolean))];
  const q = filt.q.toLowerCase();
  const shown = list.filter(s => (!q || `${s.name} ${s.description} ${s.explanation?.oneLine || ''}`.toLowerCase().includes(q)) && (!filt.cat || s.explanation?.category === filt.cat) && (!filt.origin || s.origin === filt.origin) && (!filt.upd || (s.updateInfo?.status || 'none') === filt.upd));
  const restorable = Object.fromEntries(S.operations.filter(o => o.restorable).map(o => [o.approval?.dirName, o]));
  return `<h2>내 스킬</h2><p class="lead">이 컴퓨터의 Claude Code가 읽는 위치에서 찾은 스킬입니다 (${list.length}개). 플러그인·claude.ai 동기화 스킬은 표시만 하고 predator가 바꾸지 않습니다.</p>
  <div class="filters"><input id="fq" placeholder="이름·기능으로 검색" value="${esc(filt.q)}">
  <select id="fcat"><option value="">모든 기능 분류</option>${cats.map(c => `<option ${filt.cat === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
  <select id="forg"><option value="">모든 출처</option>${Object.keys(ORIGIN_CHIP).map(o => `<option ${filt.origin === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>
  <select id="fupd"><option value="">업데이트 상태 전체</option>${[['update', '업데이트 필요'], ['latest', '최신 버전'], ['no-source', '확인 불가']].map(([v, t]) => `<option value="${v}" ${filt.upd === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
  <button id="verifyBtn">Claude 인식 상태 다시 확인</button></div>
  ${S.lastProbe ? `<p class="small muted">마지막 인식 확인: ${fmt(S.lastProbe.at)} ${S.lastProbe.ok ? `(Claude Code ${esc(S.lastProbe.version)}, 인식된 스킬 ${S.lastProbe.skills.length}개)` : '실패: ' + esc(S.lastProbe.reason)}</p>` : ''}
  ${shown.map(s => {
    const v = VERIFY[s.verify?.status];
    const op = restorable[s.dirName];
    return `<div class="card"><div class="row spread"><h3 style="margin:0">${esc(s.name)}</h3><div><span class="chip ${ORIGIN_CHIP[s.origin] || ''}">${s.origin === 'predator' ? 'predator가 설치' : esc(s.origin)}</span>${v ? `<span class="chip ${v[1]}">${v[0]}</span>` : '<span class="chip">적용 확인 안 함</span>'}${updChip(s.updateInfo)}</div></div>
    <p class="one" style="font-size:15px">${esc(s.explanation?.oneLine || '(한국어 설명 아직 없음) ' + s.description)}</p>
    <dl class="kv small">
      <dt>사용 예시</dt><dd>${s.explanation?.example ? `<span class="chip info">${esc(s.explanation.example)}</span>` : `<span class="chip info">/${esc(s.name)}</span>`}</dd>
      <dt>출처</dt><dd>${s.sourceUrl ? link(s.sourceUrl, s.sourceRepo) : '알 수 없음'}</dd>
      <dt>버전/커밋</dt><dd>${s.version ? esc(String(s.version).slice(0, 12)) : '알 수 없음'}</dd>
      <dt>설치 위치·범위</dt><dd>${esc(s.dir)}<br>${esc(s.scope)}${s.linkTarget ? ` · 링크 대상: ${esc(s.linkTarget)}` : ''}</dd>
      <dt>설치일</dt><dd>${fmt(s.installedAt)}</dd><dt>최근 확인일</dt><dd>${fmt(s.lastVerifiedAt || s.verify?.at)}</dd>
      <dt>유사 기능·충돌</dt><dd>${s.nameConflict ? '<span class="chip bad">같은 이름이 다른 위치에도 있음 (우선순위: 개인 > 프로젝트)</span>' : ''}${s.similar.length ? '설명이 비슷한 스킬(키워드 기준): ' + s.similar.map(esc).join(', ') : '없음'}</dd>
      ${s.userModified?.length ? `<dt>사용자 수정</dt><dd><span class="chip warn">설치 후 수정된 파일 ${s.userModified.length}개</span> — 교체·제거 시 백업에 보존</dd>` : ''}
    </dl>
    <div class="actions"><button data-act="view" data-dir="${esc(s.dirName)}">상세(SKILL.md)</button>
      ${s.update ? `<button class="primary" data-act="goto-rec" data-id="${esc(s.update.recId)}">업데이트 검토</button>` : s.updateInfo?.status === 'update' ? `<button class="primary" data-act="goto-upd">업데이트 방법 보기</button>` : ''}
      ${s.manageable ? `<button class="danger" data-act="remove" data-dir="${esc(s.dirName)}">제거</button>` : ''}
      ${op ? `<button data-act="restore" data-id="${esc(op.id)}">이전 스킬로 복원</button>` : ''}</div></div>`;
  }).join('') || '<div class="card empty">조건에 맞는 스킬이 없습니다.</div>'}`;
}
document.addEventListener('input', (e) => { if (e.target.id === 'fq') { filt.q = e.target.value; render(); } });
document.addEventListener('change', (e) => { if (e.target.id === 'fcat') { filt.cat = e.target.value; render(); } if (e.target.id === 'forg') { filt.origin = e.target.value; render(); } if (e.target.id === 'fupd') { filt.upd = e.target.value; render(); } });
document.addEventListener('click', async (e) => { if (e.target.id === 'verifyBtn') { e.target.disabled = true; toast('새 Claude 세션으로 인식 상태를 확인 중…'); const r = await api('POST', '/api/verify'); toast(r.ok ? `인식된 스킬 ${r.skills.length}개` : '확인 실패: ' + r.reason); load(); } });

function removeDialog(dir) {
  const s = S.installed.find(x => x.dirName === dir);
  const external = s.origin !== 'predator';
  modal(`<h3>제거: ${esc(s.name)}</h3><p>스킬 폴더를 백업(${esc(S.home)}\\backups)으로 옮긴 뒤 활성 위치에서 제거합니다. 이력 화면에서 복원할 수 있습니다.</p>
  ${external ? `<label class="ck"><input type="checkbox" id="extOk"><span>이 스킬은 predator가 설치하지 않은 <b>외부 설치 스킬</b>입니다. 제거를 직접 승인합니다.</span></label>` : ''}
  <div class="actions"><button class="danger" id="rmGo">제거하기</button><button id="rmNo">취소</button></div>`);
  $('#rmNo').onclick = closeModal;
  $('#rmGo').onclick = async () => {
    if (external && !$('#extOk').checked) return toast('외부 설치 스킬은 승인 체크가 필요합니다.');
    const r = await api('POST', `/api/skills/${encodeURIComponent(dir)}/remove`, { approvedExternal: external });
    closeModal(); toast(r.ok ? '제거했습니다. 이력에서 복원할 수 있습니다.' : r.reason); load();
  };
}

/* ───────── 이력 ───────── */
const HTYPE = { approve: ['승인', 'info'], install: ['설치', 'good'], replace: ['교체', 'good'], update: ['업데이트', 'good'], reject: ['거절', ''], failed: ['실패', 'bad'], restore: ['복원', 'warn'], remove: ['제거', 'warn'], scan: ['탐색', ''], 'scan-failed': ['탐색 실패', 'bad'], settings: ['설정', ''], bench: ['직접 비교', 'info'] };
function viewHistory() {
  const ops = Object.fromEntries(S.operations.map(o => [o.id, o]));
  return `<h2>설치·교체 이력</h2><p class="lead">승인·거절·설치·실패·복원 기록입니다. 성공한 설치·교체·제거는 "이전 스킬로 복원"으로 되돌릴 수 있습니다.</p>
  <div class="card"><table><tr><th style="width:150px">시각</th><th style="width:90px">종류</th><th>내용</th></tr>
  ${S.history.map(h => { const [t, c] = HTYPE[h.type] || [h.type, '']; const op = h.opId && ops[h.opId];
    return `<tr><td class="small">${fmt(h.at)}</td><td><span class="chip ${c}">${t}</span></td><td><b>${esc(h.title)}</b><div class="small muted">${esc(h.detail || '')}</div>
    ${op && op.steps?.length && h.type !== 'approve' ? `<details><summary class="small">단계 보기</summary>${stepsHtml(op)}${op.approval ? `<div class="small muted">승인 기록: 커밋 ${short(op.approval.commitSha)} · 범위 ${esc(op.approval.scope || '')} · 위치 ${esc(op.approval.root)} · 제거 대상 ${esc((op.approval.removeTargets || []).join(', ') || '없음')}</div>` : ''}</details>` : ''}
    ${op && op.restorable && h.type !== 'approve' ? `<button class="small" data-act="restore" data-id="${esc(op.id)}">이전 스킬로 복원</button>` : ''}${op?.restoredAt ? `<span class="chip">복원됨 ${fmt(op.restoredAt)}</span>` : ''}</td></tr>`; }).join('') || '<tr><td colspan="3" class="empty">기록이 없습니다.</td></tr>'}</table></div>
  <div class="card"><h3>탐색 실행 기록</h3><table><tr><th>시작</th><th>방식</th><th>결과</th></tr>${S.scan.runs.map(r => `<tr><td class="small">${fmt(r.startedAt)}</td><td>${esc({ manual: '수동', scheduled: '예약', missed: '누락분 실행' }[r.trigger] || r.trigger)}${r.slot ? `<div class="small muted">예정 ${fmt(r.slot)}</div>` : ''}</td><td>${r.ok ? `<span class="chip good">성공</span> 새 추천 ${r.created}개` : `<span class="chip bad">실패</span> ${esc(r.error || '')}`}${r.notes?.length ? `<div class="small muted">${r.notes.map(esc).join('<br>')}</div>` : ''}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">없음</td></tr>'}</table></div>`;
}

/* ───────── 설정 ───────── */
const TZS = ['Asia/Seoul', 'Asia/Tokyo', 'UTC', 'America/Los_Angeles', 'America/New_York', 'Europe/London', 'Europe/Berlin'];
function viewSettings() {
  const st = S.settings, sc = st.schedule, env = S.env, task = S.schedule.task, gh = S.github;
  return `<h2>설정</h2>
  <div class="card"><h3>Claude 환경</h3><dl class="kv">
    <dt>확인된 환경</dt><dd><b>Claude Code</b> ${esc(env.claudeVersion || '(실행 파일을 찾지 못함)')} — CLI와 Claude 데스크톱 앱의 Code 탭이 같은 스킬 폴더를 씁니다.</dd>
    <dt>공식 지원 방식</dt><dd class="small">스킬은 <code>&lt;스킬폴더&gt;/SKILL.md</code> 형식의 파일입니다. 개인 범위는 <code>~/.claude/skills</code>, 프로젝트 범위는 <code>&lt;프로젝트&gt;/.claude/skills</code>입니다. Claude Code는 이 폴더의 변경을 감지해 재시작 없이 반영하지만, 세션 시작 뒤에 새로 만든 최상위 skills 폴더는 <code>/reload-skills</code>가 필요합니다. (출처: code.claude.com/docs/en/skills, 2026-11-16 확인)</dd>
    <dt>지원하지 않는 것</dt><dd class="small">claude.ai 웹·데스크톱 채팅(Chat) 화면의 스킬, Cowork·클라우드 세션에는 이 앱이 설치하지 않습니다(개인 스킬 폴더가 그곳에서는 로드되지 않음). 플러그인 스킬과 claude.ai 동기화 스킬은 읽기만 합니다.</dd>
  </dl></div>
  <div class="card"><h3>설치 범위</h3>
    <div class="form-row"><label>범위</label><select id="sScope"><option value="personal" ${st.scope === 'personal' ? 'selected' : ''}>개인 — 이 컴퓨터의 모든 로컬 프로젝트</option><option value="project" ${st.scope === 'project' ? 'selected' : ''}>특정 프로젝트만</option></select></div>
    <div class="form-row"><label>프로젝트 폴더</label><input id="sProj" style="flex:1" value="${esc(st.projectPath)}" placeholder="프로젝트 범위일 때만: 예) D:\\AI"></div>
    <div class="small muted">현재 설치 위치: ${esc(S.skillsRoot)}</div></div>
  <div class="card"><h3>탐색 일정</h3>
    <div class="form-row"><label>자동 탐색</label><label><input type="checkbox" id="sEn" ${sc.enabled ? 'checked' : ''}> 켜기</label></div>
    <div class="form-row"><label>요일·시간</label><select id="sWd">${WD.map((w, i) => `<option value="${i}" ${sc.weekday === i ? 'selected' : ''}>${w}요일</option>`).join('')}</select>
      <input id="sH" type="number" min="0" max="23" value="${sc.hour}" style="width:70px">시 <input id="sM" type="number" min="0" max="59" value="${sc.minute}" style="width:70px">분</div>
    <div class="form-row"><label>시간대</label><select id="sTz">${[...new Set([sc.timeZone, ...TZS])].map(z => `<option ${z === sc.timeZone ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select> <span class="small muted">기본: 한국 시간 매주 월요일 오전 9시</span></div>
    <div class="small">현재 일정: <b>${esc(S.schedule.text)}</b> · 다음 실행 예정 ${fmt(S.schedule.next)}</div>
    <div class="box ${task.registered && task.pointsToThisApp ? 'good' : 'warn'}">${task.registered ? (task.pointsToThisApp ? 'Windows 작업 스케줄러에 등록됨 — 앱 창을 닫아도 정해진 시간에 탐색합니다. 컴퓨터가 꺼져 있었다면 다음에 켜졌을 때 놓친 탐색을 실행합니다.' : '작업 스케줄러에 등록되어 있지만 다른 위치의 predator를 가리킵니다. 다시 등록하세요.') : '아직 작업 스케줄러에 등록되지 않았습니다. 지금은 앱이 켜져 있을 때만 예약 탐색이 실행됩니다.'}
      ${task.registered ? `<div class="small">작업 상태: ${esc(task.state)} · 마지막 실행 ${fmt(task.lastRun)} (결과 코드 ${esc(task.lastResult)}) · 1시간마다 일정 확인</div>` : ''}</div>
    <div class="row"><button id="regTask">${task.registered ? '작업 스케줄러 다시 등록' : '작업 스케줄러에 등록'}</button>${task.registered ? '<button id="unregTask">등록 해제</button>' : ''}</div></div>
  <div class="card"><h3>알림</h3><div class="form-row"><label>Windows 알림</label><label><input type="checkbox" id="sNo" ${st.notify.windows ? 'checked' : ''}> 새 추천이 있으면 Windows 알림 표시</label> <button class="small" id="testNotify">알림 테스트</button></div>
    <div class="small muted">앱 안에서는 "이번 주 추천" 탭에 새 추천 개수가 표시됩니다.</div></div>
  <div class="card"><h3>GitHub 연결</h3>
    <div class="form-row"><label>토큰 상태</label>${env.hasToken ? '<span class="chip good">저장됨 (Windows 계정 암호화)</span>' : '<span class="chip warn">없음 — 시간당 60회로 제한됩니다</span>'}</div>
    <div class="form-row"><label>토큰 입력</label><input id="sTok" type="password" autocomplete="off" style="flex:1" placeholder="공개 저장소 읽기 권한만 있는 토큰 (선택)"><button id="saveTok">저장</button>${env.hasToken ? '<button id="delTok" class="danger">삭제</button>' : ''}</div>
    <div class="small muted">토큰은 화면·로그에 표시하지 않고 Windows DPAPI로 암호화해 ${esc(S.home)}에 저장합니다. 권한이 없는(public 읽기 전용) fine-grained 토큰을 권장합니다.</div>
    <dl class="kv small sec"><dt>마지막 GitHub 성공</dt><dd>${fmt(gh.lastSuccess)}</dd><dt>최근 오류</dt><dd>${gh.lastError ? esc(gh.lastError.message) + ' (' + fmt(gh.lastError.at) + ')' : '없음'}</dd>
    <dt>요청 한도</dt><dd>${gh.rateLimit ? `${gh.rateLimit.remaining}/${gh.rateLimit.limit} 남음 (${esc(gh.rateLimit.resource)}), 초기화 ${fmt(gh.rateLimit.resetAt)}` : '데이터 없음'}</dd></dl></div>
  <div class="card"><h3>분석 방식</h3>
    <div class="form-row"><label>한국어 설명·비교</label><label><input type="checkbox" id="sUc" ${st.useClaude ? 'checked' : ''}> Claude Code(claude -p, 도구 사용 꺼짐)로 생성 — Claude 사용량 소모</label></div>
    <div class="form-row"><label>모델</label><input id="sMd" value="${esc(st.claudeModel)}" style="width:140px"> <span class="small muted">예: sonnet, opus, haiku</span></div>
    <div class="form-row"><label>검사 범위</label>저장소 <input id="sMr" type="number" min="1" max="40" value="${st.maxRepos}" style="width:70px">개, 분석할 추천 <input id="sMa" type="number" min="1" max="20" value="${st.maxAnalyze}" style="width:70px">개</div>
    <div class="small muted">데이터 위치: ${esc(S.home)}</div></div>
  <button class="primary" id="saveSet">설정 저장</button>`;
}
document.addEventListener('click', async (e) => {
  const id = e.target.id;
  try {
    if (id === 'saveSet') {
      await api('POST', '/api/settings', { scope: $('#sScope').value, projectPath: $('#sProj').value.trim(), schedule: { enabled: $('#sEn').checked, weekday: +$('#sWd').value, hour: +$('#sH').value, minute: +$('#sM').value, timeZone: $('#sTz').value }, notify: { windows: $('#sNo').checked }, useClaude: $('#sUc').checked, claudeModel: $('#sMd').value.trim(), maxRepos: +$('#sMr').value, maxAnalyze: +$('#sMa').value });
      toast('설정을 저장했습니다.'); load();
    }
    if (id === 'saveTok') { const t = $('#sTok').value.trim(); if (!t) return toast('토큰을 입력하세요.'); await api('POST', '/api/token', { token: t }); $('#sTok').value = ''; toast('토큰을 암호화해 저장했습니다.'); load(); }
    if (id === 'delTok') { await api('POST', '/api/token', { token: '' }); toast('토큰을 삭제했습니다.'); load(); }
    if (id === 'regTask') { const r = await api('POST', '/api/schedule/register'); toast(r.ok ? '작업 스케줄러에 등록했습니다.' : r.error); load(); }
    if (id === 'unregTask') { await api('POST', '/api/schedule/unregister'); toast('등록을 해제했습니다.'); load(); }
    if (id === 'testNotify') { const r = await api('POST', '/api/notify/test'); toast(r.ok ? '알림을 보냈습니다. 화면 오른쪽 아래를 확인하세요.' : '알림 실패: ' + r.reason); }
  } catch (err) { toast('오류: ' + err.message, 7000); }
});

load();
