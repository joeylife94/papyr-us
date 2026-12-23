# Papyr.us API Reference

> **최종 업데이트**: 2026-03-31  
> 전체 REST API 엔드포인트 레퍼런스 문서

---

## 인증 (Authentication)

| Method | Endpoint                    | Auth   | Description                                |
| ------ | --------------------------- | ------ | ------------------------------------------ |
| POST   | `/api/auth/register`        | -      | 회원가입 (name, email, password)           |
| POST   | `/api/auth/login`           | -      | 로그인 (email, password)                   |
| POST   | `/api/auth/refresh`         | Cookie | Access token 갱신 (refresh token rotation) |
| GET    | `/api/auth/me`              | JWT    | 현재 사용자 정보 조회                      |
| POST   | `/api/auth/logout`          | -      | 로그아웃 (쿠키 삭제)                       |
| GET    | `/api/auth/google`          | -      | Google OAuth 시작                          |
| GET    | `/api/auth/github`          | -      | GitHub OAuth 시작                          |
| PUT    | `/api/auth/profile`         | JWT    | 프로필 업데이트 (name)                     |
| POST   | `/api/auth/change-password` | JWT    | 비밀번호 변경                              |

### 비밀번호 정책

- 최소 8자, 최대 128자
- 최소 1개 영문자 + 1개 숫자 + 1개 특수문자 필수
- bcrypt (salt rounds: 12) 해싱

### 토큰 정책

- Access Token: 1시간 (HttpOnly cookie)
- Refresh Token: 30일 (HttpOnly cookie, rotation)

---

## 위키 페이지 (Wiki Pages)

| Method | Endpoint                                      | Auth        | Description                            |
| ------ | --------------------------------------------- | ----------- | -------------------------------------- |
| GET    | `/api/pages`                                  | Optional    | 페이지 목록 (검색, 필터, 페이지네이션) |
| GET    | `/api/pages/:id`                              | Optional    | ID로 페이지 조회                       |
| GET    | `/api/pages/slug/:slug`                       | Optional    | Slug로 페이지 조회                     |
| POST   | `/api/pages`                                  | Conditional | 페이지 생성                            |
| PUT    | `/api/pages/:id`                              | Conditional | 페이지 수정 (자동 버전 스냅샷)         |
| DELETE | `/api/pages/:id`                              | Owner       | 페이지 삭제                            |
| GET    | `/api/pages/:id/versions`                     | Viewer      | 버전 히스토리 조회                     |
| GET    | `/api/pages/:id/versions/:versionId`          | Viewer      | 특정 버전 조회                         |
| POST   | `/api/pages/:id/versions/:versionId/restore`  | Editor      | 버전 복원                              |
| GET    | `/api/pages/:id/export?format=md\|html\|json` | Viewer      | 페이지 내보내기                        |

### 덮어쓰기 방지 (기준 리비전)

- 페이지를 돌려주는 `GET /api/pages/:id`, `POST /api/pages`, `PUT /api/pages/:id`, `PUT /api/pages/:id/autosave`의 응답에는 `revision`(제목·본문·태그·폴더·아이콘·메타데이터 상태를 나타내는 불투명한 값)과 `fieldRevisions`(필드별 값: `title`, `blocks`, `tags`, `folder`, `icon`, `cover`)가 들어 있습니다.
- `PUT /api/pages/:id`와 `PUT /api/pages/:id/autosave`는 선택 필드 `baseRevision`을 받습니다. 저장된 페이지가 그 리비전에서 바뀌었으면 아무것도 쓰지 않고 409로 답합니다. 바뀔 것이 없는 저장이라도 기준이 낡았으면 409입니다.

  ```json
  {
    "message": "This page was changed by someone else",
    "code": "page_revision_conflict",
    "currentRevision": "…",
    "page": { "…": "GET과 같은 형태, revision과 fieldRevisions 포함" }
  }
  ```

