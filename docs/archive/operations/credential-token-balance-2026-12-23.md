# R760 Gateway credential balance release, 2026-12-23

Gateway moved from `a911234` to `dcd2abc9f5f4a384839549e40c940795a5408ed0`. The release added the optional `token_usage.available_tokens` field to `GET /gateway/credentials/current`. It accounts for eligible free allowances, effective plan limits, wallet credits and outstanding reservations. An unlimited balance is `null`. The client owns the reminder threshold and was outside this deployment.

## Build and rollout

- The Gateway TypeScript build and 212 focused tests passed on a clean snapshot of the pushed commit. Three SQLite databases and the protected configuration were backed up. No migration was needed.
- Both attempts used the standard 30-second continuous idle check. The times below are UTC. Recovery spans run from the first failed public health sample to sustained readiness.
- At 00:16:41 the first cutover began returning 503. The image had root-only directories in its application layer. The initial isolated test ran as root and missed the production user's access failure. Compose rejected the unhealthy container and the release script restored `a911234`. Monitoring recorded eight 503s and ten 502s, with sustained readiness at 00:17:01 after 19.57 seconds. Two consecutive public checks confirmed rollback.
- The rebuilt image used directory mode `0555` and file mode `0444` for the application layer. The production user `codexgw` loaded the entry point and passed the isolated balance check. A real `medcode-d` call consumed 179 tokens and left 499,821.
- At 00:21:24 the second cutover began returning 503. Monitoring recorded eight 503s and three 502s. Public health recovered at 00:21:35 after 11.34 seconds. Two consecutive public checks confirmed readiness by 00:21:40. Deployment verification finished at 00:21:45.

## Production verification

- Container `d61160a6b0cb` ran image `sha256:0cd26ba31f6e45fad9289134b68f4a9b491970a00046a0f646f0305f74d64c7f` with the expected revision, zero restarts and no startup or quota errors in the initial log scan. Gateway environment, ports, mounts and all three Research container IDs were unchanged. Schema 56 passed SQLite quick check with zero foreign-key violations.
- Two public credential reads returned HTTP 200 and a balance of 500,000 without creating reservations. The public `medcode-d` Chat request `req-311cc7f3-1165-46b5-911a-bff872580f5a` returned HTTP 200 and `TEXT_OK`. The ledger settled 169 tokens. The next read showed 169 used, zero reserved and 499,831 available.
- The temporary account was disabled, the plan deprecated and the entitlement cancelled. The revoked credential returned HTTP 401. No active test credentials or pending reservations remained.
- The previous release link points to `a911234`. The database backup is under `/data/backups/codex-gateway-daily/20261223T001343Z`. Release metadata and both timelines are under `backups/release-dcd2abc9f5f4` and `staging/dcd2abc9f5f4a384839549e40c940795a5408ed0`.
