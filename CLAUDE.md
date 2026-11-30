# sync-api-nest

Sync 인증·기기·WebRTC signaling API와 웹 원격 제어 SPA.

- **Lifecycle**: DEPLOY
- **Status**: draft
- **Port**: 3053
- **Auth**: serviceKey `sync`

`../CLAUDE.md` 대원칙을 따른다. OIDC만 사용하며 local password/admin key fallback 금지. visitor 접근 거부, member/superadmin 허용이지만 host 소유권은 모든 계정에 적용한다. OIDC confidential client sync-api, S256 PKCE, scopes openid/profile/email/service.permission. Local callback은 `http://localhost:3053/api/session/oidc/callback`, prod는 env SYNC_PUBLIC_URL에서 구성. Native app return `sync://auth`는 provider callback과 별개다. Native 완료 시 app verifier 필수. 토큰/secret은 서버에만, browser는 HttpOnly cookie, app은 opaque session.

Root canonical plan: `../.idea/SYNC_REMOTE_ACCESS_PLAN.md`. 세부 계약 변경은 orchestrator에게 먼저 보고한다. 타 repo 영향/공통 변경이 있으면 보고하거나 `../.idea/` handoff를 작성한다. 사용자 주요 결정은 임의 처리하지 않고 orchestrator에게 전달한다. Conventional Commit, co-author 제외, 계획→구현→검토, repo-local Dockerfile/HEALTHCHECK/env.example 필요. Root compose 앱 추가 금지. 로컬 테스트 우선. 실제 계정/서비스 권한 seed 금지.

## 검토 기준

CLI1 확장은 `docs/cli-sessions.md`와 root `.docs/SYNC_CLI_PROTOCOL.md`를 따른다. base protocol2와 기존 capability 의미를 유지하며 전체 allowlist는 generated 계약을 따른다. schema/generator/모든 언어 출력을 함께 갱신한다. live native proof+same-owner control grant+Mac mode만 허용하며 PIN/browser/view는 금지한다. CLI 본문은 DataChannel 전용이고 HTTP/WSS/DB/log로 보내지 않는다. migration4는 additive이며 실제 운영 적용은 사용자 배포 절차를 따른다. queued는 처리 완료가 아니고 unknown은 자동 재발송하지 않는다.

chat1은 fresh ticket/connect에서만 별도로 협상하고 session snapshot을 사후 승격하지 않는다. migration5는 nullable metadata만 추가한다. 대화 본문은 peer 전용이며 서버에는 transcript 테이블/endpoint를 만들지 않는다. `/api/cli-profiles/v1/`(기존 Mac)와 `/api/cli-profiles/v2/`(새 broker)는 각 디렉터리에서 고정된 공개 서명 파일 4개만 제공한다. 버전 간 대체나 혼합은 금지하며 private signer/key는 서버에 두지 않는다. DB 회귀는 전용 sync_test의 고유 schema/Redis prefix만 사용하고 public schema truncate를 금지한다.

API typecheck/unit/integration/security tests, web build/e2e, env 비밀 검증 및 README 운영 명령. 로그에 PIN/토큰/키보드 입력을 저장하지 않는다. auth onboarding 승인 전 상태는 unconfigured로 표시하며 인증을 우회하지 않는다.

웹 입력은 Swift 계약과 함께 검토한다. 스크롤 dx/dy는 -100...100이며, Command/Control/Option/Shift는 지원되는 key 이벤트의 modifiers로 전달한다. 네이티브가 모르는 MetaLeft 등의 독립 key 이벤트나 조합키 대신 일반 text를 보내지 않는다. `web/tests/sync.spec.ts`에 실제 채널 회귀 검증이 있다.

Native 완료는 initiating app verifier와 callback에만 전달되는 60초 일회용 handoffCode를 모두 요구한다. 웹/앱 세션 전송 방식은 DB의 발급 platform으로 검증하며 caller header만으로 바꾸지 않는다. 운영 배포/공개 auth 등록은 사용자가 직접 수행한다.

LAN 개발 테스트의 브라우저 인증 주소는 선택적 `SYNC_OIDC_AUTHORIZATION_URL`로 분리한다. 토큰 교환·JWT issuer/JWKS 검증은 기존 `SYNC_AUTH_*`를 유지한다. `scripts/dev-auth-lan.mjs`는 지정된 사설 IPv4에서 기존 loopback auth의 공개 OAuth/OIDC 경로만 전달하며 admin/service 경로를 노출하지 않는다. Origin은 정확한 주소만 추가하고 CSRF 검사를 유지한다. LAN callback도 사용자 onboarding 변경 승인이 필요하고 승인 시 새 secret을 서버 `.env`에 반영한다. 운영에는 이 개발용 HTTP 프록시를 사용하지 않는다.