- 거절된 저장의 제목과 본문, 그리고 그 시점의 저장된 페이지는 버전 기록에 남습니다(`Not saved: based on an older revision`, `Latest when a save was refused`).
- `baseRevision`을 보내지 않는 호출(API 클라이언트, 가져오기, 실시간 편집 서버)은 이전과 같이 동작합니다.
- 휴지통에 있는 페이지에 `baseRevision`을 보내면 404입니다.
- 일괄 태그 변경과 워크플로의 `add_tag`는 태그를 한 문장으로 합쳐서, 그 사이에 다른 사람이 저장한 태그를 지우지 않습니다. 버전 복원은 복원 직전 상태를 같은 트랜잭션 안에서 버전으로 남기고, 없는 버전이면 편집 세션을 건드리지 않고 404입니다.

---

## 페이지 즐겨찾기 (Favorites)

| Method | Endpoint                       | Auth | Description                                               |
| ------ | ------------------------------ | ---- | --------------------------------------------------------- |
| GET    | `/api/favorites`               | JWT  | 내 즐겨찾기 목록                                          |
| POST   | `/api/favorites/:pageId`       | JWT  | 즐겨찾기 추가. 목록에서 볼 수 있는 페이지만 (그 밖은 404) |
| DELETE | `/api/favorites/:pageId`       | JWT  | 즐겨찾기 제거                                             |
| GET    | `/api/favorites/check/:pageId` | JWT  | 즐겨찾기 여부 확인                                        |

---

## 페이지 분석 (Analytics)

| Method | Endpoint                                  | Auth             | Description                                                                              |
| ------ | ----------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------- |
| POST   | `/api/pages/:id/view`                     | 페이지 읽기 권한 | 조회 기록. 읽을 수 없는 페이지는 기록하지 않음                                           |
| GET    | `/api/pages/:id/analytics`                | 페이지 읽기 권한 | 페이지 분석 (총 조회수, 고유 방문자, 일별 추이)                                          |
| GET    | `/api/analytics/popular?limit=20&days=30` | Optional         | 인기 페이지 랭킹. 호출자가 목록에서 볼 수 있는 페이지만 (인증 강제 시 세션이 없으면 401) |

---

## 활동 피드 (Activity Feed)

| Method | Endpoint                          | Auth     | Description                                                            |
| ------ | --------------------------------- | -------- | ---------------------------------------------------------------------- |
| GET    | `/api/activity?limit=50&offset=0` | Optional | 활동 피드. 자기 팀의 행과, 팀 없는 행 중 볼 수 있는 페이지가 대상인 것 |

---

## 시스템 통계 (Stats)

| Method | Endpoint              | Auth | Description                                                  |
| ------ | --------------------- | ---- | ------------------------------------------------------------ |
| GET    | `/api/stats/overview` | JWT  | 통계 (페이지, 계정, 태스크). 호출자가 볼 수 있는 범위만 집계 |

---

## 페이지 권한 & 공유 (Permissions & Sharing)

| Method | Endpoint                             | Auth | Description                  |
| ------ | ------------------------------------ | ---- | ---------------------------- |
| GET    | `/api/pages/:id/permissions`         | JWT  | 페이지 권한 목록             |
| POST   | `/api/pages/:id/permissions`         | JWT  | 권한 추가                    |
| DELETE | `/api/pages/:id/permissions/:permId` | JWT  | 권한 삭제                    |
| GET    | `/api/pages/:id/share`               | JWT  | 공유 링크 목록               |
| POST   | `/api/pages/:id/share`               | JWT  | 공유 링크 생성               |
| DELETE | `/api/pages/:id/share/:token`        | JWT  | 공유 링크 삭제               |
| GET    | `/api/share/:token`                  | -    | 공유 링크로 페이지 조회      |
| POST   | `/api/share/:token/verify`           | -    | 비밀번호 보호 공유 링크 검증 |

---

## 댓글 (Comments)

| Method | Endpoint                      | Auth     | Description        |
| ------ | ----------------------------- | -------- | ------------------ |
| GET    | `/api/pages/:pageId/comments` | Optional | 댓글 목록          |
| POST   | `/api/pages/:pageId/comments` | JWT      | 댓글 작성          |
| PUT    | `/api/comments/:id`           | JWT      | 댓글 수정 (본인만) |
| DELETE | `/api/comments/:id`           | JWT      | 댓글 삭제 (본인만) |

