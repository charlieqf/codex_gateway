# MedEvidence Token dashboard and Trial 0, 2026-12-31

R760 Gateway moved from `0473250` to `429fe7b0bfbab51c313366375d97156c8260a8f7`. The [dashboard guide](../../implementation/medevidence-token-dashboard-v1.zh-CN.md) covers total Token usage, filters and Excel export. The Billing Admin endpoint `POST /gateway/admin/billing/v1/trial-0` takes a phone number and an optional name for a new account. It activates one calendar month at 15 million tokens per day. For a new account, poll `GET /gateway/admin/billing/v1/trial-0/{job_id}` with the same credential until activation. Submitting an active trial again keeps its original expiry.

## Preparation

The previous deployment and the starting main revision differed only in documentation. A clean TypeScript build from committed sources passed, along with 161 focused tests across identity coordination, issuance, quota accounting and the dashboard. The image adds the compiled changes and the locked ExcelJS 4.4.0 browser distribution to the pinned previous image. A network-isolated container with test data verified the UI, JSON routes, Excel library, simulated issuance, duplicate handling and a matching expiry. Schema stayed at 57.

The combined release used the three database backups under `/data/backups/codex-gateway-daily/20261231T011639Z`. Protected files and deployment metadata are under `backups/release-429fe7b0bfba`. The previous image and release remain available for rollback.

## Cutover and verification

All times below are UTC. Traffic prevented the normal 30-second idle interval. At 02:05:52 a separately authorized short maintenance attempt stopped when the local check mishandled the expected draining HTTP 503. The previous instance resumed admission and the public endpoint returned ready within 0.7 seconds. The corrected check passed an isolated in-flight request, drain and resume exercise.

The operator then selected five seconds of natural idle for this release. Waiting attempts kept admission open. The final 11 consecutive idle samples spanned 5.08 seconds. At 09:49:53 both counters were zero after drain. Public probes observed eight 503 and three 502 responses over 11.33 seconds before readiness returned at 09:50:04. Two consecutive public checks passed after Compose reported healthy. The image revision, release links, environment, mounts and port bindings matched the release plan. Gateway restart count stayed at zero and all three Research containers retained their IDs. SQLite quick check passed with zero foreign key violations. The startup log scan found no dashboard, SQLite or archive errors.

The public Billing usage page linked to the dashboard. The overview and request detail returned HTTP 200 with Billing Admin authentication and an anonymous query returned 401. Chromium loaded the production page and Excel library. With identifying fields replaced in the API results for the browser check, name and phone filters, request details, logout and the filtered workbook passed. The exported user total and daily trend reconciled. Two authorized production activations completed through the new endpoint. A separate read-only check confirmed the daily policy, credential coverage and one active trial per requested account. No customer model call was needed.
