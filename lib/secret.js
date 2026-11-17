// GitHub 토큰 보관: Windows DPAPI(현재 사용자 계정에서만 복호화 가능)로 암호화해 파일에 저장.
// 토큰은 명령줄 인자로 넘기지 않고 표준입력으로만 전달한다(프로세스 목록 노출 방지).
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { P } from './store.js';

const PS = 'powershell.exe';
const psArgs = (script) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];

function ps(script, input) {
  const r = spawnSync(PS, psArgs(script), { input, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (r.status !== 0) throw new Error('DPAPI 처리 실패: ' + (r.stderr || '').trim().slice(0, 200));
  return r.stdout.trim();
}

export function saveToken(token) {
  token = String(token || '').trim();
  if (!token) { try { fs.unlinkSync(P.secret); } catch {} return; }
  if (process.platform !== 'win32') throw new Error('토큰 암호화 저장은 Windows에서만 지원합니다');
  const enc = ps('$t=[Console]::In.ReadToEnd().Trim(); ConvertTo-SecureString -String $t -AsPlainText -Force | ConvertFrom-SecureString', token);
  fs.writeFileSync(P.secret, enc, { mode: 0o600 });
}

let cache = null;
export function loadToken() {
  if (process.env.PREDATOR_GITHUB_TOKEN) return process.env.PREDATOR_GITHUB_TOKEN;
  if (cache !== null) return cache || null;
  try {
    const enc = fs.readFileSync(P.secret, 'utf8').trim();
    cache = ps('$e=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString -String $e; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))', enc);
  } catch { cache = ''; }
  return cache || null;
}
export function clearTokenCache() { cache = null; }
export function hasToken() { return !!process.env.PREDATOR_GITHUB_TOKEN || fs.existsSync(P.secret); }
