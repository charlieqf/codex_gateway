# System Status

## MedEvidence Token dashboard and Trial 0 (2026-12-31 Beijing)

At 17:50 R760 deployed Gateway `429fe7b` with schema 57. Billing Admin users can [search by name or phone and export filtered Token usage](../implementation/medevidence-token-dashboard-v1.zh-CN.md). Trial 0 grants 15 million tokens per day for one calendar month. [Release checks and activation API](../archive/operations/medevidence-token-dashboard-2026-12-31.md)

## SMS activation of reserved plans (2026-12-24 Beijing)

At 16:47 R760 deployed Gateway `0473250` with schema 57. Operators can [reserve a livestream card or internal plan by phone](./phone-plan-reservations.zh-CN.md). The period starts on verified signup or account linking. [Release checks](../archive/operations/phone-plan-reservations-2026-12-24.md)

## Plan-first Token accounting (2026-12-23 Beijing)

At 19:48 R760 deployed Gateway `e6405fb` with schema 56. Eligible plans now spend their available capacity before lifetime allowances and additional credits. Desktop can read `token_usage.plan_first` in [the credential response](../consumer-technical-guide.md#desktop-额度展示与扣费顺序). A public request charged 100 tokens to the weekly card and 92 to the gift. [Release verification](../archive/operations/plan-first-2026-12-23.md)

## Current credential token balance (2026-12-23 Beijing)

At 08:21 R760 deployed Gateway `dcd2abc` with schema 56. `GET /gateway/credentials/current` now reports `token_usage.available_tokens` when the spendable balance is known. A public model call reduced the test balance from 500,000 to 499,831 tokens, matching the settled charge. The first attempt rolled back after a packaging permission error. Public health recovered in 19.57 seconds on rollback and 11.34 seconds on the successful cutover. [Release verification](../archive/operations/credential-token-balance-2026-12-23.md)

## Desktop device authorization G3 and G4 (2026-12-22 Beijing)

At 18:58 R760 started Gateway `a911234` with schema 56 and the two-minute model call clock tolerance from `9b1b3fd`. Device enrollment and enforcement remain off. Only Gateway was deployed. All six public model checks passed. Public health recovered 10.31 seconds after the first failed sample. [Release verification](../archive/operations/desktop-g3-g4-2026-12-22.md)

## Desktop device authorization storage G1 (2026-12-15 Beijing)

At 08:36 R760 started Gateway `69d8921`. Schema 53 added two empty device tables. G1 leaves existing login and model traffic unchanged. No account is enrolled and device limits are off.

The six public model checks passed. Public probes recovered 9.19 seconds after the first failure. SQLite quick and foreign-key checks passed. All three Research containers retained their IDs. [Release evidence](../archive/operations/desktop-device-g1-release-2026-12-15.json) · [G1 and G2 scope](../implementation/medevidence-desktop-device-limits-gateway-plan-2026-12-15.zh-CN.md)

## MedCode model IDs and legacy Desktop compatibility (2026-12-15 Beijing)

At 04:50 Beijing R760 deployed Gateway `c9150fd`. The four renamed IDs are `medcode`, `medcode-d`, `medcode-flash` and `medcode-local`. The corresponding `goldencode` IDs remain callable. Versioned Desktop clients receive legacy IDs until they send `X-MedCode-Model-Ids: medcode`. The API origin, provider routes, `medcode-m` and `medcode-x` are unchanged.

All 440 active credential grants matched the backup after ID translation. All 433 Desktop and legacy code users retained all six models. Ten public requests succeeded and settled under canonical IDs. Schema 52 passed SQLite integrity and foreign-key checks. Public probes recovered 10.2 seconds after the first failure. [Production verification](../archive/operations/medcode-ids-release-2026-12-15.json) · [Client migration](../outbox/medcode-ids-client-handoff-2026-12-15.zh-CN.md)

## MedCode X on Tencent (2026-12-15 Beijing)

At 04:09 R760 deployed Gateway `8015bdb`. All 433 distinct users with active Desktop or legacy code credentials had access to `medcode-x`. The existing models kept their routes. Tencent lists `deepseek/deepseek-flash` as DeepSeek V4.1 Flash 1214 at release time. This is a rolling alias.

Eight public text, image and tool requests succeeded in one Tencent attempt each. Two unsupported efforts returned HTTP 400. Public health recovered 9.17 seconds after the first failed sample. Schema 51 passed SQLite integrity and foreign-key checks. [Production verification](../archive/operations/medcode-x-release-2026-12-15.json) · [Desktop integration guide](../outbox/medcode-x-client-handoff-2026-12-15.zh-CN.md)

## MedCode M and GLM-5.3 three-provider routing (2026-12-10 Beijing)

At 19:20 R760 deployed Gateway `745e3dc`. All 423 active desktop and legacy desktop credentials have access to `medcode-m`. Public requests confirmed Tencent MiniMax M4 text, image and tool support, five reasoning levels and the default of `max`. Three GLM-5.3 sessions each succeeded on their selected provider in one upstream attempt, covering Tencent, TianKuan and TokenSwitch. [Production verification](../archive/operations/medcode-m-release-2026-12-10.json)

The first cutover rolled back when the synthetic desktop request omitted its client version. The corrected probe used Desktop beta.197. After the successful cutover, external health returned ready twice. SQLite schema 50 passed its integrity and foreign-key checks. [Desktop integration guide](../outbox/medcode-m-client-handoff-2026-12-10.zh-CN.md)

## Consecutive paid renewals (2026-12-10 Beijing)

At 07:08 R760 deployed Gateway `fa97e57`. A public Billing smoke scheduled two successive monthly renewals. The current credential reported zero, one and two future paid periods while current usage stayed at 134 tokens. Replaying the second order preserved the count. Refunding that period reduced it to one. After rebooking, the first scheduled period activated at its actual start time and one period remained. The synthetic subject was disabled and its revoked credential returned HTTP 401. [Public request IDs and release evidence](../archive/operations/paid-renewal-release-2026-12-10.json)

Public health recovered 9.24 seconds after the first 503 sample. Two consecutive external probes returned ready. Gateway reported zero restarts, the other three Compose containers retained their IDs and schema 49 passed the SQLite integrity and foreign-key checks.

## Chat request timeouts (2026-12-07 Beijing)

At 19:20 R760 applied a configuration change to Gateway revision `36254e8` after 30 seconds with zero active requests and background tasks. The Gateway and local OpenAI adapter now use a 1,800,000 ms timeout. The effective chat budget is 30 minutes for `goldencode`, `goldencode-d`, `goldencode-flash` and `goldencode-local`. A shorter caller deadline still takes precedence.

Checks inside the running container covered all seven model/runtime combinations. A simulated clock verified that a Flash request could pass 10 and 15 minutes and expire at 30 minutes. Client cancellation and a shorter explicit deadline also passed. Two external health probes returned ready, the Gateway had zero restarts and the other Compose services retained their container IDs.

## Wanyi ranking export departments (2026-12-04 Beijing)

At 17:31 R760 deployed Gateway `36254e8` after both active requests and background work reached zero. Two public ready probes passed, the Gateway had zero restarts, and the other Compose services retained their container IDs. Schema 49 passed the SQLite quick check and foreign-key check.

The public [ranking export](./wanyi-token-ranking.zh-CN.md) returned both the December 3 and November 23–29 worksheets with departments in column H. All 82 name and department pairs on each sheet matched the authoritative workbook, and the Token, session and model-call totals matched the member rows.

## MedEvidence shop signup dashboard (2026-12-04 Beijing)

At 07:04 R760 deployed Gateway `d7b1047`. The [shop trial dashboard](https://goldencode.instmarket.com.au:1443/gateway/admin/billing/v1/trial-orders-ui) shows distinct first-time shop signups, their current account state and linked order history, with separate channel totals and order filters. The [merchant integration guide](../outbox/medevidence-shop-trial-api.zh-CN.md) documents registration, query, retries and activation.

A live Chrome session authenticated with an independently issued Billing Admin credential and matched all six displayed totals and the user list count to the API. Anonymous data requests returned 401. Order filtering, mobile layout, page reload and logout passed. The public checks created no orders. The deployed image also passed isolated activation and paid-upgrade attribution checks. Public readiness passed twice, the Gateway had zero restarts, and schema 49 passed integrity and foreign-key checks.

## MedEvidence shop trial orders (2026-12-04 Beijing)

At 06:27 R760 deployed Gateway `e23deb2`. A verified backup migrated from schema 47 to 49 in rehearsal. The live database passed `quick_check` and had zero foreign-key violations. Both R760 and an external client received two consecutive public ready responses. The Gateway had zero restarts and the other Compose containers retained their IDs.

Twelve public requests covered all three durations, authenticated registration and query, missing authentication, invalid terms, replay, changed parameters, pagination and counts. All three synthetic orders stayed pending with no account or entitlement and were removed after verification. Registration request `req-9cfe09e2-ed37-4a95-b274-8f4813485e38` and filtered query `req-a1d26189-1e65-42fc-ad1a-30c1eed3baef` identify the smoke run.

The deployed image passed an isolated signup and upgrade exercise with a simulated identity callback and upstream. The signup granted only the ordered trial, enforced the daily cap, and retained the subject, client key and order attribution after a monthly purchase. The local regression run passed 203 tests. Real SMS delivery and MedEvidence client SMS login remain unverified. [Billing integration guide](../medevidence-billing-integration-guide.external.zh-CN.md)

## Wanyi usage reader (2026-12-01 Beijing)

R760 Gateway `ded8d51` serves the Wanyi ranking export with a scoped read-only credential. The public endpoint returned both November worksheets, rejected anonymous exports with HTTP 401, and denied the reader access to global usage, plans, account issuance, subject creation and entitlement changes with HTTP 403.

## Wanyi Token ranking export (2026-12-01 Beijing)

At 12:26 R760 deployed Gateway `d6cb271` after in-flight requests and work reached zero. The Billing Admin usage and issuance pages link to the [ranking export](./wanyi-token-ranking.zh-CN.md). Both links and two consecutive public ready probes passed. An anonymous export returned HTTP 401. An authenticated export returned HTTP 200, and both November worksheets matched the verified 164 member-period rows and six totals. SQLite remained at schema 47 with quick_check OK and zero foreign-key violations.

## GoldenCode Flash dual-provider routing restored (2026-11-26 Beijing)

At 09:44 and 09:46 Tencent returned HTTP 402 (401008) for Flash image analysis. A direct text probe also received 402 for Flash while Tencent GLM-5.3 text returned 200. The image pool temporarily used TianKuan alone at 09:57. After the operator reported enabling postpaid billing, Tencent Flash passed direct text and image probes at 09:58.

At 10:12 R760 restored the original Flash vision pool at zero in-flight requests and work. Public tests of text and image analysis on both Tencent and TianKuan all returned HTTP 200 with correct answers in one upstream attempt each. Tencent image request: `req-95476178-e98c-41c6-9277-beb14a81332c`. TianKuan history-image request: `req-a9689baf-b8d9-43b2-aa3a-467d66a5208e`. Replacement health probes observed 502/503 and reached ready 6.27 seconds after the first failed sample. The temporary credential was revoked.

## Qwen default image generation restored (2026-11-26 Beijing)

At 04:31 Beijing R760 removed the temporary Grok text-to-image override and recreated the Gateway at the existing image revision `372872c` after observing zero in-flight requests and work. The Star 35B vLLM process had stopped and GPU 0 had 47,920 MiB free before the preflight. A direct medium-quality Qwen generation passed in 57.109 seconds.

Public request `req-6923d711-ca73-474a-aa88-a9aa54524e5b` used `medcode-image-default` with quality omitted. Gateway recorded `qwen-image / qwen-image-2.1` and returned HTTP 200 with a decoded 1024x1024 JPEG at medium quality (40 steps) in 56.262 seconds. The temporary credential returned 401 after revocation. Health probes observed 502/503 during replacement and returned to ready 6.30 seconds after the first failed probe.

## Image generation and model call timestamps (2026-11-25 Beijing)

R760 deployed Gateway `372872c` at 15:58 Beijing after observing zero in-flight requests and work. Standard text-to-image requests for `medcode-image-default` use `grok-imagine-image-2.0` with `quality=medium`. Reference-image edits and `1536x512` banners use Qwen. To restore standard generation to the configured Qwen primary, remove `MEDCODE_IMAGE_TEXT_ROUTE` from the Gateway service environment and recreate the Gateway through the release procedure.

A public generation returned a decoded 1024?1024 JPEG in 32.744 seconds. Public timestamp probes confirmed distinct errors for new out-of-window calls and expired receipts. Health probes observed 502/503 during replacement and recovered in 6.78 seconds from the first failed sample. [Release evidence and redacted response samples](../archive/operations/grok-medium-timestamp-release-2026-11-25.json).

## Doctor Research public Gateway cutover (2026-11-24 Beijing)

At 09:30 Beijing the R760 Research Worker moved to the public `goldencode`
pool with independent service accounting. Live calls succeeded on Tencent and
TianKuan. An end-to-end acceptance run produced four downloadable artifacts.
Two retries of the original incident input received successful responses on
all 16 model calls but produced no artifacts. The Research Worker rejected
the brief for JSON structure and source passage citation errors.
At 09:54 Beijing Worker revision `019b5cb` restored publication reads when
the model appends simulated results or an early draft to its read request.
At 09:56 the original incident input succeeded. The Worker read five PubMed
records, and the four artifacts passed authenticated download and digest checks.
At 11:27 Beijing Worker revision `35b0680` addressed a second failure: the
editor introduced unsupported fact categories. Both editorial instructions
and validation feedback now use the same category list as the validator.
The original client reference and input succeeded on replay at 11:29:59.
All four artifacts passed authenticated download and digest checks.
See the [Doctor Research production runbook](../research/doctor-research/production-runbook.md).

## GoldenCode Flash dual-provider release (2026-11-24 Beijing)

At 07:43 Beijing R760 deployed `6a71c661712c2270afd17432680832f8028bdcb1`.
`goldencode-flash` routes text and images to Tencent `glm-5.3-flash` and
TianKuan `official/glm-5.3-flash` with equal-weight session affinity. Each
provider passed four public calls covering text, screenshot recognition, a
native tool call and continuation after its result. All eight reservations
settled and the synthetic credential was revoked. Public health probes recorded
502/503 samples spanning 5.76 seconds during replacement and then returned ready.
The container was healthy with zero restarts. See the
[release receipt](../archive/operations/goldencode-flash-release-2026-11-24.json).

For a recent 12/24-hour service check, use the fixed
[read-only review command](./gateway-service-review.zh-CN.md).

## Subtitle admission fix (2026-11-21 Beijing)

R760 started Gateway `88b4b3ada555707d3693fd40cab75f2dc11cf216` at 17:27:35 Beijing.
A public synthetic transcription returned 202 and reached SUCCEEDED. After the client
sent a complete cleanup request and disconnected, Nginx recorded 499. With the
replacement cleanup still running, resubmitting the same audio returned 200 and
reused the completed transcription. The replacement cleanup also returned 200.
Two earlier `goldencode` cleanup probes returned 503. A later public check returned 200.

At 17:32 Beijing the affected account had an active entitlement and a valid credential.
The original task still had no stored transcription. The access log contained only
test subtitle traffic since cutover. The Gateway was ready with zero restarts.
See the [release verification](../archive/operations/subtitle-admission-release-2026-11-21.json).

## Model call recovery deployment verification (2026-11-21 Beijing)

Gateway `9db3fb7dabd96aba7d8ed3ac8ec8b9d1cccdf0a1` started at 2026-11-20 21:27:52 UTC.
Public verification finished at 21:31:47 UTC. Admitted Chat Completions with a call ID
continue within the original deadline after disconnect. Desktop can recover the original JSON or SSE
through the receipt. Explicit stop uses the authenticated `POST /gateway/model-calls/:id/cancel` endpoint.

All 16 distinct public scenarios passed. The beta.165 receipt reader recovered both pre-header
disconnects with one model POST and one upstream attempt each. Mid-stream recovery preserved all
31,161 bytes including the 665-byte observed prefix. Native tool-call recovery preserved the
arguments and the next model step consumed the synthetic result. Stops, deadlines, legacy disconnect,
isolation, replay and Chat/Responses text and vision regressions passed.

The clean Linux build passed 203 focused tests and the isolated candidate passed 20 preflight checks.
Public health sampling observed approximately 5.72 seconds of 502/503 during replacement.
Final checks found zero restarts, zero pending probe reservations and zero foreign-key violations.
The three other Compose containers and runtime configuration were preserved.
See the [release receipt](../archive/operations/model-call-recovery-release-2026-11-21.json).

## Latest Vision Configuration Verification (2026-11-17)

At 2026-11-17T10:08:01Z (18:08 Beijing), `goldencode` vision was verified on
Tencent/TianKuan dual-provider pools. Only its existing TianKuan member's
`enabled` flag changed from false to true. The running image and revision
`bb2b842f06330b6959c26be0f82a061f125e889d`, current/previous links, model mappings,
200,000 vision context and 128,000 output ceiling were preserved. `goldencode`
text remains Tencent/TianKuan/TokenSwitch; `goldencode-d` text and vision remain
Tencent/TianKuan. This supersedes the earlier Tencent-only `goldencode` vision
state recorded below.

The exact image and candidate configuration passed eight real image calls and
two isolated bidirectional 429 failovers. Six public image checks then passed
across both providers, consecutive tool calls and Responses streaming, using
high reasoning and a 64,000 output budget. Probe usage finalized with no pending
reservations or new production accounts. These checks establish current routing
and budget acceptance, not maximum-length generation or immunity to provider TPM
limits. Users can continue the original conversation on `goldencode`.

After two idle waits expired without mutation, the cutover satisfied the user's
five-second natural-idle requirement and retained the 30-second drain timeout.
Both active counters were zero before recreation. Public sampling recorded about
5.256 seconds of 502/503, followed by readiness. At 10:09:07Z, public health was
ready/not draining, restarts/OOM were zero, and no temporary preflight containers
remained. Other Compose services were preserved. Observed application warnings
were existing tool-loop shadow notices, which do not alter requests.

See the [configuration receipt](../archive/operations/goldencode-vision-dual-2026-11-17.json).
Protected config recovery: `/opt/codex-gateway-r760/backups/goldencode-vision-dual-20261117T0930Z`.

## Previous Gateway Deployment Verification (2026-11-17)

Gateway `bb2b842f06330b6959c26be0f82a061f125e889d` started at
2026-11-17T07:23:53.410Z and passed public verification at 07:25:39Z.
The release prevents successful requests admitted before a newer failure from
clearing its cooldown. Rate-limit errors use the effective cooldown, retain
known upstream origin during cooldown rejection, and flush error headers for
stream requests that fail before response headers are committed.

The committed Linux image passed 213 targeted tests. Isolated preflight passed
16 real text/vision calls and four injected 429 failovers in both directions.
All 12 public checks passed across Tencent/TianKuan, text/vision, consecutive
tool calls and Responses streaming, with high reasoning and a 64,000 output
budget. All probe reservations finalized; no production test accounts were
created. Existing goldencode-d text and vision dual-provider configuration,
128,000 output ceiling, every runtime environment variable, ports and the three
other Compose containers were preserved. The prior release remains the rollback.

The user shortened only this deployment's natural-idle window to five seconds.
The earlier 30-second wait was cancelled before mutation and admission verified
open. The replacement required both active request/work counters to reach zero
and retained the 30-second drain timeout. Public sampling recorded about 5.718
seconds of 502/503 during replacement, followed by two consecutive ready checks.
Gateway was healthy/not draining with zero restarts/OOM. Schema 46, SQLite quick
check and foreign keys passed. A first probe setup failure (root lacked database
access under dropped capabilities) sent no requests; service-user probes passed.
Logs included an unrelated TokenSwitch monthly-quota 402 with Tencent failover
and existing tool-loop shadow warnings; no public probe failed.

See the [release receipt](../archive/operations/cooldown-release-2026-11-17.json)
and [client error contract](../implementation/gateway-rate-limit-error-contract-2026-07-15.zh-CN.md).
Protected recovery state: `/opt/codex-gateway-r760/backups/release-bb2b842f0633`.

## Previous Gateway Deployment / Configuration Verification

Gateway `b155a473d0cd7c5ad0e0051999d89e7fd049dd4a` was deployed at
2026-11-17T04:13:41.858506Z and publicly verified at 04:20:16.782052Z.
The temporary policy enables only Tencent for `goldencode-d` text and both
cloud vision routes (`goldencode`, `goldencode-d`), using
`deepseek-v4.1-flash-1017`. Vision now supports Tencent/TianKuan pools, with
TianKuan disabled in those vision pools. Initial routing and eligible provider retries
respect enabled members; the existing opt-in vision recovery v1 two-call budget
is shared with tool repair. DeepSeek text context remains 1,024,000, vision
context remains 200,000, and maximum output remains 128,000. Other text model
routes and account policies were preserved.

The committed candidate passed 181 focused TypeScript tests, 10 configuration
helper tests, the build and a schema-46 backup rehearsal. Its 25 real preflight
calls and six injected failure/repair checks passed. Three additional isolated
vision recovery v1 failure/repair checks on the deployed image also passed,
without calling TianKuan. All 25 public checks passed with high reasoning and
64,000 output budget: eight consecutive text tool rounds, Responses streaming,
both APIs and stream modes for both cloud vision models, and eight consecutive
image tool rounds with history. Every probe reservation finalized consistently
with the request ledger; no temporary production accounts were created.
The first public image probe omitted the recovery-v1 header while asserting
opt-in attempt metadata. That image request succeeded; the corrected image
checks passed, and the nine already-passed text checks were reused.
These probes did not reproduce Tencent's earlier output-parameter errors;
they do not prove maximum-length generation or broad model accuracy.

The sixth release attempt found the required continuous 30-second natural-idle
window after five 900-second waits expired without changing production.
Admission remained open during all waits. Public sampling observed about
5.20 seconds of 503/502 during cutover, then recovered. Gateway is healthy,
not draining, with zero restarts/OOM and no application warning/error events at verification.
Schema 46, quick check and foreign keys passed during cutover; ports,
18 protected files and three other Compose services were preserved. Current
points to `b155a47`; previous is `671f630`. Post-cutover scoped request records
contained zero TianKuan attempts. See the [release receipt](../archive/operations/tencent-only-text-vision-release-2026-11-17.json).
Protected recovery state remains at `/opt/codex-gateway-r760/backups/release-b155a473d0cd`.

## Previous Gateway Deployment Verification (2026-11-15)

Gateway `671f6309327104b3f8fcf930745705653a1c135b` is live as of
2026-11-15T07:40:46.947317+00:00 and verified at 2026-11-15T07:44:07.565884+00:00.
The final requested design upgrades existing `goldencode-d` text context to
1,024,000 tokens and removes the unused `goldencode-d-long` model. Maximum
generation stays 128,000; Tencent/TianKuan text routes remain pinned to 1017.
Existing vision retains its 200,000 context and 128,000 output limits. Standard
Desktop issuance returns the original three IDs; migration 46 removed only the
retired ID from 383 credentials, including the internal service key. No credential
still contains it. Account quotas, plans, balances, image routes and existing
tool/recovery policies are unchanged. No client code or client release changed.

The 67 focused checks, incremental build and schema-46 rehearsal passed. The
rehearsal compared all 1,198 credentials and preserved 61 plans/1,118 entitlements.
The exact candidate accepted 889,203 input tokens on each provider with 128,000
generation budget; public calls accepted 358,196 on each. All nine public
generation/tool/stream/image checks passed, and both APIs reject the retired ID
(Chat 404 model_not_found; Responses 400 invalid_request). The first smoke assumed
one tool call but received two valid parallel calls; the probe was corrected to
return all tool results, with no production change. Both smoke accounts were
cleaned, reservations finalized and revoked credentials returned public 401.
These checks do not prove maximum-length generation or real extraction accuracy.
Gateway is healthy with no restarts/OOM or warning/error logs at verification.
Schema 46, quick check and foreign keys passed. Ports, 18 protected files and
three other Compose services were preserved. The natural-idle/drain procedure
was retained; public sampling observed about 29.59 seconds of 502/503 interruption.
See the [release receipt](../archive/operations/deepseek-context-upgrade-release-2026-11-15.json)
and [replacement client handoff](../outbox/medevidence-deepseek-context-upgrade-2026-11-15.zh-CN.txt).

## Historical Verification Records

Gateway `832e0ea8a5df86355ec6e3e900a4f6d85e89cd41` is live as of
2026-11-15T07:02:45.391896+00:00 and verified at 2026-11-15T07:04:05.824513+00:00.
Both `goldencode-d` and `goldencode-d-long` text pools now pin Tencent and
TianKuan to `deepseek-v4.1-flash-1017`. Long requests use the existing HRW
session affinity and now participate in the existing eligible request failover.
The long model retains 1,024,000 total context, 128,000 maximum generation and
the 30-minute deadline, with no vision route. Existing image routes and old
model limits remain unchanged. The earlier `921f6da` deployment upgraded 380
unrevoked standard Desktop/legacy credentials and future standard issuance;
custom/service allowlists and all account quotas remain unchanged. No eligible
old three-model credential remains. No Desktop source or client release changed.

The 32 focused failover tests and incremental build passed. The exact candidate,
with production failover enabled, processed 889,203 input tokens on each provider
with a requested 128,000 generation budget and recovered both document anchors.
An initial 1,024-token synthetic tool budget exhausted once on TianKuan; protocol
checks passed with 4,096, and the final candidate passed all checks. This is not
proof of maximum-length generation, exhaustive boundaries or extraction accuracy.
All eight public provider/tool/stream checks passed with finalized usage. Synthetic
credentials were revoked, subjects disabled, entitlements cancelled, plans deprecated
and no reservations left pending. Schema 45, quick check and foreign keys passed.
Gateway is healthy with zero restarts/OOM and no application warning/error events at verification.
Ports, 18 protected files and three other Compose services were preserved. The
30-second natural-idle/drain gate was used; public sampling observed approximately
30.63 seconds of interruption (502/503) before recovery. See the
[pool release receipt](../archive/operations/deepseek-1017-pool-release-2026-11-15.json),
[Desktop permission receipt](../archive/operations/desktop-long-release-2026-11-15.json)
and [client handoff](../outbox/medevidence-deepseek-long-handoff-2026-11-15.zh-CN.txt).

Gateway `cdcba7045c67ade0a665e433528dc4f8c539294e` is live as of
2026-11-15T06:12:45.231565+00:00 and verified at 2026-11-15T06:17:29.034364+00:00.
`goldencode-d-long` is available for text through Chat Completions and Responses,
fixed to Tencent `deepseek-v4.1-flash-1017`, with 1,024,000 total context,
128,000 maximum generation tokens and a 30-minute request deadline. It has no
vision route. All three existing model entries, defaults and terminal handling
are unchanged. The existing internal service credential gained only this model
in its allowlist through the guarded control operation; rate/token policy stayed
unchanged. No Desktop source, model picker or release was changed.
Focused tests: 34 passed; incremental build passed. An isolated candidate call
processed 538,203 input tokens, and the public HTTPS call processed 358,196 with
a requested 128,000 generation budget, returning both synthetic document anchors.
This verifies ingestion/routing, not arbitrary document extraction accuracy or
the full 1,024,000-token boundary. New-model Chat/Responses and both old cloud
models passed public calls. Gateway is healthy with zero restarts/OOM and no
warning/error logs at verification. Schema 44 and integrity/FKs passed; ports,
18 protected files and three other Compose services were preserved. The standard
30-second natural-idle gate and drain ran before replacement; exact public
interruption duration was not measured. No temporary production accounts were
created. See the [release receipt](../archive/operations/deepseek-long-release-2026-11-15.json).

Gateway `c4cdff393ad9864296243b1f33891840151934c5` is live as of
2026-11-13T13:23:41.610824+00:00 and verified at 2026-11-13T13:25:20.599065+00:00.
Desktop support reporting is available at `POST /gateway/client-events/support`,
with phone access-token or anonymous submission, immutable ownership/ACKs,
bounded diagnostic files and authenticated management at
`/gateway/admin/client-support`. The existing client-events DB advanced to schema 5;
Gateway DB schema remains 44. Summary retention is 30 days and diagnostic retention
is 7 days. No model call or model quota is used by support submission.
Local and clean-image verification each passed 2,557 tests (four skipped).
All 15 public support API checks passed; test reports, phone association and active
credentials were cleaned up. The committed smoke script is `1373d63`; application,
package and deployment code are identical to the deployed `c4cdff3` revision.
Both databases passed integrity/FK checks. Environment, ports, 19 protected files
and 16 other containers are unchanged; Gateway has zero restarts/OOM and no
warning/error logs at verification. Controlled drain reached zero active requests;
the observed public interruption was 20.517956 seconds (502/503), with no forced
request termination. No Desktop release or installed-client E2E is claimed.
See the [release receipt](../archive/operations/desktop-support-reporting-release-2026-11-13.json),
[client contract](../coordination/desktop-support-reporting-v1-contract.zh-CN.txt)
and [operations notes](./desktop-support-reporting-v1.txt).

Gateway `ad6c6be2639197709bef67f65913b27ba80bc463` was live as of
2026-11-13T10:09:13.925613+00:00 and verified at 2026-11-13T10:10:50.932315+00:00.
Simulated tool transcripts are now rejected instead of succeeding as plain text.
The existing bounded correction permits one additional provider call; it must
return native structured tool calls. Repeated text fails with
`tool_call_validation_failed` / `text_tool_protocol`. Explicit protocol examples
and the existing schema-validated standalone JSON compatibility remain supported.
Clean-image tests: 2,539 passed, four skipped. All 25 isolated checks of the
deployed image and 16 public model/tool/stream/receipt checks passed. Synthetic
credentials were revoked, the subject disabled, reservations settled and the
temporary smoke script removed. Both databases passed; the environment, ports,
22 protected files and 17 other containers are unchanged.
Natural-idle attempts were cancelled without replacement. One subsequent drain
timed out and resumed admission, with 61.34901 seconds of observed public
interruption. The successful attempt waited for zero active requests before
draining and replacing Gateway; its observed interruption was 18.442502 seconds.
No in-flight request was forcibly terminated. Gateway is ready with zero
restarts/OOM. Four existing tool-loop shadow warnings reported no request
mutation; no error logs appeared at verification. No Desktop release was made.
See the [release receipt](../archive/operations/native-tool-transcript-release-2026-11-13.json).

The following records describe the state at their stated dates. A previous
record saying "live" is not a claim about the current Gateway revision, routing,
quota or health. Preserve these records as evidence; use current read-only checks
and the relevant maintained runbook for operational decisions.

Gateway `eb0a5d5062ed44cd474aa281462fbe23bb0f3c28` was live as of
2026-11-13T08:47:10.520090+00:00 and verified at 2026-11-13T08:48:33.377558+00:00.
Upstream `sensitive` and `content_filter` now terminate as
`content_policy_violation`, with automatic retry, empty-response repair and
provider switching disabled. Both APIs and streaming forms retain the request
ID, original finish reason and allowlisted filter-stage facts. Missing or
incomplete upstream diagnostics remain unknown; filtered text/tool calls are
suppressed from the marked frame onward. Previously delivered text cannot be recalled.
Clean-image tests: 2,505 passed, four skipped. All 20 isolated checks of the
deployed image and 14 public model/tool/stream/receipt checks passed. Filtering
faults were injected without network or production state; the original filtered
user prompt was not replayed. Synthetic credentials were revoked, the subject
disabled and reservations settled. Both databases passed; the environment,
ports, 22 protected files and 17 other containers are unchanged.
Natural idle reached 45.305 seconds; observed cutover interruption was 20.526557
seconds. Gateway is ready with zero restarts/OOM. Two existing tool-loop shadow
warnings reported no request mutation; no error logs appeared at verification.
No Desktop release was made. See the [release receipt](../archive/operations/content-filter-release-2026-11-13.json).

Gateway `ec921e16f0a11ce48cccdd9dfbe989fceffb4a70` was live as of
2026-11-13T00:22:23.514830+00:00 and verified at 2026-11-13T00:23:31.577824+00:00.
Tencent COS in Shanghai is enabled for image uploads carrying the COS capability
header; older clients retain R2 uploads and va1 asset access. Both asset formats
support authenticated completion, renewal and deletion. This release also commits
the daily Token reset command and existing quota-maintenance helpers.
Clean-image tests: 2,437 passed, four skipped. Local focused tests: 166 passed;
50 Node ops tests and 19 Python control tests passed. All 28 isolated COS checks,
28 public checks and 16 installed screenshot-recovery checks passed. Five public
TianKuan image calls, covering both cloud models and API/stream forms, returned
the expected synthetic digits in one attempt each with settled usage.
COS/R2 objects were deleted and both synthetic accounts/credentials disabled
or revoked. Both databases passed. Only two COS env keys and the read-only COS
secret mount were added; existing model routes and ports are unchanged.
21 protected files and 16 other containers passed verification. Natural idle
reached 45.907 seconds; observed cutover interruption was 21.543337 seconds.
Gateway is ready with zero restarts/OOM and no application warning/error events at verification.
Only main and the primary development worktree exist. No Desktop release was made.
See the [release receipt](../archive/operations/gateway-cos-release-2026-11-13.json).

Gateway `0c45726ff69f620b86482d9bb9adaa7dff3e9cd8` was live as of
2026-11-12T10:25:28.610902+00:00 and verified at 2026-11-12T10:32:41.892095+00:00.
Tencent GLM-5.3 screenshot batches can recover one missing outer object brace
in non-final calls; the entire batch must still pass the client tool schema.
The fix needs no client upgrade and adds no provider call. Code review removed
a redundant parse and tightened UTF-8 size, call-count and atomicity coverage.
Clean-image tests: 2,414 passed, four skipped; 128 focused tests and six captured
SSE replays passed. All 16 installed-code checks and five Tencent public checks
passed. Chat Completions and Responses, streaming and non-streaming, each
delivered four valid calls in one provider attempt with recovery recorded;
the single-call control succeeded without recovery. Both synthetic subjects
are disabled, credentials revoked and reservations settled. Both databases
passed; production environment, 21 protected files and 16 other containers
are unchanged. Gateway is ready with zero restarts/OOM; observed cutover
interruption was 17.452245 seconds. Desktop screenshot execution and
the original user's PDF completion were not part of this parameter smoke test.
See the [release receipt](../archive/operations/tencent-screenshot-recovery-release-2026-11-12.json).

Gateway `a0eb9a4622f3c421713510fa11701b1e8a89b054` is live as of
2026-11-10T04:16:05.573890+00:00 and verified at 2026-11-10T04:18:16.236411+00:00.
Medical subtitle cleanup accepts both medical-interview-1 and medical-interview-2
and uses the refined filler, punctuation and clinical-preservation rules.
Clean-image tests: 2,380 passed, four skipped. All 11 isolated checks and 11 public
checks passed; each model/version pair completed real cleanup without repair.
Temporary credentials were revoked and test jobs removed. Both databases passed;
21 protected files, 16 other containers and the production environment are unchanged.
Gateway is ready with zero restarts/OOM; observed cutover interruption was
15.418686 seconds. AI subtitle content still requires review;
this release does not claim acceptance of all prior screenshot issues.
See the [release receipt](../archive/operations/medical-subtitles-rules-release-2026-11-10.json).

Gateway `39c2f6d563157627f2ece54ed43b95f794c35f7b` is live as of
2026-11-09 23:31:54 UTC; final verification completed at 23:34:22 UTC.
Tool JSON repair now identifies the failed call among same-name calls. Stream
errors retain safe request IDs and durable classification facts; unambiguous
image-download timeouts can use the existing bounded recovery policy.
Clean-image tests: 2,379 passed, four skipped. All 22 isolated installed-code
checks, 16 public model checks and two public missing-image checks passed.
The missing-image checks persisted download HTTP 404 and upstream request IDs,
with one attempt each. Natural idle reached 42.267 seconds; public probes
observed a 16.405-second cutover interruption. Both databases and backup restore
rehearsal passed. Production environment, 21 protected files and 15 other
containers are unchanged. Gateway is ready with zero restarts/OOM; synthetic
credentials were revoked, subjects disabled and reservations finalized.
See the [release receipt](../archive/operations/gateway-vision-tool-release-2026-11-10.zh-CN.md).

Gateway `f675af21d29f3c5d4c25a85e3a236a0ac9c72b37` is live as of
2026-11-09 15:05:33.622734 UTC. Medical-interview subtitle cleaning retains the
selected `goldencode` / `goldencode-d`, explicitly uses low reasoning and native
JSON output, and preserves Desktop's content validation and one bounded repair.
Clean-image tests: 2,342 passed, four skipped. Both actual models passed a
16-unit candidate batch with the real Desktop validator. Public verification
passed for both models; GoldenCode-D exercised one successful content repair.
Natural idle was 41.256 seconds; public interruption was 14.352 seconds. Two
database checks and restore rehearsal passed. Environment values, 23 protected
files and five other containers are unchanged; health is ready, with zero
restarts/OOM and anonymous subtitle requests rejected. Windows test package v6
completed fresh 50-second GoldenCode-D and 237.935-second GoldenCode flows,
including conversation edits, reopen/review, burn-in and full media verification.
Both latest comparisons reopened successfully. Temporary candidate
environment files have been removed; production credentials and rollback
backups are retained. See the [release receipt](../archive/operations/medical-subtitles-release-2026-11-09.zh-CN.md).

Gateway `ee41ee2579766d9dcb3d780a3485d03445cc83c6` is live as of
2026-11-09 12:31:35 UTC. Authenticated medical-interview subtitle routes now
provide ASR and bounded cleaning using the selected `goldencode` or `goldencode-d`.
Clean-image tests: 2,341 passed, four skipped; real ASR and both cleaning models
passed isolated preflight and Desktop subtitle validation. Two database checks,
restore rehearsal, 21 protected files and five other containers passed.
Public cutover interruption was 14.352 seconds; subsequent readiness and anonymous
subtitle rejection passed with zero Gateway restarts/OOM. Installed client dialogue
acceptance remains in progress. See the
[release receipt](../archive/operations/medical-subtitles-release-2026-11-09.zh-CN.md).

Gateway `ac35987b61bfc0e66c74d3fa6fb256e6302cb148` is live as of
2026-11-06 10:08:32 UTC; verification completed at 10:12:47 UTC.
Upstream 413 errors now retain request-body-limit metadata and stop automatic
replay across JSON and SSE. Unknown upstream byte limits remain null; existing
local image and token-limit contracts are preserved. Clean-image tests: 2,332
passed, four skipped. Sixteen real public model checks, four public local-limit
checks and 20 isolated checks of the deployed image passed. The upstream 413
faults were injected in isolation, not induced with oversized production calls.
Natural idle reached 41.771 seconds against the 30-second gate; public probes
observed a 16.312-second cutover interruption. Both databases, synthetic cleanup,
20 protected files and four other containers passed verification. Production
environment is unchanged; Gateway is healthy with zero restarts/OOM.
See the [release receipt](../archive/operations/upstream-413-release-2026-11-06.json) and
[client contract](../outbox/gateway-upstream-413-contract-2026-11-06.zh-CN.md).

Gateway `e4b98f36a35d8a9b9057d45f01074c184b0942f6` is live as of
2026-11-05 10:17:14 UTC; verification completed at 10:18:40 UTC.
Both cloud models now send image-understanding requests exclusively to TianKuan
`deepseek-v4.1-flash`. Scoped image fingerprints and per-attempt image counts are
persisted for repeat-image statistics; payload deduplication is not enabled.
Clean-image tests: 2,286 passed, four skipped. All 16 isolated and 16 public checks
passed, including both APIs, streaming, image history, tools, ledger and telemetry.
Synthetic telemetry correctly counted one internal duplicate and 13 cross-request
repeats across 14 image requests. Natural idle reached 41.329 seconds against the
30-second gate; public probes observed a 13.319-second cutover interruption.
Both databases, synthetic cleanup, 20 protected files and four other containers
passed verification. Gateway is healthy with zero restarts/OOM. Earlier seven-segment
OCR mismatches remain a model-quality limitation; historical fingerprints cannot
be backfilled. See the [release receipt](../archive/operations/tiankuan-vision-telemetry-release-2026-11-05.json).

Gateway `749c5086f74919b1abeda9d1357de9145f8e7b0b` is live as of 2026-11-04T21:51:20.715671+00:00, verified at 2026-11-04T21:54:05.540230+00:00.
Qwen image requests now support strict 1536x512 banners, one reference image,
and confirmed 30/40/50-step quality profiles. Two real public image requests,
capability discovery, large invalid-reference rejection and a text control passed.
The natural five-minute model/long-task idle window reached 311.888 seconds;
heartbeat and credential queries were allowed. Clean-image tests: 2,274 passed,
four skipped. Database integrity, synthetic cleanup, 21 protected files and four
other containers passed verification; Gateway is healthy with zero restarts/OOM.
Qwen services, weights and production environment are unchanged. Desktop's
reference-file/edit-latest controls still require a client release.
See the [release receipt](../archive/operations/qwen-image-editing-release-2026-11-05.zh-CN.md).

Gateway `3cb59adcf8a4a45dd05fb6bf8ac582f80d57b58d` is live as of
2026-11-04 20:47:08 UTC (Beijing 2026-11-05 04:47); verified at 20:47:58 UTC.
Tool-schema validation now bounds retained Ajv compiler graphs by whole tool
sets while preserving cross-tool references and validators used by active calls.
The required five-minute natural idle window reached 313.438 seconds with
admission open; heartbeat and credential queries were permitted. Public probes
observed 11.2 seconds from the first non-ready sample to the first recovery.
Clean-image tests: 2,261 passed, four skipped. Installed-code regression checks,
10,000 repeated schema requests under a 64 MiB heap cap, and four real public
Tencent/Tiankuan tool calls passed. Both databases, synthetic cleanup, 21 protected
files and four other containers passed verification. Gateway is healthy with
zero restarts/OOM since replacement; long-duration production memory stability
remains to be observed. Image generation settings and GPU services were unchanged.
See the [release and verification receipt](../archive/operations/ajv-tool-cache-release-2026-11-05.zh-CN.md).

Gateway `6067ea300476be7962841a39f16cbf2580dae825` is live as of
2026-10-31 10:17:35 UTC; online verification passed at 10:20:18 UTC.
Vision requests that lose the upstream connection after reasoning-only output
can now recover within the existing two-call budget and original deadline.
The operator-required natural idle window was 60.210 seconds, with admission
open and zero active requests/work. Public probes observed approximately 22.6
seconds from the first non-ready sample to the first recovered sample.
Clean-image tests: 2,245 passed, four skipped. All 13 installed-code fault
injection checks and six real public model checks passed; both databases,
synthetic cleanup, 21 protected files and four other containers were verified.
At 10:23:59 UTC, two subsequent non-smoke DeepSeek text calls had succeeded,
with no natural vision call yet; Gateway was ready with zero restarts/OOM.
See the [release and verification receipt](../archive/operations/vision-reasoning-reset-release-2026-10-31.zh-CN.md),
including the pre-existing OCR fixture issue and test-process proxy correction.

Gateway `d84f60b898b5bb58831816cd41012034cadf54ce` is live as of
2026-10-29 08:49:50 UTC. Five internal Plans now provide a live daily request
floor of 1,000, covering 253 internal subjects (29 in the supplied workbook,
224 outside it); higher/unlimited credential limits remain intact. Credentials,
entitlement snapshots and Token policies were not rewritten. Clean-image tests:
2235 passed, four skipped. Public credential checks passed for 247 current-key
subjects; the entire internal cohort passed effective-policy checks. Gateway,
both databases, protected settings and the three other containers passed
verification. The required 30-second idle window was retained; non-ready probe
samples spanned about 20.4 seconds. The existing in-memory daily request counters
reset with the deployment restart; Token ledgers were retained. See the
[release and self-review record](../archive/operations/internal-request-floor-release-2026-10-29.zh-CN.md).

Gateway `3b54c9eec0942e0719630153d27e101b7b6f0328` is live as of
2026-10-28 23:53:23 UTC, verified at 23:56:42 UTC. Both cloud models accept
1800000 ms requests and have 1800-second budgets; live receipts confirm the
same deadline. Three cloud adapters use 1800 seconds and container stop grace
is 1870 seconds. Clean-image tests: 2224 passed, four skipped; ten public checks,
database integrity and synthetic cleanup passed. Gateway is healthy with zero
restarts/OOM. Other containers and protected settings are preserved. The required
30-second idle window was used; non-ready samples spanned about 19.4 seconds.
See the [release receipt](../archive/operations/long-reasoning-timeout-release-2026-10-29.zh-CN.md)
and [release latency review](../archive/operations/gateway-release-latency-review-2026-10-29.zh-CN.md).

Gateway `fee6fb0a437ef9c7120fce586e832498020529ec` is live as of
2026-10-28 11:15:00 UTC, verified at 11:21:34 UTC. Active reasoning now disarms the
local first-output cutoff while retaining the original deadline and safe recovery
for actual stream failures. Known usage remains the billing floor across attempts.
Clean-image tests: 2205 passed, four skipped; 12 public checks and 21 isolated
deployed-image checks passed. Gateway is healthy with zero restarts/OOM; database
integrity, synthetic cleanup, protected configuration and other containers passed.
Cutover observed 503/502 samples spanning about 20.4 seconds. A five-second idle
window was used before the operator's preference for 30 seconds was received;
that option was subsequently withdrawn and the 30-second requirement is retained.
See the [release receipt and execution deviation](../archive/operations/native-healthy-reasoning-release-2026-10-28.zh-CN.md).

Gateway `0072aea0cf40a57b09536f9bb35c6ffe0ba6175d` is live as of
2026-10-28 07:59:12 UTC, verified at 08:06:22 UTC. Reasoning-only interrupted native
calls now have bounded recovery within the original deadline and shared call budget.
All 12 public checks and 10 isolated deployed-image stream checks passed; database
integrity, synthetic cleanup, protected configuration and the other three containers
are verified. The rollout caused about four minutes of model/login unavailability
because admission was closed while a long request drained. Service recovered;
50 successful bootstrap calls and four logins were observed by 08:07:46 UTC.
The release tool's idle bypass was removed and drain timeout reduced to 30 seconds
in main without another production restart. See the
[release and outage record](../archive/operations/native-reasoning-recovery-release-2026-10-28.zh-CN.md).

Gateway `1efc613f32bbd2a2068d18e1f7cc0639a44a7d03` is live as of
2026-10-28 03:17:21 UTC, verified at 03:20:29 UTC. Vision adaptation never upgrades
a public tier; missing lower tiers return the full recovery contract, and xAI
defaults no longer depend on the text runtime. The rollout runbook and shared
smoke helpers were exercised: 501 related tests, 11 ops tests, two real candidate
checks and six public checks passed. Production environment and three other
containers are unchanged; Gateway is healthy with zero restarts/OOM, database
integrity/FKs and synthetic cleanup passed. Cutover observed about 52 seconds of
503/502 responses. See the [follow-up receipt](../archive/operations/cloud-vision-followup-2026-10-28.zh-CN.md)
and [complete rollout procedure](./cloud-vision-rollout.md).

Gateway `007f5073428ead3457c7f786b139aa6a4bddedb2` is live as of
2026-10-28 02:47:52 UTC, verified at 02:50:46 UTC. Both cloud models route images
to xAI/grok-4.5 with one public tier policy: default high, none→low, medium→high,
vision max→high; DeepSeek text max remains max. All 497 related tests and nine
operations-script tests passed, followed by two real candidate checks and six
public HTTPS checks. Synthetic credentials were revoked and pending reservations
are zero; both databases passed integrity/FK checks. Gateway is healthy with zero
restarts/OOM; three other containers and ports are unchanged. Cutover observed
about 40 seconds of 503/502 responses. Desktop's local D image restriction still
requires a client release. See the [release and review receipt](../archive/operations/cloud-vision-release-2026-10-28.zh-CN.md).

Research Worker `9db1efa7329287903e09f0d87232d050a2805453` is live as of
2026-10-24 21:13:09 UTC, verified at 21:17:21 UTC. Semantic academic editing
replaces keyword gates; existing call budgets reserve final review and one repair.
Clean Linux: 2093 tests passed / 4 skipped. Eight deployed-worker fault checks
passed; a real public Research task succeeded in 145 seconds, with five Q&A pairs
and four downloaded artifacts verified by size/SHA-256. Synthetic credentials
and artifacts were cleaned, preserving audit records. Worker and public Gateway
are healthy with zero restarts; no Research runs remain active. Public Gateway
stays on `954eb3b`; its current/previous links and three other containers are
unchanged. See the [release receipt](../archive/operations/research-profile-release-2026-10-25.zh-CN.md).

Follow-up on the six Research failures: they cover three distinct inputs, all
later succeeded on resubmission; all 12 replacement artifacts passed size/hash
checks. Exact deployed-code reproduction confirmed academic-keyword false
rejections and unreserved final-review calls. Two final editor responses already
contained approval but failed JSON parsing due to appended material. All 65
underlying model calls completed with `stop`. No application/production changes
were made. See the [six-task investigation](../archive/operations/research-six-failures-investigation-2026-10-24.zh-CN.md).

Read-only 24-hour review through 2026-10-24 06:59:58 UTC: Gateway remains
healthy on `954eb3b`, with no restart/OOM. Of 944 model requests, 920 succeeded,
20 were cancelled, one hit the free allowance, two failed tool schema validation,
and one image request hit a GPU thermal/monitoring safety stop. Separately, one
account's 15 Research tasks had nine successes and six profile-stage failures:
all exhausted six calls with a candidate but no approved draft. Final public
health at 07:17:16 UTC was ready; nine database integrity/FK checks and ledger
reconciliation passed. Paid daily Token caps remain removed. See the
[2026-10-24 review and concrete follow-ups](../archive/operations/gateway-24h-review-2026-10-24.zh-CN.md).

Current Gateway `954eb3bedca6648405fa419d232cdb4a43dbe8fc` is live, deployed
2026-10-23 03:15:27 UTC and verified at 03:19:45 UTC. The public catalog now has
`goldencode` (three GLM-5.3 providers), `goldencode-d` (Tencent DeepSeek V4.1
Flash 1017 and TianKuan 260910), and the retained `goldencode-local`.
Both cloud models expose low/high/max reasoning, default high; switching models
preserves the selected tier. Schema 44 extends standard two-model credentials
without changing custom restrictions, plans, balances or usage. Clean Linux:
2078 passed / 4 skipped; final-image upstream preflight: 11 calls passed;
public HTTPS: 14 real calls passed, including same-session GLM/DeepSeek/GLM,
three receipt replays without duplicate charging and three model-change conflicts.
Healthy, zero restarts, nine database integrity/FK checks passed, smoke account
disabled with revoked credentials and no pending reservations. The controlled
drain/recreate window lasted about 58 seconds and recorded 17 HTTP 503 and three
HTTP 502 responses, including health probes. Ports, 20 other protected files and
three other containers were preserved. See the
[DeepSeek release receipt](../archive/operations/goldencode-d-release-2026-10-23.zh-CN.md) and
[client model-switching guide](../outbox/goldencode-model-switching-client-guide-2026-10-23.zh-CN.md).

Gateway `25e021f79fb07c28e40ae9be7cd728573788a064` was deployed
2026-10-22 22:42:17 UTC and verified at 22:46:12 UTC. The three-provider
Goldencode pool now retains request failover when TokenSwitch is present.
Clean Linux tests: 2054 passed / 4 skipped. Deployed-process fault injection:
12 directions/modes passed plus one real Tencent fallback; public HTTPS:
six real Chat/Responses calls across all three providers passed, preserving low
reasoning and finalized usage. Healthy, zero restarts, schema 43 unchanged,
nine database integrity/FK checks passed. Environment, ports, 22 protected
files and three other containers were preserved; the smoke account is disabled
with revoked credentials and zero pending reservations. Cutover recorded one
transient credentials/current 503. See the
[three-provider failover release receipt](../archive/operations/gateway-three-provider-failover-release-2026-10-23.zh-CN.md).

Gateway `ea1ca390f8a09792b73b36f8dd3044d53f6c94bd` is live, deployed
2026-10-22 21:46:52 UTC and verified at 21:49:19 UTC. Permanent gift/topup
Token credits preserve existing entitlements and usage and cover exhausted
day/month Token allowances. Clean Linux tests: 1960 passed / 4 skipped.
Public HTTPS: 51 checks passed; two real goldencode/low calls each charged
135 Tokens exclusively to credits after a synthetic day or month cap was spent.
Schema 43; migration rehearsal preserved 697,867 existing rows in 29 tables.
Natural idle: 30.31 seconds; healthy, zero restarts, nine database integrity/FK
checks passed. Environment, ports, 22 protected files and three other containers
were preserved. All four smoke subjects are disabled with revoked credentials
and no pending reservations; audit ledgers remain. See the
[Token credits release receipt](../archive/operations/gateway-token-credits-release-2026-10-23.zh-CN.md)
and [identity/payment API contract](../outbox/gateway-token-credits-api-2026-10-23.zh-CN.md).

Gateway `a259d29d378a6748d2227ce8a0cb8680a5373c87` is live, deployed
2026-10-22 01:56:53 UTC and verified at 01:59:47 UTC. Literature document
extraction now uses the normal authenticated HTTPS route for current and future
accounts, with a private R760 worker and a protected token file. Public real-PDF
upload/completion/catalog, original/refined/selected PNG hashes, cross-account
denials, 50 MiB upload boundaries and a real goldencode/low call passed. Document
requests added zero model token reservations. Linux: 1935 passed / 4 skipped.
Natural idle: 30.31 seconds; healthy, zero restarts, schema 42 unchanged, nine
active databases passed integrity/FK checks. Protected inputs, other containers
and ports were preserved; temporary accounts and document artifacts were cleaned.
Installed Desktop/PPT acceptance remains with the client team. See the
[literature Gateway receipt](../archive/outbox/literature-gateway-acceptance-2026-10-22.zh-CN.md).

Gateway `8d55a638ec30753094802a063c771b28ee358f17` is live, deployed
2026-10-21 00:27:40 UTC and verified at 00:32:11 UTC. AF3 is the sole protein
mode after successful public acceptance followed by immediate AF2 retirement.
AF2 routes, registration, profile/PDB/result branches, environment and credential
mounts are removed; old routes return 404 without redirect. No AF2 fallback or
active rollback target remains. AF3 real 76-residue prediction, seven verified
files, cross-account denial, predicting-stage cancellation and deletion passed
both before and after retirement. EchoNet/EchoNext upload/download regressions
passed. Linux: 1920 passed / 4 skipped. Healthy, restart count 0, schema 42;
nine database integrity/FK checks passed, protected inputs/other containers/ports
preserved, eight smoke jobs and eight runtime files cleaned. The original AF3
server session owns star AF2 retirement and independent ColabFold MSA setup;
installed Desktop acceptance remains with the client team. See the
[AF3 Gateway receipt](../archive/outbox/alphafold3-gateway-acceptance-2026-10-21/README.md)
and [AF3 runbook](./alphafold3-gateway-v1.md).

Gateway `43ba3d7536d4795147b84d91f3832ae1ab827a94` is live, deployed
2026-10-20 00:43:08 UTC and verified at 00:48:00 UTC. AlphaFold uses its
independent authenticated clinical route/database for existing and future
accounts. Nginx configuration `b5213615bff75778b2b7eff34268fed4bb0db88e`
was separately reloaded at 00:46:03 UTC to disable artifact gzip, without
restarting Gateway. The application container remains at 43ba3d7.
Linux tests: 1914 passed / 4 skipped. Public 76-residue prediction, all seven
artifact hashes/headers, identity isolation, running cancellation and deletion
passed. Both Echo upload-to-download regressions passed. Seven test jobs and
runtime smoke files were cleaned. Nine databases passed integrity/FK checks;
schema 42, protected inputs, other containers and model services are unchanged.
Beta.107 conversation/UI acceptance remains with the client team. See the
[AlphaFold Gateway receipt](../archive/outbox/alphafold-gateway-acceptance-2026-10-20/README.md).

Gateway `6d33d4a44ba19d31192d82ee1ecfb9e1ab08e502` is live, deployed
2026-10-19 13:15:35 UTC and verified at 13:26:16 UTC. EchoNet-Dynamic and
EchoNext-Mini now use independent clinical routes/databases and authenticated
account access, including future registrations. Existing pilot services retain
their allowlists. Deployment waited for 30.31 seconds of natural idle.
Linux tests: 1910 passed / 4 skipped. Public real inference/download checks and
actual Desktop client-library XML/video-ZIP/DICOM-ZIP calls passed; 21 artifact
downloads were verified. Seven test tasks were revoked and their input records
removed. Healthy, zero restarts, schema 42 unchanged, eight databases passed
integrity/FK checks. Other containers, protected inputs, star model services and
GPU scheduling were preserved. Installed Desktop UI acceptance remains with the
client team. See the [Echo Gateway release and integration receipt](../archive/outbox/echo-gateway-acceptance-2026-10-19/README.md).

Gateway `c183e3fdce91a127fe6c38678fe88b8a2305aa0c` is live, verified at
2026-10-19 06:49:49 UTC, schema 42 unchanged. Native invalid-JSON repair retries
now receive bounded rejected arguments and parser diagnostics. Deployment waited
for 30 seconds of natural idle. Linux tests: 1888 passed / 4 skipped. Deployed
pipeline checks, one real Tencent repair and public tool calls to all three
GLM providers passed; temporary credentials were revoked. Healthy, zero restarts,
six database integrity/FK checks passed, protected inputs and other project
containers preserved. See the [JSON repair release receipt](../archive/operations/native-json-repair-release-2026-10-19.zh-CN.md).
This does not fix the separate [RTI error-event parsing issue](./rti-stream-error-2026-10-19.zh-CN.md).

Gateway `1e7e5fa0d7dc14a9ada87bb377f4bdb003e21a9f` is live, verified at
2026-10-16 08:16:26 UTC, schema 42. Account credentials have a permanent finite
daily-request floor of 500; higher and unlimited policies are preserved. First,
302 valid accounts were raised online without a restart. New-account defaults
and credential creation/update normalization now enforce the same floor.
Token policies, RPM and concurrency limits are unchanged. Linux tests: 1875
passed / 4 skipped. Public credential and model checks passed; healthy, zero
restarts, other containers preserved. See the
[500 RPD operation and release record](../archive/operations/account-rpd-500-2026-10-16.zh-CN.md).

Gateway `3d2d4e046a53e39d336caa5c797a072104cdf041` is live, verified at
2026-10-15 00:04:22 UTC. Tool-validation failures retain bounded schema/syntax
diagnostics per upstream attempt. Argument contents, parser excerpts and dynamic
instance paths are excluded from the new diagnostics. Retry, routing, deadlines,
billing and the public error contract are unchanged; the speculative enum-patch
recovery was removed before commit. Clean Linux tests: 1867 passed / 4 skipped.
Deployed-image diagnostics and in-memory SQLite smoke passed; public health is
ready, zero restarts, six database integrity/FK checks passed. Runtime environment,
protected inputs, ports and other service containers are unchanged. See the
[tool diagnostics release receipt](../archive/operations/gateway-tool-diagnostics-release-2026-10-15.zh-CN.md).

GoldenCode now balances across Tencent `glm-5.3`, TianKuan `official/glm-5.3`
and TokenSwitch `glm-5.3`, verified at 2026-10-14 00:40:27 UTC. This was a
configuration-only Gateway recreate on unchanged revision `94b60ae` and image.
All three adapters and the original goldencode request budget are 900,000 ms.
Existing session-sticky HRW routing, vision/local models and failover rules remain.
TokenSwitch Chinese text, tool arguments, tool-result continuation and long-input
preflights passed; public calls to all three members, progress and receipt replay
passed. Healthy, zero restarts; both affected databases checked, both smoke
subjects disabled with zero active credentials or unfinished reservations.
See the [three-provider release receipt](../archive/operations/tokenswitch-three-provider-release-2026-10-14.zh-CN.md).

Gateway `94b60aec5974e0aafadf0aeeba05fe045b745da2` is live as of
2026-10-13 00:28:52 UTC; final smoke cleanup was verified at 00:35:11 UTC.
Running model-call receipts expose optional progress; goldencode and both target
provider adapters have a 900,000 ms budget. Other model defaults remain 600,000 ms.
Clean Linux tests: 1860 passed / 4 skipped. Public Tencent and TianKuan calls,
receipt recovery/replay, subject isolation, short deadlines and cancellation passed;
a live call exposed reasoning activity. No full 15-minute live call was attempted.
Gateway is healthy with zero restarts; six database integrity/FK checks passed.
All seven smoke subjects are disabled, with zero active credentials or unfinished
reservations. Research Worker remains on `088f11ad8b97afedb72699be5018420d8a10d51e`;
other containers and ports were preserved. See the
[progress and 900-second release receipt](../archive/operations/gateway-progress-release-2026-10-13.zh-CN.md).

Gateway and Research Worker `088f11ad8b97afedb72699be5018420d8a10d51e`
are live, verified at 2026-10-12 09:20:35 UTC. Person inputs accept optional
departments and interview topics/focus while retaining legacy requests. Clean
Linux tests: 1855 passed / 4 skipped. Public legacy admission/replay/cancellation
and a complete Zhai Yifan new-input run passed; four downloads matched their
sizes and SHA-256 values. The new run took 298 seconds; this is not a 120-second
whole-job guarantee. Both services are healthy with zero restarts, six database
integrity/FK checks passed, and other project containers were preserved.
Test credentials/entitlements were revoked, subjects disabled, test runs expired
and artifacts removed; audit records remain. See the
[person research release receipt](../archive/operations/person-research-release-2026-10-12.zh-CN.md)
for verification scope and caller compatibility checks.


Gateway `c69e3ed38aacd2020744a1fa0fda870a4b5578ca` is live, verified at
2026-10-12 05:39:38 UTC. The permanent finite token-per-minute floor is 600,000
for existing and newly issued policies; higher and unlimited limits are preserved.
Schema 41 migrated 9 Plans, 233 entitlement snapshots and 41 credential policies;
other quotas and historical ledgers are unchanged. Clean Linux tests: 1814 passed /
4 skipped. Public admission above the old 300K floor and rejection at 600K passed;
synthetic reservations were settled at zero and the test credential was revoked.
Five database integrity/FK checks passed. Gateway is healthy with RestartCount=0;
environment, ports and other project containers are unchanged. See the
[600K TPM release receipt](../archive/operations/gateway-tpm-600k-release-2026-10-12.zh-CN.md).

Gateway `41e769ce035834fc970ad449828bbcf0df00929d` is live, verified at
2026-10-12 01:58:23 UTC. Admin timeout diagnostics, completion-time operations
windows, model-only statistics and timeout alerts are enabled. Runtime snapshots
refresh every five seconds; the protected Gateway environment now sets
`GATEWAY_OPS_RUNTIME_SNAPSHOT_PATH=/var/lib/codex-gateway/ops-runtime.json`.
Schema 40, healthy, RestartCount=0. Clean Linux tests: 1804 passed / 4 skipped;
real Tencent text, TianKuan streaming tool, replay and controlled public timeout
checks passed. Five database integrity/FK checks passed and synthetic credentials
were revoked. Public errors, retry limits and billing policy are unchanged.
See the [timeout diagnostics release receipt](../archive/operations/gateway-timeout-release-2026-10-12.zh-CN.md)
for migration compatibility, two controlled replacement windows and verification limits.

Gateway `2378c8e44e0eead62458caa01024e1c1a38ccf9f` is live, verified at
2026-10-01 02:25:43 UTC. It promotes the committed clinical contract and ZIP/DICOM
acceptance records; business source matches the previous abffeaf release.
1730 tests passed / 4 skipped; 33 pre-cutover and 45 post-cutover public checks
passed, including PanEcho task recovery across this actual deployment, verified
downloads, running cancellation and deletion. Health is ready, schema 38,
RestartCount=0; five database integrity/FK checks passed, test resources were
cleaned and other project containers preserved. See the
[2378c8e release receipt](../archive/operations/clinical-gateway-release-2378c8e-2026-10-01.zh-CN.md).

AIPAL / PanEcho Gateway `abffeaf723f72c20ba11e4c6468b21a1c9de7b29` was released,
verified at 2026-09-30 23:46:44 UTC. Both public v1 prefixes reuse the three CT
pilot Subjects, with independent 10 jobs/UTC day and 1 unfinished job limits;
clinical tasks do not consume chat tokens. AIPAL and PanEcho real inference,
verified downloads, owner isolation, idempotency, interrupted uploads, Gateway
replacement recovery, running cancellation and deletion passed. 1730 tests
passed / 4 skipped. Health is ready, schema 38, RestartCount=0; five databases
passed integrity/FK checks. Test tasks and files were cleaned; other project
containers were preserved. See the [client contract](./clinical-models-v1.md)
and [release receipt](../archive/operations/clinical-gateway-release-2026-10-01.zh-CN.md).

PanEcho video, video ZIP and multi-frame DICOM ZIP public acceptance completed
at 2026-10-01 01:47:18 UTC: 119 checks passed, identical predictions for equivalent
pixels, nine verified downloads, and expected mixed-study/static-cine failures.
All five test jobs and temporary files were cleaned; runtime/config stayed unchanged.
See the [format supplement](../archive/operations/clinical-panecho-formats-acceptance-2026-10-01.zh-CN.md).

Gateway and Qwen pool/broker `752221d` released: 2026-09-29 05:20:41 UTC;
public health reverified at 05:32:24 UTC. Image generation stays on Qwen-Image-2.1
with cross-model fallback disabled, two execution slots and ten waiting slots
(12 outstanding total). Pool wait/total budgets are 600/780 seconds; Gateway
provider/request budgets are 790/810 seconds. Client image waits must reach 900
seconds to use this capacity; the backend cannot extend an old client timeout.
159 public smoke checks passed, including one actual Qwen image in 63.083 seconds.
Gateway/pool/broker are healthy with zero restarts; four database integrity/FK
checks passed. Model workers, RADAR, IndexTTS, Nginx and other containers were
preserved. Maintenance produced 14 observed HTTP 503 responses; see the
[release receipt](../archive/operations/image-primary-queue-release-2026-09-29.zh-CN.md) for recovery,
verification limits and the [client notice](../outbox/image-primary-queue-client-notice-2026-09-29.zh-CN.md).

Gateway `3d4c10a` released: 2026-09-23 02:31 UTC; verified 02:31–02:33 UTC.
Unlimited `plan_gift_once_*` entitlements are now one-off allowances, like the
signup Free: they coexist with paid plans, are spent first, and do not block
billing purchases. The container is healthy with zero restarts, schema 35, and
the billing smoke passed 20/20. The Research Worker still runs the `3efd505`
image. See the [3d4c10a receipt](../archive/operations/r760-gateway-release-3d4c10a-2026-09-23.zh-CN.md)
and [user quota operations](./user-quota-operations.zh-CN.md).

Gateway `3efd505` released: 2026-09-23 00:41 UTC; verified 00:41–00:43 UTC.
The container is healthy with zero restarts, schema 35 (no migration), and
public health ready. The billing smoke passed 20/20 and its synthetic account
was cleaned up. Changes now live:

- Resolve checks the selected MedEvidence key. An explicit refusal returns 409
  with no credentials; an unavailable check proceeds.
- Paid purchases and renewals of `plan_paid_yearly_v1` must use `one_off` for
  365–366 days, and `plan_paid_monthly_v1` must use `monthly` for 28–31 days.
  The billing system still sent yearly as `monthly` on 2026-09-15; the MedEvidence
  team was asked to change.
- Paid periods extend the current Desktop Key, and Keys lapsed within 90 days
  are restored.
- The startup-archive warning is gone.

Seven Keys are still refused on R760; one is in active use. The Research Worker
moved to `3efd505` at 00:51 UTC, so the academic-question change is live. See the
[release receipt](../archive/operations/r760-gateway-release-3efd505-2026-09-23.zh-CN.md).

Scheduled Gateway database backups enabled: 2026-09-22 23:42 UTC. The
`codex-gateway-db-backup.timer` backs up gateway, client-events and imaging
databases daily at 18:30 UTC into `/data/backups/codex-gateway-daily`, keeping 7
daily and 4 weekly copies. The first backup was verified: 2.03 GB, schema 35.
`/opt/codex-gateway-r760/backups` is now a symlink to
`/data/codex-gateway-r760/backups`; the root disk fell to 53.9%. The 19:30 UTC
report keeps release backups report-only and prunes control snapshots older than
7 days. See [backup operations](./r760-backup-operations.zh-CN.md).

Gateway vision structural observation released: 2026-09-22 22:55:35 UTC
(`95e724c`, now `previous`). Parse-time image positions, detail counts and
duplicates are persisted in `request_events.vision_observation_json`; routing,
the 413 image-count contract and upstream bodies are unchanged. The
partial/unavailable and 413-with-snapshot branches are covered only by unit tests
so far. See the [vision observation release receipt](../archive/operations/r760-vision-observation-release-2026-09-23.zh-CN.md).

Star GPU scheduling and CT memory admission last updated: 2026-11-11 05:48 UTC.
Star runs scheduler `25d8d26`, RADAR `2f0ba2c2d8` and PanEcho `16b6cec518`
(MedEvidence repository) with `mode=enforce` and tickets required in every
participating service. Only the GPU0 Qwen worker is resident.
`qwen-image-worker@1` is disabled and out of the pool dependencies, because two
resident workers left too little host memory for CT. GPU0 therefore serves all
images. PanEcho no longer depends on Qwen readiness: it may use GPU0 or GPU1,
but not GPU1 while a CT waits. Nothing is preempted, so a CT arriving during a
running PanEcho waits for it to exit. A real PanEcho inference ran on GPU1 at
05:58 UTC while an image held GPU0; the granted and actual GPU matched. See the
[PanEcho GPU1 dispatch](../archive/operations/panecho-gpu1-dispatch-2026-11-11.zh-CN.md).
CT reserves 12 GiB for preprocessing and 16 GiB for inference. These
equal RADAR's per-task `MemoryMax` and are sized from measured peaks of 7.2 and
10.6 GiB. The host reserve stays at the 11 GiB live override. Qwen growth is
reserved from anonymous memory, not `MemoryCurrent`. After the rollout one CT
job and one image were admitted concurrently without memory waits. The Desktop
CT flow has not been re-run since. See the [CT memory profile and rollout](../archive/operations/ct-memory-profile-2026-11-11.zh-CN.md).
Earlier history: [scheduler release](../archive/operations/star-qwen-radar-scheduler-release-2026-09-22.zh-CN.md),
[CT memory recovery](../archive/operations/ct-memory-admission-recovery-2026-09-22.zh-CN.md),
[dual-GPU release](../archive/operations/qwen-image-dual-gpu-release-2026-09-22.zh-CN.md).

Image inference last verified: 2026-11-11 02:22 UTC, with one 512x512 image in
34.5 s on GPU0. The public model `medcode-image-default` uses one local
`qwen-image-2.1` worker on star GPU0, through the bounded private queue and the
existing authenticated SSH tunnel; LLaDA stays stopped. The queue still admits
12 outstanding requests but has only one execution slot. At about 75 s per image,
a full burst can expire its tail at the 600 s queue limit. See the
[controlled Chinese-label comparison](../archive/operations/qwen-image-label-prompt-comparison-2026-09-22.zh-CN.md).

Last verified: 2026-09-22 06:25 UTC: imaging v1 admits only the explicitly approved Subjects `subj_yBZBxNUHIVszGz4BKXaltrw5`, `subj__3nJpw9INwhmK4k8Qq4K4jlI` and `medevidence-76650ea38feb47f4b259e1b065151696` (沈杰); schema 34. All three existing credentials return available:true, with independent limits of 10 jobs per UTC day and one unfinished job per Subject. Other Subjects remain unavailable. See [latest allowlist verification](../../artifacts/imaging-pilot-shen-20260922/activation.json) and [沈杰 activation receipt](../archive/operations/imaging-pilot-shen-2026-09-22.zh-CN.md). Earlier temporary test studies, credentials and entitlements were cleaned up as recorded in the [joint audit](../../artifacts/imaging-gateway-20260921/joint-final-audit.json). Phone readiness was last checked on 2026-09-18: 300/300 active identities ready, with no duplicate-phone groups.

xAI proxy routing additionally verified 2026-09-14 03:03 UTC: dedicated
`api.x.ai -> XAI-EGRESS` priority fallback with two tested leaf nodes, xAI HEAD
health checks every 60 seconds, no public proxy/controller ports. Config-only
SIGHUP rollout; Gateway/Mihomo/Research/Qwen containers unchanged and healthy.
See the [xAI egress rollout](../archive/operations/xai-egress-rollout-2026-09-14.zh-CN.md).

This file contains current operational state only. Dated release reports and Git
history retain implementation evidence; do not append incident history here.

## Authority

- R760 is the only supported Gateway runtime, control plane, usage authority
  and Desktop client-message source.
- Supported origin:
  `https://goldencode.instmarket.com.au:1443`
- The former Azure Gateway is logically offline. It is not a client endpoint,
  compatibility target, control mirror, usage source or rollback gate.
- CN1's retained loopback Gateway and dark edge are not public authorities or
  fallbacks.

## Production Runtime

Gateway release verified on 2026-10-01 02:25:43 UTC:

- `current`:
  `2378c8e44e0eead62458caa01024e1c1a38ccf9f` (clinical contract and format acceptance release; schema 38)
- `previous`:
  `abffeaf723f72c20ba11e4c6468b21a1c9de7b29` (clinical direct-task proxies; schema 38)
- Gateway release source: `origin/main`; pin and verify its latest commit before deployment.
- Public Gateway: healthy, published only on
  `127.0.0.1:18787->8787`
- Research Worker and Research LLM Gateway: healthy, without published host ports
- Research Worker: `cdd6a693d97d85716e1ef95059ac41ed4cba2176` since 2026-10-12 06:24:31 UTC, verified 06:24:55 UTC (`RESEARCH_WORKER_VERSION=research-timeout-cdd6a693d97d`); previous worker `3efd505`. Practical-profile generation/review now allows 120 seconds per call, including a 10-second reserve (110-second provider deadline); the 570-second run deadline is unchanged. Healthy, zero restarts, integrity/FKs and private model readiness passed. Other containers and Gateway/current remain unchanged. See the [release and investigation receipt](../archive/operations/research-profile-timeout-2026-10-12.zh-CN.md), including one verification-script-triggered rollback and the successful second cutover.
- Research maintenance: `44c7bdd76d47ea434e006e9ea4dc7d3482df4383`, healthy with zero restarts and unchanged by this Gateway release.
- Research maintenance: healthy with zero restarts, checked 2026-09-11 01:04 UTC.
  Its missing temporary-smoke files were reproduced byte-for-byte from stored
  results and restored; the original container completed a verified backup at
  00:51:32 UTC. Audit-retained records were preserved. Gateway and Worker versions
  did not change. See [recovery evidence](../../artifacts/doctor-research-agent-2026-09-10/maintenance-recovery-verified-20260911.json).
- `qwen38-fp8-local`: healthy, private container port only

Gateway runs `2378c8e`, schema 38. Imaging v1 defaults off in code and currently
admits only the three approved Subjects above. Full public CT upload, new inference, 15 verified artifacts, owner
isolation, resume, cancellation and deletion passed through the public Gateway.
The source client also completed ordinary-chat tools, inference, verified download
and HTML generation/browser review. This does not certify a newly installed Desktop
release. The audit INSERT defect found during the first run was fixed and the full
CT flow repeated on the final revision. The dedicated Nginx imaging configuration
was explicitly approved and smoothly reloaded at 06:36 UTC. Its include is pinned
to the a06d522 release; syntax, public health, 8 MiB limit and edge log isolation
passed. Preserve this include on program rollback. See [Nginx evidence](../../artifacts/imaging-gateway-20260921/nginx-acceptance.json), the
[Gateway imaging receipt](../archive/outbox/medevidence-imaging-gateway-receipt-2026-09-21.zh-CN.md)
and [activation runbook](./imaging-v1.md).

The vision refresh route
`POST /gateway/vision/assets/:assetId/read-url` uses its independent subject
budget: 20 concurrent requests, 1,920 per fixed UTC minute and 80,000 per UTC day.
Keys and sessions belonging to the same subject share this budget; ordinary
credential counters remain separate. Cancelled refreshes retain capacity until
their asynchronous storage work settles. These are in-memory single-process
protection windows, cleared by restart, not billing ledgers.

The pinned Linux image passed 1,558 tests (3 existing external-fixture tests
skipped), including 18 imaging tests. Root request logging redacts the entire
imaging path/query and also redacts image asset identifiers, queries and unknown
tails for image asset paths, including wrong methods, encoded paths and unmatched
routes; actual routing and admission remain unchanged. All eight unauthenticated
public request-log checks passed, with no test fixtures created. See the
[asset log redaction receipt](../archive/operations/r760-vision-log-redaction-release-2026-09-20.zh-CN.md)
for authenticated integration coverage and the application-log scope.

The preceding image-budget release passed 204 public HTTP response assertions, a client abort,
8/20/40-refresh batches, ordinary-limit isolation and a 135-token GoldenCode call.
All 16 synthetic public-test assets were deleted and verified absent; the earlier
storage preflight also deleted all 40 assets. Both test subjects are disabled,
all three credentials revoked, both entitlements cancelled, and no reservations
remain pending. Temporary plaintext credential files were removed. See the
[image read-URL release receipt](../archive/operations/r760-vision-read-url-release-2026-09-20.zh-CN.md)
for cleanup, backup, capacity and rollback evidence. Refresh operational logs
use route templates; Docker retains at most five 50 MB log files, not a fixed
number of days.

Identity HTTP outcomes retain one final audit writer; phone/IP/device rejections
use fixed-cardinality minute counters. Durable manual issuance and transactional
security audits are unchanged. The
[identity audit release receipt](../archive/operations/r760-identity-request-audit-release-2026-09-18.zh-CN.md)
records its separate validation and performance limits. Identity retention
targets remain 30/7 days with bounded cleanup of 720,000 rows per table per day.

Phone readiness reports 300/300 active identities passing identity/runtime
checks, zero duplicate-phone groups and no new audit-write/prune errors. The
read-only check deliberately excludes entitlement evaluation. New HTTP audit
coverage begins with the first recorded request at 08:36:50 UTC; legacy events
are not backfilled or treated as complete historical HTTP outcomes.

The Desktop gate remains `medevidence_all`, minimum `2.0.0-beta.76`, using
`https://updates.instmarket.com.au/desktop-updates/download/?minimum=2.0.0-beta.76`.
Platform availability is owned by that page's update manifests. This Gateway
release leaves both the minimum and the platform-neutral URL unchanged; its
public smoke verifies the upgrade response, not desktop package hashes.
Phone Session routes require the explicit MedEvidence version header; identified
Desktop credentials and registered Phone subjects are also gated on resolver,
credentials/current, `/v1/*`, Research, image and Vision routes. Service/operator
credentials and shared clients not identified as MedEvidence remain outside that
product-scoped gate. Upgrade responses return both structured `download_url` and
the full URL in the visible message for old-client compatibility.

The previous `8f3e4b0` release split the entrypoint into focused modules; A/S transport is
configured only for the synthetic subject `subj_NWGR8SNzAnybXZPUro0S3k3p`, now
disabled after acceptance. `GATEWAY_BOUNDED_WRITE_MODE=delivery`, the subject
allowlist contains only that account, and maximum delivery concurrency is 2.
No real-user A/S rollout has occurred. B/C remain disabled; Desktop file commit,
journal/crash recovery and mixed-load acceptance remain outstanding. The pinned
Linux build passed 922 tests and 60 contract checks. Public ordinary write, S
overwrite/append, A legacy/unknown-schema, short Chat/Responses, credential and
vision capability checks passed; S reconstructed bytes matched the supplied text
and each accepted A/S case used one provider call. All three databases passed
integrity/FK checks, existing control rows were unchanged, and all six containers
were healthy. See the [A/S deployment receipt](../archive/operations/r760-bounded-write-release-2026-09-15.zh-CN.md),
including the one in-flight request without a completion receipt at cutover.

The retained phone enrollment behavior was deployed on September 14:
Billing resolve and direct signup with phone enroll eligible
legacy subjects using their existing Desktop key; identity conflicts fail explicitly.
The fixed source passed 623 Linux tests, 24 public HTTP checks and a real 135-token
model call. All pre-existing subject, credential, key, plan, entitlement and phone
identity rows were preserved; synthetic accounts were disabled and cleaned up.
See the [phone enrollment release](../archive/operations/r760-phone-enrollment-release-2026-09-14.zh-CN.md),
including the two in-flight requests without completion receipts during the authorized restart.
At that September 14 release the Research Worker remained on `0bfb985` with the
practical-profile workflow. Its current independently deployed revision is listed above.
New signups receive the one-off
`plan_free_once_1m_v1` allowance (1,000,000 tokens for the account lifetime, no reset,
no re-grant on purchase); the 25 active daily Free grants were migrated in place with
their month-window usage carried over once. The paid templates now read monthly
5M/day and 150M per billing period, yearly 6M/day and 200M per UTC calendar month;
existing paid snapshots are unchanged. Old images cannot be rolled back after schema 30.
See the [one-off Free release](../archive/operations/r760-free-once-release-2026-09-11.zh-CN.md) and the
[Free contract v2](../outbox/medevidence-free-once-quota-contract-2026-09-11.zh-CN.md).
The private Research LLM Gateway runs `2126e7c`; it was
unchanged by this release and remains healthy. The earlier
[repair report](../archive/operations/doctor-research-discovery-repair-2026-09-10.zh-CN.md) and
[generalization audit](../archive/operations/doctor-research-generalization-audit-2026-09-10.zh-CN.md)
describe the diagnostic history before the practical-profile flow.

The [timeout observability release](../archive/operations/r760-timeout-observability-release-2026-09-08.zh-CN.md)
preserves interrupted stream progress and classifies header/body read timeouts.
Public success/deadline tests and ordinary-user admin correlation passed;
synthetic body-timeout tests passed during that release.

The [Billing compatibility release](../archive/operations/r760-billing-create-compatibility-release-2026-09-09.zh-CN.md)
preserves May's POST /subjects contract and makes resolve optional. Passing phone
directly enables account linking and atomic new-phone provisioning with a
one-off free entitlement and phone enrollment; the optional two-step
flow remains supported. Legacy requests without phone or prior resolve retain
original Billing behavior. Desktop reuses phone-auth v1 after external SMS login;
external-token v2 is withdrawn. The current schema 30 also supports independent Free/paid accounting.
The temporary `plan_free_daily_10k_v1` default and all earlier daily Free grants
were superseded by the one-off allowance above: the 25 active daily allowances
were migrated to `plan_free_once_1m_v1` with their month-window usage carried
over once; cancelled/expired historical grants keep their original snapshots.

Current paid templates (updated 2026-09-11 10:41 UTC, see the
[paid quota adjustment](../archive/operations/medevidence-plan-quota-adjustment-2026-09-11.zh-CN.md)):
`plan_paid_monthly_v1` is 5M/day and 150M per billing-period month;
`plan_paid_yearly_v1` is 6M/day and 200M per UTC calendar month with no yearly
cap. Annual purchases use Billing `one_off` with explicit one-year start/end
dates; monthly purchases anchor their month window to the billing period. See
the [monthly/yearly purchase handoff](../outbox/medevidence-monthly-yearly-purchase-api-2026-09-10.zh-CN.md),
including outstanding credential-expiry coverage before full annual-payment acceptance.
The Free/paid dual-ledger accounting from the
[Free/paid accounting release](../archive/operations/r760-free-paid-quota-release-2026-09-10.zh-CN.md)
still applies: paid requests borrow the remaining one-off Free first, and the
base Free entitlement survives paid expiry and `replace_current=true` purchases.
Client display fields are in the
[Free/paid quota contract](../outbox/medevidence-free-paid-quota-contract-2026-09-10.zh-CN.md)
as amended by the [one-off contract v2](../outbox/medevidence-free-once-quota-contract-2026-09-11.zh-CN.md).
Do not roll back directly to a program that assumes one active entitlement;
recovery must preserve and understand both ledgers.

The [quota review fixes](../archive/operations/r760-quota-review-fixes-release-2026-09-11.zh-CN.md)
preserve future renewals on default cancellation and reject conflicting resets
with `409 quota_reset_conflict` until shared requests settle. The Gateway dashboard
shows both balances and uncapped usage. Missing default Free templates are initialized
atomically; explicitly deprecated templates fail the paid grant when a new Free is needed.
The contract now accurately states Free missing-usage `estimate` and paid `none`;
existing snapshots are unchanged. Public Billing lifecycle and a real model request
passed, along with 600 Linux tests. Existing control rows were preserved, and the
synthetic account was disabled with all credentials revoked. The separate Research
maintenance outage was recovered on September 11; all six runtime containers were
healthy during the September 14 phone enrollment audit.

The [model error copy release](../archive/operations/r760-model-error-copy-release-2026-09-10.zh-CN.md)
describes failed vision/text operations in Chinese, with separate processing,
connection, timeout and provider-access messages. Error codes, request IDs and
retry contracts remain compatible with installed clients. Runtime fault injection
and public health checks passed; existing control data and other services are unchanged.

The [vision limits and recovery release](../archive/operations/r760-vision-limits-recovery-release-2026-09-10.zh-CN.md)
provides structured image/body limits and authenticated `/gateway/vision/capabilities`.
Only vision requests declaring `x-medcode-vision-recovery-contract: 1` use bounded
recovery: initial generation, tool repair and same-service retry share two calls
and one deadline. Final failures carry the strict client stop contract. The image
limit stays at eight; installed clients without the header retain their retry behavior.
Its isolated route acceptance is recorded in that release report. The current
release retains these behaviors and passed 623 Linux tests. Gateway work did not
modify Desktop source or packages. Its team separately reports image-budget fixes and 203
passing tests; alignment with the new image-limit fields and opt-in header, followed
by EXE/PPT acceptance, remains pending. See the joint contract's delivery review.

The public text surface contains:

- `goldencode`: Tencent `glm-5.3`, TianKuan `official/glm-5.3` and TokenSwitch `glm-5.3`, all enabled with session-sticky balancing (verified 2026-10-14).
- `goldencode-local`: R760 Qwen3.8-27B-FP8 local route

The [TianKuan suspension record](../archive/operations/goldencode-tiankuan-suspension-2026-09-07.zh-CN.md)
contains the provider-disable decision. The [Gateway failover release](../archive/operations/goldencode-failover-release-2026-09-07.zh-CN.md)
enables P0 for all `goldencode` text requests while retaining Tencent as the only
enabled member. Provider quota cooldown remains disabled. Cross-provider public
acceptance awaits TianKuan restoration; Tencent-only public acceptance passed.
The [terminal retry contract](./goldencode-terminal-retry-contract-2026-09-07.zh-CN.md)
is deployed and publicly verified: final provider failures explicitly stop supported
clients from automatically replaying the request.

Image generation remains separate under client model `medcode-image-default`.
Its primary upstream is the local `qwen-image-2.1` pool on star GPUs 0/1,
followed by the existing `gpt-image-2` cloud fallback chain. LLaDA is neither
running nor configured as a fallback. Star runs committed release `58a4d80`;
the Gateway image remains `f8c1a94`. Two workers and two waiting slots have a
170-second pool deadline and an 80-second queue wait cap. Worker admission is
at most 80 C, with generation stopped at 88 C. Qwen upstream timeout is 180 s;
Gateway's existing overall image timeout is 240 s. The client's current 210 s
budget can expire first on long cloud fallback paths; this is in the handoff.
Qwen listens only on star loopback; R760 reaches it through an authenticated,
restricted-key SSH tunnel bound to its private Docker bridge. Workers, pool
and tunnel are enabled at boot. No new public port was opened.
The image and RADAR APIs now use the shared resource scheduler. GPU1 is CT-first;
host memory reservations can reduce concurrency. Use the scheduler receipt's
GPU0-only Qwen rollback, which preserves RADAR on GPU1 and never restores LLaDA.

## GoldenCode Local Context Admission

Release `6a9ae87` enforces exact vLLM token admission:

- model context: 32,768 tokens
- maximum requested output: 8,192 tokens
- oversized request response: HTTP 413
  `context_compaction_required`
- generation and token reservation are not started for a rejected request
- client recovery contract: compact, rebuild and retry once

The pinned Du Heng replay verified 24,577 prompt + 8,192 output = 32,769,
overflowing the limit by one token. Full deployment evidence is in
[GoldenCode Local context admission release](../archive/operations/goldencode-local-context-admission-release-2026-08-30.zh-CN.md).

## GoldenCode Local Tool Output Limit

Release `14935735` adds a client-recoverable terminal contract for a malformed
tool call that reaches the request output-token ceiling:

- HTTP 502 `tool_call_output_truncated`
- `failure_kind=confirmed_output_limit`
- `retryable=false`, `transformed_retry_allowed=true`
- `recommended_action=compact_and_generate_in_chunks`
- `recovery_owner=client`
- no same-model validation repair after the token ceiling is confirmed

The Du Heng failure-shape regression pins both recorded argument sizes
(`24,024` and `22,209` bytes) and requires one upstream attempt. The production
read-result replay also returned the structured contract with one attempt.
Detailed evidence and the remaining Desktop recovery failure are in
[GoldenCode Local tool-output truncation release](../archive/operations/goldencode-local-tool-output-truncation-release-2026-08-31.zh-CN.md).

## Desktop Client Messages

Routine user/time-window queries must start with:

```powershell
$cutoff = (Get-Date).ToUniversalTime().AddHours(-48).ToString("o")
python scripts\query-client-messages.py `
  --user "<name>" --since $cutoff --timezone Asia/Shanghai `
  --limit 500 --include-text --format json
```

The authoritative stores are:

- `/var/lib/codex-gateway/gateway.db`
- `/var/lib/codex-gateway/client-events.db`

The authenticated admin page
`/gateway/admin/client-messages` and its JSON route add exact
`subject_id + client_message_id` request correlation, outcome, duration,
token and attempt summaries.

Do not read general deployment history before this query. Do not inspect Azure,
restart services, synchronize databases or run ad-hoc SQL for routine support.

## Control And Usage

- Real-user key issue:
  `scripts/issue-real-user-cgu-key.py`
- Guarded R760 changes:
  `scripts/manage-r760-gateway-control.py`
- Usage:
  `scripts/check-daily-usage-health.py`
- Real-user RPM floor: 20
- Phone Auth is enabled for the approved production population; legacy
  `cgu_live_*` credentials remain supported.
- Routine Azure control/usage synchronization is retired.

## Current Open Work

1. Fix and complete installed-Desktop compact/rebuild/one-shot-retry and
   chunked-write recovery for `goldencode-local`; the current source E2E still
   terminates after a post-compaction `context_compaction_required` response.
2. Preserve private local inference and independent local health.
3. Keep public and Research provider boundaries separate.
4. Complete separately approved rotation of any previously exposed secrets.

## Documentation Rule

Use [Runbook Index](./runbook-index.md) to choose one task-specific document.
Current facts belong here; detailed execution belongs in a runbook; completed
incident history belongs in a dated report or Git history.
