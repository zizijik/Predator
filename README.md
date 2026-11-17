# Predator

> Claude Code 스킬 추천·설치 관리 앱 (v1.0.0, 개인용)

## 소개

GitHub에는 Claude Code 스킬(`SKILL.md`)이 계속 새로 올라오지만, 무엇이 쓸만한지·내 스킬과 겹치는지·안전하게 바꿀 수 있는지 일일이 확인하기 어렵습니다.

Predator는 **매주 GitHub에서 스킬을 찾아 점수를 매기고, 한국어로 설명하고, 내가 이미 가진 스킬과 기능을 비교해** 추천합니다.
설치·교체는 **사용자가 승인한 스킬만**, 승인한 시점의 **정확한 커밋**으로, 백업과 자동 복원을 거쳐 진행합니다.

- 외부 패키지 없음 (Node.js 20+ 내장 모듈만 사용)
- 로컬 웹 UI (`http://127.0.0.1:4317`) + 명령줄
- Windows 작업 스케줄러로 앱을 닫아도 매주 자동 탐색 (기본: 한국 시간 월요일 09:00)

## 작동 방식

```mermaid
flowchart TD
  S[일정 도래 · tick] --> A[GitHub 저장소 검색]
  A --> B[커밋 고정 트리에서 SKILL.md 찾기]
  B --> C[저장소 점수 + 스킬 점수]
  C --> D[claude -p 로 한국어 설명 · 내 스킬과 기능 비교]
  D --> E[이번 주 추천 화면]
  E -->|사용자 승인| F[백업]
  F --> G[임시 폴더에 승인 커밋 다운로드 · blob 해시 대조]
  G --> H[검증 → 적용 · 기존 제거]
  H --> I[새 Claude 세션으로 인식 확인]
  I -- 실패 --> J[자동 복원]
  I -- 성공 --> K[적용 확인됨 · 이전 버전 복원 가능]
```

### 1. 탐색 (`lib/scan.js`, `lib/github.js`)
GitHub 저장소 검색 → 커밋을 고정한 파일 트리에서 `SKILL.md` 찾기 → 저장소 평가와 스킬 평가를 따로 계산합니다.
평가 항목: 스타, 스타 증가 추세, 유지보수, 문서, 형식 호환, 관련성, 개선 가능성.
값이 없는 항목은 "데이터 부족"으로 표시하고 점수에서 뺍니다. 스타 추세는 탐색할 때마다 남긴 기록으로 계산하므로 첫 주에는 데이터 부족으로 나옵니다.

### 2. 한국어 설명·기능 비교 (`lib/claude.js`)
도구를 모두 끈 `claude -p`(구조화 JSON 출력)로 생성합니다(Claude 사용량 소모).
비교 결과는 **동일 / 일부 겹침 / 대체 시 손실 / 관련 없음 / 확인 필요** 중 하나이며, 자동 제거 대상은 확신이 높은 "동일"뿐입니다.

### 3. 설치·교체 (`lib/installer.js`)
백업(`~/.predator/backups`) → 임시 폴더에 승인 커밋 다운로드(파일마다 git blob 해시 대조) → 검증 → 적용·기존 제거 → 새 Claude 세션으로 인식 확인 → 실패 시 자동 복원.
**다운로드한 스크립트는 실행하지 않습니다.** 상태는 "다운로드 완료 / 설치 완료(적용 미확인) / 적용 확인됨"으로 구분합니다.

### 4. 내 스킬 업데이트 확인 (`lib/updates.js`)
설치된 스킬을 원본 GitHub 폴더의 최신 버전과 폴더 해시(git 트리 SHA)로 비교합니다.

| 스킬 출처 | 비교 기준 | 업데이트 방법 |
|---|---|---|
| Predator가 설치 | 설치 기록의 저장소·경로·폴더 해시 | 앱의 "업데이트 검토·승인" (설치와 같은 절차) |
| `npx skills`로 설치 | `~/.agents/.skill-lock.json`의 source·skillPath·skillFolderHash | 직접 바꾸지 않고 `npx skills update -g <이름>` 명령을 보여줌 |
| 플러그인·claude.ai 동기화·출처 없음 | — | "업데이트 확인 불가" 표시 |