---

## 캘린더 (Calendar)

| Method | Endpoint                  | Auth        | Description |
| ------ | ------------------------- | ----------- | ----------- |
| GET    | `/api/calendar?teamId=`   | Optional    | 이벤트 목록 |
| GET    | `/api/calendar/event/:id` | Optional    | 이벤트 상세 |
| POST   | `/api/calendar`           | Conditional | 이벤트 생성 |
| PATCH  | `/api/calendar/event/:id` | Conditional | 이벤트 수정 |
| DELETE | `/api/calendar/event/:id` | Conditional | 이벤트 삭제 |

---

## 태스크 (Tasks)

| Method | Endpoint                  | Auth        | Description              |
| ------ | ------------------------- | ----------- | ------------------------ |
| GET    | `/api/tasks`              | Optional    | 태스크 목록 (필터, 정렬) |
| GET    | `/api/tasks/:id`          | Optional    | 태스크 상세              |
| POST   | `/api/tasks`              | Conditional | 태스크 생성              |
| PUT    | `/api/tasks/:id`          | Conditional | 태스크 수정              |
| DELETE | `/api/tasks/:id`          | Conditional | 태스크 삭제              |
| PATCH  | `/api/tasks/:id/progress` | Conditional | 진행률 업데이트          |

---

## 팀 (Teams)

| Method | Endpoint            | Auth        | Description                         |
| ------ | ------------------- | ----------- | ----------------------------------- |
| GET    | `/api/teams`        | Optional    | 팀 목록                             |
| GET    | `/api/teams/:id`    | Optional    | 팀 상세                             |
| POST   | `/api/teams`        | Conditional | 팀 생성                             |
| PUT    | `/api/teams/:id`    | Conditional | 팀 수정                             |
| DELETE | `/api/teams/:id`    | Admin       | 팀 삭제                             |
| POST   | `/api/teams/verify` | Required    | 팀 비밀번호 검증 (계정당 분당 10회) |

---

## 멤버 (Members)

| Method | Endpoint           | Auth        | Description |
| ------ | ------------------ | ----------- | ----------- |
| GET    | `/api/members`     | Optional    | 멤버 목록   |
| GET    | `/api/members/:id` | Optional    | 멤버 상세   |
| POST   | `/api/members`     | Conditional | 멤버 추가   |
| PUT    | `/api/members/:id` | Conditional | 멤버 수정   |
| DELETE | `/api/members/:id` | Conditional | 멤버 삭제   |

---

## 알림 (Notifications)

| Method | Endpoint                      | Auth | Description    |
| ------ | ----------------------------- | ---- | -------------- |
| GET    | `/api/notifications`          | JWT  | 알림 목록      |
| GET    | `/api/notifications/:id`      | JWT  | 알림 상세      |
| POST   | `/api/notifications`          | JWT  | 알림 생성      |
| PUT    | `/api/notifications/:id`      | JWT  | 알림 수정      |
| DELETE | `/api/notifications/:id`      | JWT  | 알림 삭제      |
| PATCH  | `/api/notifications/:id/read` | JWT  | 읽음 처리      |
| PATCH  | `/api/notifications/read-all` | JWT  | 전체 읽음 처리 |

---

## 템플릿 (Templates)

| Method | Endpoint                   | Auth  | Description                  |
| ------ | -------------------------- | ----- | ---------------------------- |
| GET    | `/api/template-categories` | -     | 카테고리 목록                |
| POST   | `/api/template-categories` | Admin | 카테고리 생성                |
| GET    | `/api/templates`           | JWT   | 템플릿 목록                  |
| GET    | `/api/templates/:id`       | JWT   | 템플릿 상세                  |
| POST   | `/api/templates`           | JWT   | 템플릿 생성                  |
| PUT    | `/api/templates/:id`       | JWT   | 템플릿 수정                  |
| DELETE | `/api/templates/:id`       | JWT   | 템플릿 삭제                  |
| POST   | `/api/templates/:id/use`   | JWT   | 템플릿 사용 (사용 횟수 증가) |

