# Changelog

모든 주요 변경 사항은 이 파일에 기록됩니다.

형식은 [Keep a Changelog](https://keepachangelog.com/ko/1.0.0/)를 기반으로 하며,
이 프로젝트는 [Semantic Versioning](https://semver.org/lang/ko/)을 따릅니다.

## [Unreleased] - 2026-11-11 기준 (1차 갈무리)

2026-04 이후 릴리스 번호 없이 `main`에 쌓인 변경을 묶은 요약입니다. 항목별 근거는 각 PR에, 전체 정리는 [docs/checkpoints/2026-11-11-checkpoint-1.md](docs/checkpoints/2026-11-11-checkpoint-1.md)에 있습니다.

> 아래 `[2.0.0]`의 일부 항목(Azure AD/Okta/Auth0/Generic OIDC SSO, i18n 서비스, 마이크로서비스 레지스트리, Redis 분산 Rate Limiter, 감사 로그, 서버 측 version-history 서비스)은 어디에도 연결되지 않은 코드였고 #125에서 삭제됐습니다. 그 릴리스 노트는 당시 기록으로만 남겨 둡니다.

### Added

- **비밀번호 재설정** (WP16a): 로그인 화면에서 재설정 메일을 요청해 1시간 동안 한 번 쓸 수 있는 링크로 새 비밀번호를 정함. 비밀번호를 바꾸거나 재설정하면 다른 기기의 로그인과 실시간 연결이 끝남. 메일이 없는 서버는 `scripts/issue-password-reset.mjs`로 링크 발급. 재설정 메일에는 `APP_BASE_URL`이 필요. 마이그레이션 0034(새 서버를 켜기 전에 적용)
- **실시간 편집 중인 페이지의 REST 본문 쓰기 보관** (WP10c): 실시간 편집이 켜져 있고 페이지의 실시간 문서가 본문을 쥐고 있으면, 본문(`blocks`/`content`)을 담은 REST 저장은 409(`realtimeOpen`)로 거절되고 버전으로 보관됨. 한가한 문서는 허용된 REST 본문 쓰기 뒤에 다시 읽힘. 페이지별로 본문 쓰기를 한 번에 하나씩 처리. 기능이 꺼져 있으면 변화 없음
- **가져온 페이지의 블록 댓글**: 블록 글을 고치면 토론이 "삭제된 블록"으로 표시되던 문제. 블록이 처음 저장될 때 토론의 위치를 확정하고, 그 뒤에는 글이 바뀌어도 토론이 블록에 남습니다.
- **실시간 편집 중 본문 저장을 한 곳으로**: 공유 문서를 연 동안 본문은 협업 서버만 저장하고, 브라우저 자동 저장은 제목·태그·폴더·아이콘·커버만 맡음. `저장됨`은 서버가 실제로 저장한 뒤에만 표시. 실패한 저장과 입장은 다시 시도하고, 서버를 정상 종료할 때 열린 문서를 저장. 연결이 끊긴 채 다른 페이지로 옮겨도 쓰던 글을 이어서 보내고, 합칠 수 없는 글은 돌려줌. 새 설정 `COLLAB_SAVE_MAX_WAIT_MS`, `COLLAB_SAVE_RETRY_MS`, `COLLAB_RATE_LIMIT_SAVES_PER_MIN` 기본값 6 → 30. `FEATURE_COLLABORATION`은 기본으로 꺼져 있음
- **실시간 문서 상태 저장** (WP10, 소유자 결정 O2): 실시간 공동 편집 문서의 Yjs 상태를 페이지별로 저장(`page_yjs_states`, 가역 마이그레이션 `drizzle/0033`)해, 서버 재시작이나 문서 해제 뒤에도 같은 문서로 이어지고 연결이 끊긴 사이의 편집이 합쳐짐. 저장된 상태는 그 블록이 지금 페이지 블록과 같고, 블록 구조만 담고, 작을 때만 쓰임. 복원하면 다시 시작. 동시에 처음 들어와도 문서는 하나. 거절된 편집은 같은 문서로 다시 들어와도 합치지 않고 돌려줌. `blocks`와 본문은 지금처럼 읽기 모델. `FEATURE_COLLABORATION`은 기본으로 꺼져 있음
- **블록 댓글과 해결** (WP15): 블록마다 댓글 버튼과 열린 토론 표시, 댓글 패널의 열린 토론·해결됨·전체 탭, 스레드 해결·다시 열기(댓글을 달 수 있는 사람, 누가 언제 했는지 기록, 알림 없음), 페이지 머리의 열린 토론 수. 가역 마이그레이션 `drizzle/0032`(비워 둘 수 있는 컬럼 4개; 연결·해결된 댓글이 있으면 되돌리기 거부). `GET /api/pages/:id/access`에 `canComment`
- **토글 블록과 들여쓰기** (WP11): 토글 블록(접기 상태는 보는 사람별, 저장하지 않음), `Tab`/`Shift+Tab`(또는 `Ctrl/Cmd+]`/`[`)으로 들여쓰기·내어쓰기, 하위 블록이 함께 이동, 수준별 번호. `Esc` 다음 `Tab`은 다음 요소로 이동. 블록은 평평한 목록 그대로 `indent`·`parentId`로 중첩을 표현(소유자 결정 O5)하고 서버가 모든 저장 경로에서 정규화. Markdown·볼트는 중첩 목록과 `<details>`로 왕복
- **휴지통·즐겨찾기·최근 페이지 화면** (WP9): 사이드바 `휴지통`(복원·영구 삭제는 소유자만, 관리자의 `휴지통 비우기`는 팀 휴지통 화면에서 그 팀만), 페이지 머리의 즐겨찾기 별과 사이드바 `즐겨찾기`, 사이드바 `최근`(이 브라우저에 계정·조직별로 최대 10개, 서버가 지금 접근 가능하다고 답한 것만 표시, 로그아웃·세션 만료 시 삭제). `GET /api/trash` 행에 `canRestore`
- **v1.0 Proof와 D1** (2026-08 ~ 09): Golden Journey 8종, Firebat 운영 복구 증거, 의존성 보안 게이트(GAP-007), 합성 데이터 Proof 패키지, 팀 생성자 owner 멤버십(#66), 기존 사용자 팀 편입·회수(#70)
- **B · Graphite UI** (#101): 디자인 토큰, 아이콘 레일·워크스페이스 패널·모바일 탭바, 문서 테이블 홈, 버전 기록 화면
- **편집 경험** (#103): 제자리 편집과 자동 저장, 블록 드래그와 `Alt+↑/↓`, 페이지 아이콘, 사이드바 페이지 트리, `@` / `[[` 페이지 링크와 백링크
- **연결된 노트** (#111): 실제 링크 기반 그래프와 로컬 그래프, 언급 찾기, 빠른 전환(`Ctrl/Cmd+O`), 데일리 노트, Markdown 단축 입력
- **Phase 2** (#113): Markdown 충실 문서, 라이브 프리뷰, 볼트(`.zip`) 내보내기·가져오기, 인라인 데이터베이스(테이블·보드)
- **Phase 3** (#133 ~ #137): 링크 호버 미리보기, 페이지 커버, 페이지 임베드와 동기화 블록 참조, 데이터베이스 갤러리·캘린더 뷰, 태그 패널
- **조직** (#124 X1a, #149): `organizations` / `organization_members`, 가역 마이그레이션 `drizzle/0022`, `npm run db:orgs:prepare`
- **운영**: `/ready` 준비 상태 프로브(#125), PR마다 Golden Journey·P0 브라우저 스펙 실행(#87)
- **덮어쓰기 방지** (WP1): 다른 곳에서 바뀐 페이지에 옛 기준으로 저장하면 409 `page_revision_conflict`로 거절되고, 편집기는 내가 쓰던 필드가 바뀌지 않았으면 조용히 최신 내용을 받아 다시 저장하며, 겹치면 양쪽 내용을 보여 주고 고르게 함("최신 내용 불러오기" / "내 변경 유지"). 어느 쪽을 골라도 밀려난 내용은 버전 기록에 남음
- **조직 관리** (#124 X1c): 플랫폼 관리자의 조직 생성과 첫 소유자 지정(`/admin`의 `Organizations` 탭, `/api/admin/organizations*`), 조직 소유자·관리자의 구성원·역할·팀 목록·설정 화면(`/organization`, `/api/organization*`), 조직 AI 스위치(`organizations.ai_enabled`, 가역 마이그레이션 `drizzle/0024`)와 구성원별 AI 권한(`organization_members.ai_allowed`, `drizzle/0025`, `구성원` 탭에서 소유자·관리자가 부여)

- **팀 멤버 편집 설정** (WP7): 팀 소유자·관리자가 "멤버가 팀 페이지를 편집할 수 있음"을 켜고 끔. 새 팀은 켜짐, 기존 팀은 꺼짐(가역 마이그레이션 `drizzle/0031`)
- **페이지 공유 화면** (WP4): 페이지 소유자가 조직의 사람·팀에게 권한을 주고 바꾸고 회수하는 대화상자, 공개 접근(보기·댓글)과 공유 링크 관리, 다른 사람에게는 읽기 전용 접근 목록, 페이지 머리의 내 권한 표시(`/api/pages/:id/sharing`, `/share-candidates`)
- **초대와 가입 정책** (#124 X1d): 조직 소유자·관리자가 `/organization`에서 초대 링크를 만들고 취소(한 번만 쓰는 토큰, 해시만 저장, 가역 마이그레이션 `drizzle/0029`). `SIGNUP_MODE`(`open` \| `invite_only` \| `closed`): 설정하지 않으면 `open`(이전과 같음), 저장소의 새 설치용 `.env` 예시는 `invite_only`. `TRUST_PROXY` 설정 추가
- **댓글 멘션과 알림** (WP6): 댓글에서 `@`로 같은 조직의 구성원을 멘션(그 페이지를 읽을 수 있는 사람만 후보). 새 댓글은 페이지를 만든 사람에게, 답글은 스레드 참여자에게, 멘션은 멘션된 사람에게 알림. 알림을 누르면 그 댓글로 이동
- **페이지 작성 계정** (WP0b): 페이지가 만든 계정(`wiki_pages.created_by_user_id`)을 서버가 기록. 가역 마이그레이션 `drizzle/0027`이 기존 페이지 중 확실한 것만 한 번 채움
- **팀 멤버 화면** (WP2): 팀 소유자·관리자가 같은 조직의 계정을 찾아 추가하고, 역할을 바꾸고, 내보내는 화면(`/teams/<팀>/team-members`, `/api/teams/:teamId/members`·`member-candidates`·`memberships`). 조직 구성원이면 누구나 팀을 만들고 그 팀의 소유자가 됨. 주소용 팀 이름은 서버가 만듦
- **알림은 계정에게** (WP0a): 알림의 받는 사람과 보낸 사람이 팀 명단 행이 아니라 계정이고(`notifications.recipient_user_id`, `sender_user_id`), 알림은 만들어진 조직에 머뭄(`organization_id`). 가역 마이그레이션 `drizzle/0026`이 기존 알림을 같은 이메일의 계정으로 옮기고, 옮길 수 없는 알림은 `notification_roster_archive`에 사유와 함께 보관. 종 아이콘은 조직이 있는 모든 계정에 표시

### Changed

- 공개 권한은 보기·댓글까지만(이전에 저장된 편집·소유자 공개 권한은 보기로 적용, `drizzle/0030`이 수를 보고). 공유 링크 관리는 소유자만, 링크는 그 페이지에서만 삭제. 공유 링크 응답에서 비밀번호 해시 제거, 없는 링크 404, 만료 링크 `link_expired`. 페이지 경로의 id는 숫자만(`5abc` 같은 표기는 400/404). 팀 페이지의 개인 권한은 팀 멤버에게만, 비활성 계정에는 권한을 주지 않음 (WP4)
- 가입할 때 이메일을 대소문자 구분 없이 비교해 이미 있는 주소면 409. 소셜 로그인은 제공자 주소가 대소문자까지 같은 기존 계정으로만 로그인. GitHub는 인증된 주소가 없으면 로그인 거절 (X1d)
- 댓글 작성은 `ENFORCE_AUTH_WRITES`가 꺼져 있어도 로그인한 계정으로 동작(이전에는 그 모드에서 모든 댓글 작성이 401). 계정당 횟수 제한, 다른 페이지의 댓글을 `parentId`로 지정하면 400. 쓰이지 않던 `server/services/comment-notifications.ts`, `server/routes/notifications.ts` 삭제 (WP6)
- 페이지 만들기·복제·가져오기는 `ENFORCE_AUTH_WRITES`와 무관하게 로그인이 필요하고, 작성자 표시는 계정 이름. 작성자 문자열이 이메일과 같으면 소유자로 보던 규칙은 작성 계정이 기록되지 않은 옛 페이지에만 적용. 워크플로가 만든 페이지의 작성자는 `Automation` (WP0b)
- 팀 접근은 `team_members` 행으로만 정해짐. 팀 명단(`members`) 행이 주던 접근은 가역 마이그레이션 `drizzle/0028`이 팀 멤버십으로 한 번 옮기고 `team_roster_conversions`에 기록하며, 그 뒤 명단은 디렉터리로만 남음. 조직에서 구성원을 내보내면 활성 소유자가 없어진 팀을 응답으로 알림 (WP2)
- `POST /api/notifications`는 `recipientUserId`(같은 조직의 활성 계정)를 받고, 사람이 보낼 수 있는 종류(`comment`, `mention`, `task_due`, `task_assigned`)와 길이(제목 200자, 내용 2,000자)를 제한. 예전 `recipientId`·`senderId`가 있는 본문은 400. 워크플로 알림 동작은 `recipientUserIds`를 사용 (WP0a)
- 저장 파이프라인을 하나로 통합, 변경 없는 저장은 버전을 만들지 않음 (#108, #122)
- 팀 없는 "열린" 페이지는 같은 조직의 로그인한 구성원에게만 열림 (#149)
- 런타임 이미지와 CI를 Node.js 22로 이동 (#78)
- 배포 순서: `db:fts:prepare` → `db:orgs:prepare` → `db:push` → `db:fts`
- 템플릿이 조직의 데이터가 됨: `templates.organization_id`, 가역 마이그레이션 `drizzle/0023`. `db:orgs:prepare`가 0022와 함께 적용 (#124 X1b)
- 워크플로와 저장된 뷰는 팀이 있어야 만들 수 있음. 팀 없는 기존 항목은 남지만 보이지 않음 (#124 X1b)
- 알림은 수신자 `members` 행과 이메일이 같은 계정만 읽고 받음. 남의 알림은 403 대신 404 (#124 X1b)
- 템플릿 카테고리 변경은 플랫폼 관리자만 (#124 X1b)
- AI는 조직 스위치와 구성원별 권한을 함께 따름: 기존 조직과 기존 구성원은 지금처럼 쓸 수 있는 상태로 유지되고, 새로 만든 조직은 꺼진 상태로, 이후 초대로 들어오는 구성원은 권한 없이 시작. `/api/ai/*`는 `ENFORCE_AUTH_WRITES`와 무관하게 로그인 필요 (#124 X1c)
- AI 요약 액션이 든 워크플로의 생성·수정·켜기·테스트 실행은 호출자의 AI 사용 자격이 필요 (#124 X1c)
- 조직 마이그레이션(0022)의 계정 배치는 첫 업그레이드 때 한 번만 실행. 조직에서 내보낸 계정을 이후 배포가 `default`에 다시 넣지 않음 (#124 X1c)
- 플랫폼 관리자라는 이유만으로는 남의 댓글을 고치거나 지울 수 없음. 댓글 작성자는 그 페이지에 댓글을 달 수 있는 동안에만 자기 댓글을 다룸 (#124 X1c)
- `PUT`/`DELETE /api/teams/:id`는 항상 로그인 필요, `PUT`은 정해진 팀 필드만 받음 (#124 X1c)
- `db:orgs:prepare`가 0022 ~ 0025를 한 트랜잭션으로 적용. AI를 끈 조직이나 AI 권한이 없는 구성원이 있으면 되돌리기(`--down`)를 거부 (#124 X1c)

### Security

- 보안 보강 2차 (SEC2): 팀·디렉토리 비밀번호 검증은 로그인과 계정당 횟수 제한이 필요하고, 팀은 호출자 조직 안에서만 찾음. 관리자 디렉토리 응답은 비밀번호 해시 대신 `hasPassword`. 쿼리의 팀 id는 숫자 표기 하나만(그 밖은 팀 이름 또는 400, 팀 이름은 호출자 조직 안에서만). 편집 중 휴지통으로 간 페이지의 실시간 저장은 거절하고 편집자에게 알리며, 복원하면 열린 문서를 DB에서 다시 읽음. 한 요청의 세션 확인은 한 번만 읽음
- 보안 보강 1차 (SEC1): 소셜 로그인은 시작할 때 만든 `state`가 돌아올 때만 진행하고, 기존 계정에는 Provider가 인증한 주소로만 로그인. 비활성·없는 계정의 토큰은 모든 요청과 실시간 연결에서 로그인하지 않은 것으로 다룸. 휴지통의 페이지에는 저장·댓글·권한 부여가 되지 않음(복원은 `/api/trash/:id/restore`, `PUT`의 `deletedAt: null` 복원은 404). 팀 응답은 비밀번호 해시 대신 `hasPassword`, 관리자 팀 양식은 비밀번호를 유지·교체·제거로 다룸. 공용 횟수 제한은 서명이 확인된 토큰일 때만 계정으로 셈. URL의 팀 id는 숫자 표기 하나만
- 페이지 목록·쓰기 라우트에 페이지 권한 강제, 팀 페이지 접근은 현재 팀 멤버십 기준 (#79, #82, #96, #97)
- 팀에서 빠지면 열려 있던 실시간 세션 종료 (#98), 페이지가 남은 팀 삭제 거부 (#99)
- 쓰기 라우트가 내부 오류 원문을 반환하지 않음 (#91)
- 동기화 블록, 페이지 복제, 폴더 목록, 휴지통 목록, 팀 디렉터리 행의 권한 경계 수정 (#116, #128, #129, #138, #140, #148)
- 공유 관리자 비밀번호 제거: 플랫폼 관리자는 `ADMIN_EMAILS`에 있는 활성 계정이며 요청마다 DB로 확인 (#125)
- 조직 간 읽기·쓰기 차단 (#149)
- 인기 페이지 랭킹(`GET /api/analytics/popular`)을 호출자가 목록에서 볼 수 있는 페이지로 제한 (#141)
- 업로드 라우트가 업로드가 만든 파일명 하나만 받음 (#151)
- 나머지 공유 영역에 조직·팀 범위 적용 (#124 X1b): 통계, 페이지 분석, 즐겨찾기, 활동 피드, 알림(REST + 실시간), 워크플로와 그 실행, 저장된 뷰, 템플릿, 업로드. 이 영역의 쓰기는 `ENFORCE_AUTH_WRITES`와 무관하게 로그인 필요
- 조직의 AI가 꺼져 있거나 구성원이 AI 권한을 받지 않았으면 내용이 AI 제공자에게 가지 않음: 모든 AI 라우트, AI 검색 재정렬, 지식 그래프의 AI 링크, 워크플로의 AI 요약. 페이지의 AI는 페이지가 속한 조직도 따름 (#124 X1c)
- 조직 구성원 관리의 역할 규칙과 마지막 소유자 보호를 조직 단위 잠금 안에서 판정. 내보낸 계정은 조직의 페이지·팀·알림에 접근할 수 없음 (#124 X1c)
- GAP-007 의존성 권고 해소 (#83, #106, #176)
- 팀·디렉터리 비밀번호 확인은 `ENFORCE_AUTH_WRITES`와 무관하게 로그인 필요, 라우트별로 계정당 분당 10회 제한 (#177)

### Removed

- 연결되지 않은 서비스 7개: `sso.ts`, `audit-log.ts`, `rate-limiter.ts`, `microservices.ts`, `cdn.ts`, `i18n.ts`, `version-history.ts`, 그리고 `docs/i18n-guide.md` (#125)
- 저장소에 커밋돼 있던 로컬 Playwright 산출물 (`pw-*.txt`, `pw-results.json`, `playwright-report/index.html`)

---

## [2.1.0] - 2026-03-31

### 🔒 보안 강화

#### Fixed

- **SQL Injection 취약점 수정**: 인기 페이지 조회 엔드포인트에서 `sql.raw(String(days))` 사용 → parameterized `MAKE_INTERVAL(days => ${days})`로 교체
- **bcrypt 해싱 일관성**: 회원가입 시 salt rounds 10 → 12로 통일 (비밀번호 변경과 동일)
- **비밀번호 정책 강화**: 영문 + 숫자에 추가로 **특수문자 1개 이상** 필수
- **AI 엔드포인트 Rate Limiting**: 15 req/min 제한 추가 (비용 폭주 방지)
- **조회 기록 Rate Limiting**: `/api/pages/:id/view` 엔드포인트에 rate limiter 추가 (분석 데이터 스팸 방지)

### ✨ 신규 기능 (포트폴리오)

#### Added

- **Soft Delete / 휴지통 시스템**
  - 페이지 삭제 시 `deletedAt` 타임스탬프 설정 (즉시 제거 대신 soft delete)
  - `GET /api/trash` — 휴지통 목록 조회
  - `POST /api/trash/:id/restore` — 페이지 복원
  - `DELETE /api/trash/:id` — 영구 삭제
  - `DELETE /api/trash` — 관리자 전용 전체 비우기
  - 모든 일반 조회(검색, 목록, 태그, 폴더)에서 삭제된 페이지 자동 제외

- **페이지 복제 (Page Duplicate)**
  - `POST /api/pages/:id/duplicate` — 원클릭 페이지 복제
  - 제목, 내용, 블록, 태그, 아이콘, 커버이미지, 폴더 복사
  - 새 slug 자동 생성 (`{원본}-copy-{timestamp}`)

- **일괄 작업 API (Bulk Operations)**
  - `POST /api/pages/bulk/move` — 여러 페이지 폴더 이동
  - `POST /api/pages/bulk/tags` — 여러 페이지 태그 추가/제거
  - `POST /api/pages/bulk/delete` — 여러 페이지 일괄 휴지통 이동

- **대시보드 통계 API**
  - `GET /api/dashboard/stats` — 페이지/태스크/댓글 수, 완료율, 최근 페이지, 주간 성장률

- **헬스 체크 강화**
  - `/health` 엔드포인트에 DB 연결 상태 확인 추가

### Changed

- DB 스키마: `wiki_pages` 테이블에 `deleted_at` 컬럼 추가
- `storage.ts`: 모든 조회 메서드에 `isNull(wikiPages.deletedAt)` 조건 추가
- `deleteWikiPage()`: hard delete → soft delete로 변경

---

## [2.0.0] - 2026-02-01

### 🚀 프로덕션 준비 완료

이번 릴리스는 Papyr.us를 프로덕션 환경에서 운영 가능한 수준으로 업그레이드합니다.

### Added

#### 인증 & SSO

- Google OAuth 2.0 인증 (`server/services/sso.ts`)
- GitHub OAuth 인증
- Azure AD OIDC 통합 (엔터프라이즈)
- Okta OIDC 통합
- Auth0 OIDC 통합
- Generic OIDC Provider 지원 (커스텀 IdP)

#### 모니터링 & 로깅

- Sentry 에러 트래킹 및 성능 모니터링 (`server/services/monitoring.ts`)
- Prometheus 메트릭 엔드포인트 (`/metrics`)
- Winston 구조화 로깅 (`server/services/logger.ts`)
  - 일별 로그 로테이션
  - JSON 포맷
  - 에러/결합 로그 분리

#### 인프라

- Redis 캐싱 및 세션 관리 (`server/services/redis.ts`)
- Redis 기반 분산 Rate Limiter
- PostgreSQL 자동 백업 시스템 (`server/services/backup.ts`)
  - 로컬 및 S3 저장소 지원
  - 스케줄 기반 자동 백업
  - 보존 기간 설정

#### 국제화 (i18n)

- 다국어 지원 시스템 (`server/services/i18n.ts`)
- 지원 언어: 영어, 한국어, 일본어, 중국어, 스페인어, 독일어, 프랑스어
- 자동 언어 감지 (Accept-Language, 쿠키, 쿼리 파라미터)
- 서버/클라이언트 번역 API

#### 모바일 UI

- 반응형 훅 (`client/src/hooks/use-responsive.ts`)
  - `useBreakpoint()` - 화면 크기 감지
  - `useSwipe()` - 스와이프 제스처
  - `useSafeAreaInsets()` - Safe Area 지원
  - `useVirtualKeyboard()` - 가상 키보드 대응
- BottomSheet 컴포넌트 (`client/src/components/mobile/BottomSheet.tsx`)
- MobileNav 컴포넌트 (`client/src/components/mobile/MobileNav.tsx`)
  - MobileHeader
  - MobileTabBar
  - PageHeader

#### 추가 기능

- 페이지 버전 히스토리 (`server/services/version-history.ts`)
  - 버전 생성/조회/비교/복원
  - diff-match-patch 기반 변경 추적
  - diff 시각화 (추가/삭제/동일)
- 댓글 알림 시스템 (`server/services/comment-notifications.ts`)
  - 새 댓글 알림
  - 답글 알림
  - @멘션 알림
  - 리액션 알림
  - Socket.IO 실시간 브로드캐스트
- 알림 API 라우터 (`server/routes/notifications.ts`)

#### 마이크로서비스

- 서비스 레지스트리 (`server/services/microservices.ts`)
- API Gateway 프록시
- Circuit Breaker 패턴
- Docker Compose 매니페스트 생성기
- Kubernetes 배포 매니페스트 생성기

#### 테스트

- k6 부하 테스트 스크립트 (`scripts/load-test.js`)
  - 단계별 VU 증가 (50 → 1000)
  - 커스텀 메트릭 및 임계값
- Artillery 시나리오 테스트 (`scripts/artillery-test.yml`)
  - Health Check, 페이지 탐색, 검색, CRUD 시나리오

### Changed

#### 보안 강화

- CSP(Content Security Policy) 헤더 강화
- CORS 설정 강화
- Rate Limiting 개선 (Redis 기반 분산 처리)
- 감사 로그 시스템 추가

### Documentation

#### 새 문서

- [모니터링 가이드](docs/monitoring-guide.md)
- [SSO 가이드](docs/sso-guide.md)
- [국제화 가이드](docs/i18n-guide.md)

#### 업데이트된 문서

- [README.md](README.md) - 새 기능 반영
- [docs/index.md](docs/index.md) - 문서 인덱스 업데이트
- [docs/project-overview.md](docs/project-overview.md) - 히스토리 추가
- [docs/development-guide.md](docs/development-guide.md) - 새 서비스 파일 설명
- [docs/roadmap.md](docs/roadmap.md) - 완료 항목 체크

### Dependencies

#### Added

- `diff-match-patch` - 텍스트 diff 생성
- `@types/diff-match-patch` - TypeScript 타입 정의

---

## [1.0.0] - 2025-11-08

### Added

- 초기 릴리스
- 블록 기반 위키 에디터
- 팀 워크스페이스
- 실시간 협업 (Socket.IO + Yjs)
- AI 통합 (GPT-4o)
- PostgreSQL Full-Text Search
- JWT 인증
- RBAC 권한 관리
- Docker 배포

---

## [0.x.x] - 2025-09-01 ~ 2025-11-07

### Development Phase

- 프로젝트 초기 개발
- 아키텍처 설계
- 핵심 기능 구현
- 테스트 인프라 구축