설치 후 직접 고친 파일은 따로 표시합니다(업데이트 시 덮어써질 수 있음).
GitHub 요청량: 저장소당 2회 + 업데이트 있는 스킬당 1~2회. 토큰 없이 시간당 60회 한도이며, 한도에 걸리면 이전 결과를 유지하고 "확인 실패"로 표시합니다.

### 5. 성능 직접 비교 (`lib/bench.js`)
같은 입력·모델·작업으로 기존 스킬 A와 새 스킬 B를 번갈아 실행합니다(새 스킬은 임시 폴더에만 내려받음). 토큰은 입력·출력·캐시 생성·캐시 읽기로 나눠 기록하고, 시간은 초 단위입니다.

```
토큰 절감률(%)      = (A 토큰 − B 토큰) ÷ A 토큰 × 100
처리 시간 단축률(%) = (A 시간 − B 시간) ÷ A 시간 × 100
```

기준값이 0이거나, 모델이 다르거나, 실패한 실행이 있으면 개선율을 계산하지 않습니다. 결과 품질은 자동으로 판단하지 않습니다.

### 6. 예약 (`lib/schedule.js`, `lib/tick.js`)
설정한 시간대 기준 "가장 최근 예정 시각"을 계산하고, PC가 꺼져 있어 놓친 일정은 다음 `tick`에서 누락분으로 실행하고 알려 줍니다. 설정 화면의 "작업 스케줄러에 등록"으로 Windows 작업(`predator-weekly-skill-scan`)을 만듭니다.

## 지원 환경 (2026-11-16 확인, 출처: code.claude.com/docs/en/skills)

| 대상 | 지원 |
|---|---|
| Claude Code (CLI, 데스크톱 앱 Code 탭): 개인 `~/.claude/skills`, 프로젝트 `<프로젝트>/.claude/skills` | 설치·교체·제거·복원 |
| 플러그인 스킬, claude.ai 동기화 스킬(`skills/synced`), 링크 스킬 | 표시만 함(수정하지 않음) |
| claude.ai 웹·데스크톱 Chat, Cowork, 클라우드 세션 | 지원하지 않음 |

세션 시작 후 skills 폴더를 새로 만든 경우에는 `/reload-skills`가 필요합니다.

## 실행

```bash
node server.js        # 또는 start.cmd 더블클릭 → http://127.0.0.1:4317
node cli.js scan      # 즉시 탐색
node cli.js tick      # 예약 확인 (스케줄러가 호출)
node cli.js verify    # Claude 인식 확인
node cli.js status    # 최근 탐색·추천 개수
npm test              # 단위 테스트
```

GitHub 토큰(선택)은 설정 화면에서 넣거나 환경변수 `PREDATOR_GITHUB_TOKEN`으로 지정합니다. 토큰이 있으면 API 한도가 늘어납니다.

## 보안·데이터

- 서버는 `127.0.0.1`에서만 열리며, 요청마다 확인 토큰과 Host 헤더를 검사합니다.
- GitHub 토큰은 Windows DPAPI로 암호화해 `~/.predator`에 보관하고, 로그에서는 가립니다.
- 상태: `~/.predator/state.json` (추천·결정·설치·이력) / 성능 비교: `~/.predator/bench/<id>/` (사용자 문서는 복사본만 사용)

## 폴더 구조

```
server.js          로컬 웹 서버 · API
cli.js             명령줄
lib/scan.js        탐색 · 점수
lib/github.js      GitHub API
lib/claude.js      claude -p 호출 (설명·비교)
lib/installer.js   백업 · 설치 · 검증 · 복원
lib/updates.js     설치된 스킬 업데이트 확인
lib/bench.js       A/B 성능 비교
lib/schedule.js    일정 계산 · 작업 스케줄러 등록
lib/tick.js        예약 실행
lib/skills.js      로컬 스킬 목록
lib/secret.js      토큰 암호화 보관 (DPAPI)
lib/store.js       상태 저장
lib/notify.js      Windows 토스트 알림 · 새 추천 배지
public/            웹 UI
test/              테스트
```