---

## 워크플로우 자동화 (Workflows)

| Method | Endpoint                    | Auth        | Description                 |
| ------ | --------------------------- | ----------- | --------------------------- |
| GET    | `/api/workflows`            | Conditional | 워크플로우 목록             |
| GET    | `/api/workflows/:id`        | JWT         | 워크플로우 상세             |
| POST   | `/api/workflows`            | JWT         | 워크플로우 생성             |
| PUT    | `/api/workflows/:id`        | JWT         | 워크플로우 수정             |
| DELETE | `/api/workflows/:id`        | JWT         | 워크플로우 삭제             |
| POST   | `/api/workflows/:id/toggle` | JWT         | 워크플로우 활성화/비활성화  |
| POST   | `/api/workflows/:id/test`   | JWT         | 워크플로우 테스트 (Dry-run) |
| GET    | `/api/workflows/:id/runs`   | JWT         | 실행 히스토리               |

---

## AI (Artificial Intelligence)

| Method | Endpoint                     | Auth        | Description                           |
| ------ | ---------------------------- | ----------- | ------------------------------------- |
| POST   | `/api/ai/generate`           | Conditional | AI 콘텐츠 생성                        |
| POST   | `/api/ai/improve`            | Conditional | AI 콘텐츠 개선                        |
| POST   | `/api/ai/search`             | Conditional | AI 시맨틱 검색                        |
| POST   | `/api/ai/search-suggestions` | Conditional | 검색 제안                             |
| POST   | `/api/ai/copilot/chat`       | Conditional | AI Copilot 채팅                       |
| POST   | `/api/ai/extract-tasks`      | Conditional | 회의록에서 태스크 추출                |
| POST   | `/api/ai/related-pages`      | Conditional | 관련 페이지 추천                      |
| POST   | `/api/ai/inline`             | Conditional | 인라인 AI (summarize/rewrite/taskify) |

---

## 파일 & 업로드 (Files)

| Method | Endpoint                        | Auth | Description                      |
| ------ | ------------------------------- | ---- | -------------------------------- |
| POST   | `/api/upload`                   | JWT  | 파일 업로드 (이미지 자동 최적화) |
| GET    | `/api/uploads/images/:filename` | JWT  | 이미지 다운로드                  |
| GET    | `/api/uploads/files/:filename`  | JWT  | 파일 다운로드                    |
| GET    | `/api/uploads`                  | JWT  | 파일 목록                        |
| DELETE | `/api/uploads/:type/:filename`  | JWT  | 파일 삭제                        |

---

## 관리자 (Admin)

| Method | Endpoint                     | Auth  | Description   |
| ------ | ---------------------------- | ----- | ------------- |
| GET    | `/api/admin/session`         | Admin | 관리자 확인   |
| GET    | `/api/admin/directories`     | Admin | 디렉토리 목록 |
| POST   | `/api/admin/directories`     | Admin | 디렉토리 생성 |
| PATCH  | `/api/admin/directories/:id` | Admin | 디렉토리 수정 |
| DELETE | `/api/admin/directories/:id` | Admin | 디렉토리 삭제 |

---

## 휴지통 (Trash / Recycle Bin)

| Method | Endpoint                 | Auth        | Description                       |
| ------ | ------------------------ | ----------- | --------------------------------- |
| GET    | `/api/trash`             | Conditional | 휴지통 목록 (soft-deleted 페이지) |
| POST   | `/api/trash/:id/restore` | Conditional | 페이지 복원                       |
| DELETE | `/api/trash/:id`         | Conditional | 페이지 영구 삭제                  |
| DELETE | `/api/trash`             | Admin       | 휴지통 비우기 (전체 영구 삭제)    |

> `DELETE /api/pages/:id`는 이제 soft delete로 동작합니다. 페이지의 `deletedAt` 타임스탬프가 설정되며, 일반 조회에서 제외됩니다.

