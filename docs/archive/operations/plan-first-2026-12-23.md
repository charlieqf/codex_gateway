# R760 plan-first accounting, 2026-12-23

Gateway moved from `dcd2abc` to `e6405fb0f5b45df6aa24bb431e1258e6e0556497`. Times below are UTC. No migration, retroactive rebilling or restoration of previously cancelled grants was performed.

## Before cutover

- A clean archive of the pushed revision passed the TypeScript build, 259 tests in 12 files and four compiled Chat Completions and Responses checks covering both streaming modes. The synthetic calls used 75,000 plan tokens and 5,000 gift tokens.
- The shop order tests paired a 30 million seven-day card with a 5 million allowance. At 4, 30 and 32 million tokens consumed the remaining pairs were (26, 5), (0, 5) and (0, 3) million. Expiry kept the same allowance. The tests also covered concurrent holds, excess provider usage, waived requests, corrections and credit splits.
- Three databases were backed up under `/data/backups/codex-gateway-daily/20261223T112115Z`. Protected configuration and deployment metadata are under `backups/release-e6405fb0f5b4`. Candidate checks ran as codexgw with schema 56. The isolated medcode-d request used 100 card tokens and 71 gift tokens.
- The first 15-minute wait ended without a continuous 30-second idle window. Admission stayed open and all 873 samples were ready. The second attempt met the same idle requirement and drained at 11:47:42. Public monitoring saw eight 503 and three 502 responses. Readiness recovered at 11:47:54 after 11.34 seconds. Two consecutive public checks passed at 11:47:57 and 11:47:58.

## Public verification

- Container `336eeac2cc83` ran image `sha256:55e59ea77cdcd85dabca618f6d6af3ef4d53fbce81fa8b61d8735d16311ae983` with zero restarts. Environment, ports, mounts and all three Research container IDs were unchanged. SQLite quick check passed with zero foreign-key violations. The initial log scan found no startup, database or quota errors.
- The temporary credential limited its weekly card share to 100 tokens alongside a 5 million lifetime gift. Two public credential reads showed 5,000,100 available, plan_first true and no reservations. The public medcode-d request `req-d8a3ed0e-dde3-47a4-a9b3-553aa524a04b` returned HTTP 200 and TEXT_OK. The 192-token charge split into 100 plan, 92 gift and zero wallet tokens. The next read showed 4,999,908 available, matching settlement.
- Cancelling the test card preserved the gift ID and balance. The temporary gift was cancelled, its template deprecated and the test account disabled. The revoked key returned 401, with zero active test credentials and zero pending reservations. The previous release link points to `dcd2abc`.
