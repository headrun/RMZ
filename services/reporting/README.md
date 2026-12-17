# Reporting and analytics

S13 implements the [PRD-40 journeys](../../specs/services/reporting/README.md) and the [versioned API](../../packages/contracts/reporting/index.ts). Use `createPostgresService(options, persistence)` for durable work. The separate `createService` runs in memory for synthetic tests.

## Storage and authority

Install the common database baseline, Reporting schema, common records migration and [003.sql](migrations/003.sql) in that order in a private PostgreSQL 16 database. Migration 003 assumes empty domain tables. An existing database needs a reviewed backfill for immutable source clocks, projection counts, sealed interactions and export digests before any upgrade.

The runtime needs a non-owner pool with forced row-level security, an externally managed 32-byte key and a live permission verifier. Recover with the same key. Pass the validated gateway request only to `dispatch`. The runtime binds the receipt to the session, grant version and shift, then commits the outcome, entity changes and audit together. Authorised status lookup remains possible in a new session. Never expose the transaction or worker interface to clients.

Supply `canAccessReport` to check the originating grant, duty, action and item ownership against the writer. Supply `permitsInteraction` for current consent, client, release, catalogue, outcome and optional item. Supply `ownsEvent` to verify a domain event's producer, subject, payload and resource binding. Missing checks fail closed. A revoked interaction cannot be republished.

## Snapshot and export workers

Use a scoped `reporting-worker` actor. Call `refreshSnapshot(worker, requester, selection)` with the live reader authority and exact day, type and optional item. Call `reconcileProjection(worker, target, refs)` with the observed producer cursor and original command references. These two functions keep external I/O outside SQL transactions. Other worker methods run inside `run(worker, workerPermissions.<name>, tx => tx.<method>(...))`. Use one action per transaction.

| Permission key | Work |
| --- | --- |
| `snapshot` | Check worker and requester, run the bounded analytics query outside the SQL transaction, recheck both and append one immutable scoped version. |
| `process` | `processExport` locks a queued job, rechecks its owner, complete latest snapshot and digest, then saves the sealed CSV or failure. |
| `expire` | `sweepExpiredExports` clears up to 500 expired files or claims in this resource. Run again while it returns a full batch. |
| `consume` | `consumeEvent` validates an allowed CloudEvent, deduplicates the producer ID and digest, and advances a durable subject watermark. Acknowledge only after commit. |
| `repair` | `reconcileProjection` checks a sparse Content withdrawal against independent, authorised predecessor receipts. |
| `publish` | `readPublication` opens a pending interaction by event ID. Forward the scoped event and digest without the private actor, grant or shift. |
| `reconcile` | `reconcileInteractions` compares observed IDs and digests to accepted interactions in a half-open occurrence window and saves an independent checkpoint per destination. |

The analytics adapter must map allowed types to approved, partitioned views for the IST business day. It must enforce `maximumBytesBilled` at submission and return the source scope and bytes processed. Set a positive `maxSnapshotAgeMs`. Request handlers read only the newest stored version for their exact audience. Missing snapshots return `UNAVAILABLE`. An ageing snapshot becomes `DELAYED`. A producer gap or conflicting identity immediately marks the resource `GAP` without exposing event IDs to readers. A missing positive version can arrive late without regressing the watermark. A sparse producer sequence requires upstream cursor reconciliation. Quarantined conflicts require investigation. A snapshot stored with a gap needs a new complete version. Refresh failures leave prior data subject to its original age limit.

Content emits only `content.withdrawn`. A withdrawal at version three can follow a draft and scheduling command with no predecessor events. For this source alone, bind `readContentOperation(scope, ref)` to the source writer's `getContentOperation` under the current authority of the originating editor. Supply the exact source, subject, entityVersion and eventId plus up to 256 ordered command references. Each reference must independently resolve to a committed creation, revision or scheduling receipt for the same item and its expected version. Missing, conflicting or unauthorised evidence cannot close a gap. The worker rechecks the cursor before recording a verified prefix and proof digest. Actual event history remains unchanged. After repair, a higher warehouse snapshot version is required before exports can resume. Other producers require their real predecessor events or a separately approved source proof.

The outlet benefit read requires the same outlet, day, version and UTC source clock as a `CURRENT` daily report. Supply `readOutletBenefits` and a requester authorised for that operation at refresh time. The view must return disjoint ledger allocations with a stable component ID. Split partially disputed amounts at source. Identical duplicates count once, collisions fail, and only confirmed allocations net of reversals contribute. A fully reversed voucher contributes no redemption. Only totals persist. An absent benefit view cannot silently return zeros.

Exports require a complete current snapshot. Claims check the expected version. A temporary sealed file is limited to 1 MiB and expires after 15 minutes. Each claim lasts at most two minutes and ends by file expiry. Download rechecks the current snapshot and authority. The winning access removes both references at commit. After a lost response look up the export ID. An accessed export needs a new explicit request.

The optional `wakeExport` callback receives only the tenant, campus, resource and export ID after a queue commit. A status read of a queued job wakes the worker again. The pilot runs a scoped worker against its synthetic aggregates. A failed wake leaves the job queued for a later check. The callback grants no permission to claim or download a file.

## Delivery and verification

For each of `native-bigquery` and `rmz-consumer`, compare unique event IDs and digests independently. A receipt means accepted locally. It does not certify either sink. Split large windows before 10,000 expected or 20,000 observed rows. Set `window.catalogue` to the exact client, release and catalogue ID to reconcile that entry separately. Pass only receipts for the same selection. Its indexed digest separates the checkpoint from the resource-wide total. Recover by comparing the saved window again and replay only missing, still-authorised IDs to that sink. Do not replay conflicts.

Run from the repository root.

```sh
node_modules/.bin/tsc -p services/reporting --noEmit
node_modules/.bin/vitest run services/reporting/tests --maxWorkers=1
node_modules/.bin/tsx tests/postgres/run.ts reporting
node_modules/.bin/vitest run tests/postgres/durability.pg.ts --config vitest.pg.config.mts -t reporting
```

The tests use synthetic analytics and a disposable private PostgreSQL cluster. Live warehouse views, allocation mapping, subscriber delivery, production scheduling, retention and deletion, query budgets and measured throughput under the shared transaction lock still require integration and acceptance.
