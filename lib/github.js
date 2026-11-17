// GitHub REST API 클라이언트: 요청 제한·네트워크 오류 처리, 마지막 성공 시점 기록
import crypto from 'node:crypto';
import { loadToken } from './secret.js';
import { updateState, log } from './store.js';

const API = 'https://api.github.com';
export class RateLimitError extends Error {
  constructor(resetAt, msg) { super(msg || 'GitHub 요청 한도 초과'); this.resetAt = resetAt; this.code = 'RATE_LIMIT'; }
}

const rates = {}; // 자원별(core, search) 요청 한도
function recordRate(res) {
  const rem = res.headers.get('x-ratelimit-remaining');
  if (rem == null) return;
  const resource = res.headers.get('x-ratelimit-resource') || 'core';
  rates[resource] = {
    remaining: Number(rem), limit: Number(res.headers.get('x-ratelimit-limit')),
    resource: res.headers.get('x-ratelimit-resource'),
    resetAt: new Date(Number(res.headers.get('x-ratelimit-reset')) * 1000).toISOString(),
  };
}
export const rateInfo = (resource = 'core') => rates[resource] || null;
export const allRates = () => ({ ...rates });

async function fetchRetry(url, opts, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 30000);
      const res = await fetch(url, { ...opts, signal: ctl.signal });
      clearTimeout(t);
      if (res.status >= 500 && i < tries - 1) { await new Promise(r => setTimeout(r, 1000 * 2 ** i)); continue; }
      return res;
    } catch (e) { err = e; await new Promise(r => setTimeout(r, 1000 * 2 ** i)); }
  }
  throw new Error('네트워크 오류: ' + (err?.cause?.code || err?.message || err));
}

export async function gh(pathOrUrl, { accept = 'application/vnd.github+json' } = {}) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : API + pathOrUrl;
  const headers = { Accept: accept, 'User-Agent': 'predator-skill-manager', 'X-GitHub-Api-Version': '2022-11-28' };
  const tok = loadToken();
  if (tok) headers.Authorization = 'Bearer ' + tok;
  const res = await fetchRetry(url, { headers });
  recordRate(res);
  if ((res.status === 403 || res.status === 429) && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.get('retry-after'))) {
    const reset = res.headers.get('x-ratelimit-reset');
    const resetAt = reset ? new Date(Number(reset) * 1000).toISOString() : new Date(Date.now() + 60000).toISOString();
    throw new RateLimitError(resetAt, `GitHub 요청 한도 초과 (재시도 가능 시각: ${resetAt})`);
  }
  if (res.status === 401) throw new Error('GitHub 토큰이 유효하지 않습니다 (401). 설정에서 토큰을 다시 입력하세요.');
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const e = new Error(`GitHub 응답 오류 ${res.status}: ${body.slice(0, 200)}`); e.status = res.status; throw e;
  }
  return res;
}
export const ghJson = async (p) => (await gh(p)).json();

export function markGithubResult(ok, err) {
  updateState(s => {
    if (ok) { s.github.lastSuccess = new Date().toISOString(); s.github.lastError = null; }
    else s.github.lastError = { at: new Date().toISOString(), message: String(err?.message || err) };
    s.github.rateLimit = rates.core || null; s.github.rateLimits = { ...rates };
  });
  if (!ok) log('GitHub 오류: ' + (err?.message || err));
}

/** 특정 커밋의 원본 파일(바이트). raw 호스트는 API 한도를 거의 쓰지 않는다 */
export async function rawFile(owner, repo, sha, filePath) {
  const enc = filePath.split('/').map(encodeURIComponent).join('/');
  const url = `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${enc}`;
  const res = await fetchRetry(url, { headers: { 'User-Agent': 'predator-skill-manager' } });
  if (!res.ok) throw new Error(`파일 다운로드 실패 ${res.status}: ${filePath}`);
  return Buffer.from(await res.arrayBuffer());
}

/** git blob SHA-1: 다운로드한 내용이 승인한 커밋의 파일과 정확히 같은지 검증 */
export const gitBlobSha = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
