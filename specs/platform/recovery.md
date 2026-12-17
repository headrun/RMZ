# Recovery and campus continuity

Use [the proposed recovery targets](platform.json) by journey. Dependencies inherit the tightest target of every journey they support. Record outage start, latest confirmed commit, latest recovered commit, first usable journey, queue age, replay lag, missing effects, costs and protection gap. Compare elapsed time to RTO and lost time to RPO. A missed target requires review. Keep confirmed payments in reconciliation regardless of RPO.

## Backup and restore

Platform and service owners keep a manifest with both recovery point IDs and times, all 13 databases and schema versions, object versions, event checkpoints and release digest. Independent instance backups can represent different instants.

| Cadence | Required exercise and evidence |
|---|---|
| Continuous and daily | Enable seven-day Mumbai PITR on both primaries. In the recovery project associate each primary once with the Mumbai enhanced backup plan. Keep the two daily instance recovery points in a protected Delhi vault for 35 days. Check age, restorable time, coverage, encryption, location, retention, integrity, lag and alerts daily. |
| On change | Version files and copy to the second India region with 30 days of prior versions subject to approved retention. Protect infrastructure state, configuration, policies and key references. Before major releases and migrations capture a recovery point for the longer of 14 days and the vault minimum. |
| Monthly | Restore both instances in isolated Delhi capacity. Recover each service independently, compare neighbouring databases, test keys and record transfer volume. Exercise PITR to a new Mumbai instance separately. |
| Quarterly | Selectively restore one tenant and verify other tenants and campuses stay unchanged. Drill full regional failure and failback under load. |
| Six-monthly | Rebuild from versioned definitions and approved keys. Demonstrate the minimum platform and critical journeys. |

Disable outbound integrations, notifications, collections and normal access throughout restoration. For an approved selective recovery or migration only, extract the needed database from the isolated restore using a short-lived private Cloud Run Job, scoped reader and compatible `pg_dump -Fc`. Verify checksums and trial restore. Encrypt the temporary Delhi copy with regional KMS, expire it and account for exceptional cost. No scheduled dumps or offloaded exports.

Validate RLS, permissions, versions and related transactions before merging reviewed differences. Replay current departures, revoked grants, withdrawals and erasures from protected records. Invalidate old sessions and caches. Match inventory, balances, order and notification deduplication, captures, refunds and payouts to current owner records. Resolve unknowns before retry. Require signed service-owner validation or keep isolated. Record test scope, times, differences, tester, exceptions and retest.

## Failure decisions

- **Zone** — Exercise synchronous Mumbai HA takeover, connection renewal and status lookup. Verify one outcome for interrupted work. Keep Delhi off route.
- **Region** — Follow the sequence below. Ordinary asynchronous replicas carry regional recovery. A vault or source-region key may be inaccessible during regional loss. Do not depend on Mumbai PITR for Delhi promotion.
- **Site or provider** — Keep the cloud writer unchanged. Site Operations names an incident lead, alternate and provider contact at each campus. Switch to a tested independent link, display cache age and use staffed procedures.

### Regional procedure

1. Stop ingress, writes, publishers, consumers, dispatch and jobs. Retire the old monotonic lease generation with an independently enforced fence. Block obsolete runtime access, including existing sessions and in-flight workers. Prove a returning old writer and worker cannot commit or dispatch. If uncertain, keep both regions closed and use campus continuity.
2. Capture both databases' commit positions, receive and replay lag, queue and audit checkpoints. With incident-lead authorisation promote both ordinary Delhi replicas, bind writer endpoints and keys and issue a new generation. Do not admit work on mixed generations. Attach and verify the pre-staged Delhi backup plan. Record any protection gap.
3. Reconcile different recovery points and apply the restore checks above. Probe Identity, entry, SOS, Finance and duplicate handling privately with Redis bypassed. Only after verification switch traffic, activate one generation of workers, drain replay queues and recover remaining journeys in priority order. Measure actual routing, loss and downtime.
4. Quarantine former primaries. Rebuild Mumbai replicas and HA from Delhi. Fence Delhi, catch up, reconcile and repeat private probes under a fresh generation before switching back. Verify Mumbai backup protection, HA, rebuilt Delhi replicas and zero normal Delhi requests, pools and background activity.

### Campus drills

M2 interrupts the link between a gate observation and reception confirmation. Rotate staff and repeat before receipt and after commit with the reply lost. Require exactly one reception-confirmed arrival and host alert per visitor. Preserve one-tap SOS, verified alternative contacts and staffed response for pilot, legacy and visiting cohorts at that campus. Trace acknowledgement and delayed messages.

On shared devices, lock immediately, cancel work and polling, reject late replies and pushes and finish local erasure before re-entry. Retry revocation and push cleanup on reconnect. Keep only separately encrypted opaque pending references without user secrets or form bodies. Reauthenticate and recheck duty, scope, status and version. Preserve server saves and require explicit custody acceptance. Transfer unresolved items to an audited case.

By M4 repeat with pending parking payment, lost POS response, contested reservation, admission and parcel release. Permit only authorised pending-payment exits. Preserve valet custody, PIN and meter checks. Stop uncertain allocations and collections. Confirm provider status before one recovery request or reversal. Escalate discrepancies to Finance. Reopen after testing both links, time, permissions, backlogs, no duplicate effects and unaffected-campus controls.
