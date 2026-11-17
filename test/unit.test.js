// 단위 테스트: 격리된 PREDATOR_HOME 사용
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'predator-unit-'));
process.env.PREDATOR_HOME = path.join(tmp, 'home');
process.env.PREDATOR_SKILLS_DIR = path.join(tmp, 'skills');

const { lastSlot, nextSlot, dueCheck } = await import('../lib/schedule.js');
const { parseFrontmatter, validateSkill, analyzeRequirements, similarity } = await import('../lib/skills.js');
const { improvement, renameSkill } = await import('../lib/bench.js');
const { totalScore, evaluateRepo } = await import('../lib/scan.js');
const { gitBlobSha } = await import('../lib/github.js');
const { updateState, readState, acquireLock } = await import('../lib/store.js');

const KST = { enabled: true, weekday: 1, hour: 9, minute: 0, timeZone: 'Asia/Seoul' };

test('예약: 한국 시간 월요일 09:00 = UTC 월요일 00:00', () => {
  const now = new Date('2026-11-18T03:00:00Z'); // 수요일
  assert.equal(lastSlot(KST, now).toISOString(), '2026-11-16T00:00:00.000Z');
  assert.equal(nextSlot(KST, now).toISOString(), '2026-11-23T00:00:00.000Z');
  assert.equal(lastSlot(KST, new Date('2026-11-16T00:00:00Z')).toISOString(), '2026-11-16T00:00:00.000Z');
  assert.equal(lastSlot(KST, new Date('2026-11-15T23:59:00Z')).toISOString(), '2026-11-09T00:00:00.000Z');
});

test('예약: 서머타임 있는 시간대도 벽시계 기준', () => {
  const s = { ...KST, timeZone: 'America/New_York', weekday: 0, hour: 9 };
  assert.equal(lastSlot(s, new Date('2026-07-06T00:00:00Z')).toISOString(), '2026-07-05T13:00:00.000Z'); // EDT
  assert.equal(lastSlot(s, new Date('2026-12-07T00:00:00Z')).toISOString(), '2026-12-06T14:00:00.000Z'); // EST
});

test('예약: 누락 감지 (컴퓨터가 꺼져 있던 경우)', () => {
  const settings = { schedule: KST };
  const scan = { lastSlotHandled: '2026-11-09T00:00:00.000Z', firstSeenAt: '2026-11-01T00:00:00Z' };
  const onTime = dueCheck(settings, scan, new Date('2026-11-16T00:10:00Z'));
  assert.equal(onTime.due, true); assert.equal(onTime.missed, false);
  const late = dueCheck(settings, scan, new Date('2026-11-17T05:00:00Z'));
  assert.equal(late.due, true); assert.equal(late.missed, true);
  assert.equal(dueCheck(settings, { ...scan, lastSlotHandled: '2026-11-16T00:00:00.000Z' }, new Date('2026-11-17T05:00:00Z')).due, false);
  assert.equal(dueCheck({ schedule: { ...KST, enabled: false } }, scan, new Date('2026-11-17T05:00:00Z')).due, false);
});

test('frontmatter 해석과 검증', () => {
  const md = '---\nname: pdf-reader\ndescription: >-\n  Read PDFs\n  fast\nallowed-tools: Read Grep\n---\n# Body\nUse python scripts/x.py';
  const fm = parseFrontmatter(md);
  assert.equal(fm.data.name, 'pdf-reader');
  assert.equal(fm.data.description, 'Read PDFs fast');
  assert.ok(validateSkill({ skillMd: md, files: ['SKILL.md'] }).ok);
  assert.equal(validateSkill({ skillMd: md, files: ['../evil.sh'] }).ok, false);
  assert.equal(validateSkill({ skillMd: '', files: [] }).ok, false);
  const req = analyzeRequirements(md, ['SKILL.md', 'scripts/x.py']);
  assert.ok(req.programs.includes('python'));
  assert.deepEqual(req.scripts, ['scripts/x.py']);
});

test('개선율 공식: (기존 − 신규) ÷ 기존 × 100, 기준 0·조건 다름이면 계산 안 함', () => {
  assert.equal(improvement(1000, 750, true).value, 25);
  assert.equal(improvement(10, 12, true).value, -20);
  assert.equal(improvement(0, 5, true).value, null);
  assert.equal(improvement(100, 50, false).value, null);
});

test('벤치마크용 스킬 이름 바꾸기', () => {
  assert.match(renameSkill('---\nname: a\ndescription: d\n---\nx', 'pbench-a'), /^---\nname: pbench-a\ndescription: d/);
  assert.match(renameSkill('---\ndescription: d\n---\nx', 'pbench-b'), /name: pbench-b/);
  assert.match(renameSkill('no fm', 'pbench-b'), /^---\nname: pbench-b\n---\nno fm/);
});

test('점수: 데이터 부족 항목은 제외하고 가중 평균', () => {
  const r = totalScore({ popularity: 1, trend: null, maintenance: 1, docs: 1, compat: 1, relevance: 1, improvement: null });
  assert.equal(r.score, 100); assert.deepEqual(r.missing, ['trend', 'improvement']);
  const ev = evaluateRepo({ stargazers_count: 500, pushed_at: new Date().toISOString(), archived: false }, []);
  assert.equal(ev.components.trend, null);
  assert.match(ev.trendText, /데이터 부족/);
});

test('git blob 해시 (승인 버전 대조용)', () => {
  // `echo hello | git hash-object --stdin` = ce013625030ba8dba906f756967f9e9ca394464a
  assert.equal(gitBlobSha(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('상태 저장·잠금 (재시작 후 유지)', () => {
  updateState(s => { s.history.push({ title: 't1' }); });
  assert.equal(readState().history.at(-1).title, 't1');
  const rel = acquireLock('x'); assert.ok(rel);
  assert.equal(acquireLock('x', { wait: false }), null);
  rel(); assert.ok(acquireLock('x', { wait: false }));
});

test('키워드 유사도는 보조 지표', () => {
  assert.ok(similarity('pdf reader extract text', 'extract text from pdf files') > 0.2);
  assert.equal(similarity('pdf reader', 'git commit message'), 0);
});
