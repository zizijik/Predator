// 성능 직접 비교: 같은 입력 문서·모델·작업으로 기존 스킬(A)과 새 스킬(B)을 번갈아 실행해 사용량·시간을 측정
// 사용자 문서는 복사본만 사용(원본 수정 없음), 결과는 ~/.predator/bench/<id>/ 에 별도 저장
import fs from 'node:fs';
import path from 'node:path';
import { P, readState, updateState, addHistory, newId } from './store.js';
import { rawFile, gitBlobSha } from './github.js';
import { detectInstalled } from './skills.js';
import { runBenchOnce } from './claude.js';

export function renameSkill(md, n) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return `---\nname: ${n}\n---\n` + md;
  const fm = /^name:.*$/m.test(m[1]) ? m[1].replace(/^name:.*$/m, `name: ${n}`) : `name: ${n}\n` + m[1];
  return md.replace(m[1], () => fm);
}

async function prepareVariant(dst, benchName, { fromDir, rec }) {
  const sdir = path.join(dst, '.claude', 'skills', benchName);
  fs.mkdirSync(sdir, { recursive: true });
  if (fromDir) fs.cpSync(fromDir, sdir, { recursive: true });
  else {
    const [o, n] = rec.repo.fullName.split('/');
    for (const f of rec.skill.files) {
      const buf = await rawFile(o, n, rec.skill.commitSha, (rec.skill.dir ? rec.skill.dir + '/' : '') + f.path);
      if (gitBlobSha(buf) !== f.sha) throw new Error('다운로드 파일이 검토한 버전과 다릅니다: ' + f.path);
      const p = path.join(sdir, ...f.path.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf);
    }
  }
  const mdp = path.join(sdir, 'SKILL.md');
  fs.writeFileSync(mdp, renameSkill(fs.readFileSync(mdp, 'utf8'), benchName));
}

const avg = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
/** 개선율(%) = (기존 − 신규) ÷ 기존 × 100. 기준값이 0이거나 조건이 다르면 계산하지 않음 */
export function improvement(base, neu, sameConditions) {
  if (!sameConditions) return { value: null, note: '조건이 달라 계산하지 않음' };
  if (base == null || neu == null) return { value: null, note: '측정값 없음' };
  if (base === 0) return { value: null, note: '기준값이 0이라 계산하지 않음' };
  return { value: Math.round((base - neu) / base * 1000) / 10, note: `(${base.toFixed(1)} − ${neu.toFixed(1)}) ÷ ${base.toFixed(1)} × 100` };
}

export async function runBench({ recId, baselineDirName, task, inputFile, reps = 3, allowScripts = false }) {
  const st = readState();
  const rec = st.recommendations[recId];
  if (!rec) throw new Error('추천을 찾을 수 없습니다');
  const base = detectInstalled(st.settings).find(s => s.dirName === baselineDirName || s.name === baselineDirName);
  if (!base) throw new Error('기존 스킬을 찾을 수 없습니다');
  reps = Math.max(1, Math.min(10, Number(reps) || 3));
  const id = newId();
  const dir = path.join(P.bench, id);
  const model = st.settings.claudeModel;
  const variants = { A: path.join(dir, 'A'), B: path.join(dir, 'B') };
  await prepareVariant(variants.A, 'pbench-a', { fromDir: base.dir });
  await prepareVariant(variants.B, 'pbench-b', { rec });
  let inputName = null;
  if (inputFile) {
    if (!fs.existsSync(inputFile)) throw new Error('입력 파일이 없습니다: ' + inputFile);
    inputName = path.basename(inputFile);
    for (const v of Object.values(variants)) { fs.mkdirSync(path.join(v, 'input'), { recursive: true }); fs.copyFileSync(inputFile, path.join(v, 'input', inputName)); }
  }
  const tools = allowScripts ? 'Read,Glob,Grep,Bash' : 'Read,Glob,Grep';
  const runs = { A: [], B: [] };
  for (let i = 0; i < reps; i++) for (const k of i % 2 ? ['B', 'A'] : ['A', 'B']) {
    const prompt = `/pbench-${k.toLowerCase()} ${task}${inputName ? `\n입력 파일: input/${inputName}` : ''}`;
    const r = await runBenchOnce({ cwd: variants[k], prompt, model, tools });
    runs[k].push(r);
    fs.writeFileSync(path.join(dir, `${k}-run${i + 1}.json`), JSON.stringify(r, null, 1));
    if (r.result) fs.writeFileSync(path.join(dir, `${k}-run${i + 1}-output.md`), r.result);
  }
  const sum = (k) => {
    const ok = runs[k].filter(r => r.ok && r.usage);
    const u = (f) => avg(ok.map(r => r.usage[f] || 0));
    const input = u('input_tokens'), output = u('output_tokens'), cacheW = u('cache_creation_input_tokens'), cacheR = u('cache_read_input_tokens');
    return { okRuns: ok.length, totalRuns: runs[k].length, model: [...new Set(ok.map(r => r.model))], input, output, cacheWrite: cacheW, cacheRead: cacheR, total: ok.length ? input + output + cacheW + cacheR : null, timeSec: avg(ok.map(r => r.durationSec)), costUsd: avg(ok.map(r => r.costUsd || 0)) };
  };
  const A = sum('A'), B = sum('B');
  const same = A.okRuns === reps && B.okRuns === reps && JSON.stringify(A.model) === JSON.stringify(B.model);
  const result = {
    id, at: new Date().toISOString(), recId, newSkill: rec.skill.name, baseline: base.name, task, inputFile: inputFile || null, reps, model, tools,
    environment: { platform: process.platform, node: process.version, dir },
    A, B, sameConditions: same,
    rates: {
      tokens: improvement(A.total, B.total, same), input: improvement(A.input, B.input, same), output: improvement(A.output, B.output, same), time: improvement(A.timeSec, B.timeSec, same),
    },
    quality: '결과 품질은 자동으로 판단하지 않습니다. 저장된 두 결과물을 비교해 직접 확인하세요.',
    evidence: '직접 검증됨 (이 컴퓨터에서 측정)',
  };
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(result, null, 1));
  updateState(s => {
    const r = s.recommendations[recId]; (r.benchmarks ||= []).unshift({ id, at: result.at, baseline: base.name, rates: result.rates, sameConditions: same, A, B, reps, model, task, dir });
    addHistory(s, { type: 'bench', title: `성능 직접 비교: ${base.name} ↔ ${rec.skill.name}`, detail: `${reps}회 반복, 모델 ${model}, 결과 ${dir}` });
  });
  return result;
}
