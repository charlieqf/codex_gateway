# Reserved plans on verified phone signup, 2026-12-24

R760 moved from `e6405fb` to `047325080820602e048822b935c07927a0fa8be5`. Schema 57 adds a separate reservation table. The [operator guide](../../operations/phone-plan-reservations.zh-CN.md) covers registration, activation and conflicts.

The clean TypeScript build and 258 tests across seven files passed. The three database backups are under `/data/backups/codex-gateway-daily/20261224T083855Z`. Deployment metadata and protected configuration are under `backups/release-047325080820`.

An isolated candidate migrated a private database copy without changing account, credential, entitlement or shop order counts. A synthetic SMS signup using the live weekly template received one image-enabled card. The 30 million Token window spanned New Year and expired after 168 hours. Retry, integrity and foreign key checks passed. The rehearsal copy was removed.

After 30 seconds of natural idle the gateway drained at 08:46:48 UTC. Public sampling saw eight 503 and three 502 responses over 11.34 seconds before readiness returned. Two consecutive public checks passed. The image and release links matched, with zero restarts, unchanged configuration, ports, mounts and three other containers. SQLite quick check passed with zero foreign key violations. Initial logs showed no schema or startup errors.

The live reservation POST and authenticated GET returned HTTP 200. The single pending record had no account, entitlement or period. No real customer login was simulated.