TURN의 base/TLS Compose는 Synology `docker-compose` v1 호환을 위해 양쪽 모두 file format3.3을 유지한다. 최상위 `name:`을 추가하지 않고 v1/v2 명령에 `-p sync-turn-dev`를 지정한다. 변경 시 가짜 env만 사용하는 base·TLS `config --quiet`를 구버전/최신 파서로 검증하며, 다른 서비스·실제 TURN·DB를 시작/재시작하지 않는다.

Docker의 backend/web/runtime `npm ci`는 유한한 fetch 재시도로 일시적 네트워크 오류를 보완하며 lockfile·TLS·실패 전파는 유지한다. NAS의 지속적인 `ETIMEDOUT`은 해당 Docker 네트워크의 registry 연결을 별도 확인하며, registry/TLS 우회나 기존 서비스 종료로 해결하지 않는다. Workspace 배포 스크립트의 변경은 API checkout과 별도로 NAS에 반영한다.

고정 coturn4.18 설정은 `cli=0`·`dtls=0`과 기본 TLS최소1.2를 유지하고 제거된 구형 옵션을 생성하지 않는다. TURN은 UID/GID0:0 + cap_dropALL이므로 전용 인증서/키 복사본의 root 소유·mode600을 유지한다. TLS 실패에서 파일 존재와 실제 프로세스의 읽기 가능 여부를 구분하며, chmod644/777·capability 추가·인증서 검증 해제로 우회하지 않는다. 생성기 수정 후 기존 conf 재생성과 TURN 재생성이 별도로 필요하다.

## Trusted Access Code

`docs/access-code.md` is the additive capability8/purpose `access-code` contract.
Keep base2 and the original seven capabilities/CLI/chat semantics. Code-only
sessions require fresh native proof, same-owner nonself desktop host, directional
permanent control grant, current allowBrowser mode/epoch and the original live
endpoint. Strip CLI/chat metadata and all capabilities except access-code plus
negotiated bounded-lifetime; ordinary screen/CLI never gains code authority.
Creation/install/bind must recheck mode/endpoint inside the DB authorization locks.
Strict peer frames never enter HTTP/WSS/DB/audit/logs; no browser feature UI.
HTTP compatibility uses exact `X-Sync-Extensions: access-code` opt-in on all new
native requests. Default config/devices project legacy7 capabilities and sessions
omit code-purpose rows. All three GETs are no-store and vary on the extension
header while preserving Origin. This is not permission or auth-session metadata;
explicit capability/proof/grant checks remain authoritative without this header.
Migration6 preserves v5 rows and ordinary host exclusivity, with one code-only
session per host/controller pair. Test only fresh loopback sync_test schemas and
UUID Redis prefixes. Do not apply migration6 to dev/production during coding.

## Android Control1

Canonical execution plan: `../.idea/completed/SYNC_ANDROID_REMOTE_CONTROL_PLAN.md`; API contract:
`docs/android-control.md`. Base2/eight capabilities unchanged. Optional version1
belongs only on ticket/connect/live device/immutable control session, never stored
registration/capability metadata. input-host is a host-role check, not controller
intersection. Android requires native/nonself/same-owner/exact control grant,
allowControl mode and original live endpoint; browser/PIN/iOS control forbidden.
First mode/ticket can precede capture/socket. Actual dispatch additionally requires
native accessibility/local input consent/full-display capture. Default view grants
stay view; explicit scope changes terminate pair rows under grant locks. Creation,
install and bind recheck locked grant/mode/endpoint; never upgrade view/desktop/CLI/code
sessions. Migration7 is nullable/additive, not applied to dev/production here.
AndroidControl1 alone uses both peers' locally created externally negotiated
channels: reliable ID4/ordered/unlimited and motion ID6/unordered/retransmits0.
Never derive authority from received DCEP reliability metadata; old channels stay.
`SYNC_ANDROID_CONTROL_DB_SLOT=approved npm run test:integration` runs all four DB
suites only after slot grant, in fresh loopback sync_test schemas/Redis prefixes.
The former legacy public-truncate integration path is removed. Coordinate native
compiler slots; explicit `SYNC_CONTRACT_SKIP_NATIVE_COMPILERS=1` skips them while held.

## Build Artifact Retention

워크스페이스 루트 [CLAUDE.md 원칙 25](../CLAUDE.md)와 로컬 [.build-artifacts.json](./.build-artifacts.json)을 빌드 산출물 목록의 canonical 기준으로 삼는다. 공용 `$build-artifacts list|build|clean`을 사용하며 기본 동작은 `list`이고, 파일 수정 시각만으로 빌드 성공을 추정하지 않는다.

직전 성공 빌드는 다음 빌드와 산출물 검증이 모두 성공할 때까지 보존하고, 성공 후 같은 그룹에서 대체된 직전 산출물만 삭제한다. 실패하면 직전 성공본을 복구하며 플랫폼·아키텍처·dev/prod·flavor·배포 형식은 서로 보존한다. 소스·assets·DB·사용자 데이터·비밀·dependencies·cache와 실행 중인 runtime 또는 설치된 앱 복사본은 정리 대상이 아니다.