---

## 페이지 복제 (Page Duplicate)

| Method | Endpoint                   | Auth        | Description                          |
| ------ | -------------------------- | ----------- | ------------------------------------ |
| POST   | `/api/pages/:id/duplicate` | Conditional | 페이지 복제 (제목에 "(Copy)" 접미사) |

### 복제 동작

- 원본 페이지의 제목, 내용, 블록, 태그, 아이콘, 커버이미지, 폴더가 복사됩니다.
- 새로운 slug가 `{원본slug}-copy-{timestamp}` 형식으로 생성됩니다.
- 권한, 댓글, 조회수 등 메타데이터는 복사되지 않습니다.

---

## 일괄 작업 (Bulk Operations)

| Method | Endpoint                 | Auth        | Description                  |
| ------ | ------------------------ | ----------- | ---------------------------- |
| POST   | `/api/pages/bulk/move`   | Conditional | 여러 페이지를 폴더로 이동    |
| POST   | `/api/pages/bulk/tags`   | Conditional | 여러 페이지에 태그 추가/제거 |
| POST   | `/api/pages/bulk/delete` | Conditional | 여러 페이지 일괄 휴지통 이동 |

### 요청 형식

**Bulk Move**

```json
{ "pageIds": [1, 2, 3], "folder": "archive" }
```

**Bulk Tags**

```json
{ "pageIds": [1, 2, 3], "addTags": ["important"], "removeTags": ["draft"] }
```

**Bulk Delete**

```json
{ "pageIds": [1, 2, 3] }
```

---

## 대시보드 통계 (Dashboard Stats)

| Method | Endpoint               | Auth        | Description        |
| ------ | ---------------------- | ----------- | ------------------ |
| GET    | `/api/dashboard/stats` | Conditional | 종합 대시보드 통계 |

### 응답 예시

```json
{
  "totalPages": 42,
  "totalTasks": 18,
  "completedTasks": 12,
  "totalComments": 95,
  "recentPages": [
    { "id": 1, "title": "Getting Started", "slug": "getting-started", "createdAt": "..." }
  ],
  "weeklyPageGrowth": [
    { "date": "2026-03-25", "count": 3 },
    { "date": "2026-03-26", "count": 5 }
  ]
}
```

---

## 기타 (Utilities)

| Method | Endpoint               | Auth        | Description                               |
| ------ | ---------------------- | ----------- | ----------------------------------------- |
| GET    | `/health`              | -           | 헬스 체크 (uptime, version, db 연결 상태) |
| GET    | `/api/features`        | -           | Feature flags (클라이언트 런타임 설정)    |
| GET    | `/api/folders`         | JWT         | 읽을 수 있는 페이지가 있는 폴더 목록      |
| GET    | `/api/tags`            | JWT         | 읽을 수 있는 페이지의 태그 목록           |
| GET    | `/api/page-tree`       | Optional    | 페이지 트리 (네스팅 구조)                 |
| GET    | `/api/knowledge-graph` | Conditional | 지식 그래프 데이터                        |
| GET    | `/api/saved-views`     | Optional    | 저장된 뷰 목록                            |
| POST   | `/api/saved-views`     | JWT         | 저장된 뷰 생성                            |
| PUT    | `/api/saved-views/:id` | JWT         | 저장된 뷰 수정                            |
| DELETE | `/api/saved-views/:id` | JWT         | 저장된 뷰 삭제                            |

---

## 인증 범례

| Label           | 설명                              |
| --------------- | --------------------------------- |
| `-`             | 인증 불필요                       |
| `JWT`           | JWT 토큰 필수                     |
| `Optional`      | 토큰 있으면 사용자 컨텍스트 적용  |
| `Conditional`   | `ENFORCE_AUTH_WRITES=true`시 필수 |
| `Admin`         | 관리자 권한 필수                  |
| `Owner`         | 페이지 소유자 권한 필수           |
| `Viewer/Editor` | 해당 페이지 권한 레벨 필수        |
| `Cookie`        | HttpOnly 쿠키 기반                |
