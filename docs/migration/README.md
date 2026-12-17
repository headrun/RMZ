# Synthetic migration and reversal rehearsal

This local exercise covers [§11](../MASTER_PLAN.md#11-legacy-migration-and-production-rollout),
[ADR-016](../adr/ADR-016.md) and [production condition 13](../MASTER_PLAN.md#151-production-acceptance-record).
Both exercises use synthetic records. The planner and reversal tests run in
memory. A separate W-08 exercise uses the local PostgreSQL harness.

```sh
node_modules/.bin/tsc --noEmit --strict --skipLibCheck --module preserve --moduleResolution bundler --target ES2023 --allowImportingTsExtensions --types node tests/migration/*.ts
node_modules/.bin/vitest run tests/migration --maxWorkers=1
node_modules/.bin/eslint tests/migration --max-warnings=0
```

## What the in-memory rehearsal proves

| Exercise | Expected local result |
| --- | --- |
| [Inventory and deltas](../../tests/migration/import.ts) · W-08, W-23 | Map opaque identifiers by tenant, campus, cohort and record kind. The same credential reference resolves to the same imported user after a repeated delta. Stop on gaps, changed replays, foreign records, orphan references, payment conflicts and duplicate capacity. Compare the watermark, row counts, active grants, payment totals and checksum covering history. |
| New enrolment · W-08 | Keep new hires separate from existing accounts. The Identity input contract accepts the 4,000-row preview. Twelve missing work addresses leave 3,988 unique invitation candidates. Correcting all twelve yields 4,000. A count-only batch plans 4,000 code slots with no contact fields. No invitations or codes are sent. |
| [Cutover](../../tests/migration/cutover.ts) · W-05, W-10, W-18 | Admit only after matching import evidence, verified legacy denial and a synthetic approval reference. Each unit represents one physical capacity in a time interval. Dedicated units must match the legacy block list exactly. Fence stale writers. Keep existing bookings read-only on the platform through original-owner closure. |
| Departure · W-10 | Remove access to the leaver's two sessions, Wallet reference, bay, group invitations and voucher in both rosters. Release the platform hold. Preserve the other member and the history. Repeat departure with booking sync unavailable. Track one legacy cancellation, refund and voucher adjustment, each requiring acknowledgement and verification before capacity reopens. |
| Reversal · W-22 | Pause on failed finance, ownership, revocation or critical journey checks. Reject new writes. Reconcile pending holds and late payment receipts. The original 12,450 paise and a delayed 7,550 paise remain verified exactly once. Reject stale or mismatched comparisons. Reapply denials and erasure markers before the legacy writer returns. Carry open cases and protect capacity. Require a retest reference and fresh approval before resumption. |
| [Expansion](../../tests/migration/stability.ts) · PRD-31 | Include active visitors and both employee cohorts in a campus emergency audience. Count five consecutive passing business days using Monday–Friday and supplied local holidays. Missing evidence breaks the streak. A material failure requires verified correction. A documented balance can carry forward. A separate scoped sign-off must match the evidence digest. |

## W-08 persisted import and retry

Run the [Identity rehearsal](../../tests/migration/identity-restart.integration.ts)
as an unprivileged user with PostgreSQL 16 installed locally. The
[harness](../../tests/postgres/harness.ts) accepts `PG16_BIN` for a custom
binary directory. It creates a disposable cluster on a private Unix socket,
disables TCP and gives S01 a restricted runtime role.

```sh
node_modules/.bin/tsx tests/migration/identity-restart.integration.ts
```

1. Sign in a synthetic tenant administrator with password, OTP and TOTP.
   Check the persisted session, grant and MFA status. The OTP callback captures
   the administrator's code in memory. No invitation delivery adapter runs.
2. Submit the planner's 4,000 new hires to S01. Reject a cross-tenant
   confirmation and a confirmation with unresolved issues. Read all 40 pages
   and compare the 12 invalid positions with the planner.
3. Explicitly skip each invalid row under its current review version. Reject a
   stale confirmation. Verify the invitation queue is still empty.
4. Confirm once. The 3,988 valid rows create 3,988 distinct users and invitations
   in this tenant and campus. The skipped rows create none. No login codes are
   issued. Read the queue through a scoped reconciliation worker.
5. Recreate the connection pool and S01 service against the same database.
   Recheck the grant and retry confirmation with the original operation ID.
   Compare the receipt, committed counts and a digest of every user–invitation
   pair. The queue must retain exactly the same 3,988 entries.

The harness keeps the PostgreSQL server running during this restart. It does
not exercise process crashes, database failover, external delivery or live
identity providers. Elapsed times printed by the command describe one local run.
One local run reached staging and denial checks at 14.8 seconds, completed
review at 79.4 seconds, checked the committed queue at 90.2 seconds and
verified the retry at 106.0 seconds. These cumulative timings include cluster
setup and verification work. They establish no production throughput target.

## Evidence still required

The [tests](../../tests/migration/migration.spec.ts) model one selected cohort in memory.
A synthetic reference stands in for verified external evidence. A credential
mapping does not exercise sign-in. The planner does not run production imports,
enforce physical access, invalidate installed passes, process refunds, send
alerts, destroy retained records or implement distributed fencing.

Before any pilot, Migration and Finance must independently reconcile authorised
exports and final deltas from both systems. Confirm live legacy denial, capacity
isolation across cohorts, the recovery point, verified payments, open case owners,
actual credential continuity and rollback with delayed traffic. Operations must
verify emergency reach and the business calendar. Retain telemetry from first
authorised pilot traffic, including failed days. Follow the
[assurance checklist](../assurance/EVIDENCE.md#migration-and-pilot) and obtain
recorded RMZ decisions for cutover, resumption and expansion.
