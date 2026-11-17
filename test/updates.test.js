// 업데이트 확인 테스트: GitHub 응답을 가짜로 바꿔, 실제 네트워크·실제 스킬 폴더를 건드리지 않음
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'predator-upd-'));
process.env.PREDATOR_HOME = path.join(tmp, 'home');
process.env.PREDATOR_SKILLS_DIR = path.join(tmp, 'skills');
process.env.PREDATOR_SKILL_LOCK = path.join(tmp, 'skill-lock.json');
delete process.env.PREDATOR_GITHUB_TOKEN;

const { gitTreeSha, blobShas } = await import('../lib/skills.js');
const { checkUpdates } = await import('../lib/updates.js');
const { readState } = await import('../lib/store.js');

const blob = (s) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(s)}\0`).update(s).digest('hex');
const mk = (name, files) => { const d = path.join(tmp, 'skills', name); fs.mkdirSync(d, { recursive: true }); for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c); return d; };

test('git 트리 해시: git write-tree와 같은 값', () => {
  const d = path.join(tmp, 'th'); fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, 'a.txt'), 'hello\n'); fs.writeFileSync(path.join(d, 'sub', 'b.md'), 'x');
  assert.equal(gitTreeSha(d), '066a31deea4795fd91c111e981af8b46b8913b55'); // git으로 직접 계산한 값
});

test('업데이트 확인: skills 도구 잠금 파일 기준으로 최신/업데이트/내 수정/확인 불가 구분', async () => {
  const md = (n) => `---\nname: ${n}\ndescription: test skill ${n}\n---\n# ${n}\n`;
  const alpha = mk('alpha', { 'SKILL.md': md('alpha') });           // 원본이 바뀜 → 업데이트 필요
  const beta = mk('beta', { 'SKILL.md': md('beta') });              // 원본과 같음 → 최신
  const gamma = mk('gamma', { 'SKILL.md': md('gamma') });           // 원본은 그대로, 내가 수정함
  mk('delta', { 'SKILL.md': md('delta') });                         // 잠금 파일에 없음 → 확인 불가
  const eps = mk('eps', { 'SKILL.md': md('eps') });                 // 줄바꿈만 CRLF로 바뀐 사본 → 수정 아님
  const lock = { version: 3, skills: {} };
  const recorded = {};
  for (const [n, d] of [['alpha', alpha], ['beta', beta], ['gamma', gamma], ['eps', eps]]) {
    recorded[n] = gitTreeSha(d);
    lock.skills[n] = { source: 'o/r', sourceType: 'github', skillPath: `skills/${n}/SKILL.md`, skillFolderHash: recorded[n], installedAt: '2026-10-20T00:00:00Z' };
  }
  fs.writeFileSync(process.env.PREDATOR_SKILL_LOCK, JSON.stringify(lock));
  fs.writeFileSync(path.join(gamma, 'notes.md'), '내 메모'); // 설치 후 사용자가 추가한 파일
  fs.writeFileSync(path.join(eps, 'SKILL.md'), md('eps').replace(/\n/g, '\r\n'));

  const newAlpha = md('alpha') + '\n## Examples\n새 내용\n';
  const tree = [
    { path: 'skills', type: 'tree', sha: 't0' },
    { path: 'skills/alpha', type: 'tree', sha: 'NEWALPHA' },
    { path: 'skills/alpha/SKILL.md', type: 'blob', sha: blob(newAlpha), mode: '100644', size: newAlpha.length },
    { path: 'skills/alpha/scripts/run.sh', type: 'blob', sha: blob('echo'), mode: '100755', size: 4 },
    { path: 'skills/beta', type: 'tree', sha: recorded.beta },
    { path: 'skills/beta/SKILL.md', type: 'blob', sha: blob(md('beta')), mode: '100644', size: 10 },
    { path: 'skills/gamma', type: 'tree', sha: recorded.gamma },
    { path: 'skills/eps', type: 'tree', sha: recorded.eps },
    { path: 'skills/eps/SKILL.md', type: 'blob', sha: blob(md('eps')), mode: '100644', size: 10 },
    { path: 'skills/gamma/SKILL.md', type: 'blob', sha: blob(md('gamma')), mode: '100644', size: 10 },
  ];
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const u = new URL(url);
    const body = u.pathname === '/repos/o/r/commits/HEAD' ? { sha: 'c2', commit: { committer: { date: '2026-11-15T00:00:00Z' }, tree: { sha: 'root' } } }
      : u.pathname === '/repos/o/r/git/trees/c2' ? { sha: 'root', tree, truncated: false }
      : u.pathname === '/repos/o/r/commits' ? [{ sha: 'c2', html_url: 'https://github.com/o/r/commit/c2', commit: { message: 'alpha: add examples', committer: { date: '2026-11-15T00:00:00Z' } } }]
      : null;
    return new Response(JSON.stringify(body ?? { message: 'not found' }), { status: body ? 200 : 404, headers: { 'x-ratelimit-remaining': '50', 'x-ratelimit-limit': '60', 'x-ratelimit-resource': 'core', 'x-ratelimit-reset': '9999999999' } });
  };

  const r = await checkUpdates();
  assert.equal(r.ok, true);
  const R = r.results;
  assert.equal(R.alpha.status, 'update');
  assert.equal(R.alpha.how.command, 'npx skills update -g alpha');
  assert.deepEqual(R.alpha.changes, { added: ['scripts/run.sh'], removed: [], changed: ['SKILL.md'] });
  assert.equal(R.alpha.lastPathCommit.message, 'alpha: add examples');
  assert.equal(R.alpha.localModified, undefined);
  assert.equal(R.beta.status, 'latest');
  assert.equal(R.beta.localModified, undefined);
  assert.equal(R.gamma.status, 'latest');
  assert.deepEqual(R.gamma.localModified, ['notes.md']);
  assert.equal(R.delta.status, 'no-source');
  assert.equal(R.eps.status, 'latest');
  assert.deepEqual(R.eps.localModified, []); // 줄바꿈 차이는 수정으로 보지 않음
  // 저장소 하나에 GitHub 요청: HEAD 커밋 1 + 트리 1 + 업데이트된 스킬의 최근 변경 1
  assert.equal(calls.length, 3);
  const st = readState();
  assert.equal(st.updates.counts.update, 1);
  assert.equal(Object.keys(st.recommendations).length, 0); // skills 도구 스킬은 predator가 직접 설치하지 않음
  // 실제 스킬 폴더는 읽기만 함
  assert.deepEqual(Object.keys(blobShas(alpha)), ['SKILL.md']);
});

test('업데이트 확인: GitHub 한도 초과 시 이전 결과를 유지하고 오류 표시', async () => {
  globalThis.fetch = async () => new Response('{"message":"rate limited"}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600), 'x-ratelimit-resource': 'core' } });
  const r = await checkUpdates();
  assert.equal(r.ok, false);
  assert.match(r.error, /한도/);
  assert.equal(r.results.alpha.status, 'update'); // 이전 결과 유지
  assert.equal(r.results.alpha.stale, true);
});
