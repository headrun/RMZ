# Runner delivery · PRD-14 · W-19

[Service specification and transitions](../../specs/services/runner-delivery/README.md) · [Contract source](../../packages/contracts/runner-delivery/index.ts) · [PostgreSQL migration](../../specs/services/runner-delivery/001.sql)

`createPostgresService(options, persistence)` uses the private PostgreSQL 16 database. `createService(options)` is an isolated in-memory alternative for local tests. The shared `dispatch` implements all eleven v1 operations through `@rmz/service-runtime`. The gateway supplies verified authority. Inject `isCurrent(actor)` to confirm current Identity writer authority, including grant, duty, resource and permission. Missing checks fail closed. The service also rechecks after asynchronous lookups and rejects replies from an earlier assignment or version.

- The runner uses a current shift at the granted outlet. A canonical principal can hold one job across grants and campuses. Claims, release, pickup, transfer acceptance and completion check capacity and version in the same transaction. A failed handover preserves custody. After pickup a new holder must accept a directed offer.
- Employee progress requires the owning principal and order resource. A deployment can opt into `mayTrackOrder` to prove the exact desk order from an authenticated outlet grant using Food. The database then binds that one read to the order and checks the customer and outlet again. On-duty outlet staff can track only their own outlet. Only the assigned runner can resolve a destination. The service keeps the opaque reference and never caches tower, floor or desk.
- During a transfer, `loadShift` and the candidate check in `isCurrent` receive the proposing actor. A nomination requires a distinct eligible shift and principal. Only an independent request by that exact recipient can accept custody. The destination stays with the current holder until acceptance.
- Every command needs a fresh high-entropy operation ID. Reuse it for an identical authorised retry. If a response is lost, call `getDeliveryOperation` first. Recover a committed receipt, wait on pending work, or revalidate custody before a new action on missing work. Route ambiguous references to staffed review. A different operator requires explicit `canReconcile` approval for that operation.

## Private integration points

The gateway must never expose these methods. Authenticate each producer and worker before invocation. Bind workers to a single tenant, campus and outlet. The permission prefix is `runner-delivery.`. See [Options](src/model.ts) for callback signatures.

| Endpoint | Required authority and behaviour |
| --- | --- |
| `consume(event, worker)` | `delivery-worker` with `consumeDeliveryEvent`. Parse the canonical CloudEvent and producer payload. Ignore pickup. Confirm desk readiness, destination, customer and funding via Food’s `loadOrder` with `food-ordering.loadOrder`. Duplicate events and orders return one delivery ID. Investigate conflicting payloads. |
| `consume` for Identity | Grant revocation or employment-scoped `offboardedGrants` releases unpicked jobs. Physical custody stays open. Deliver the event to each affected outlet worker. |
| `recoverCustody(worker, caseId, proposal)` | `delivery-worker` with `recoverCustody` can nominate a successor for a revoked holder under an audited case. `loadShift` resolves an eligible runner. The worker cannot accept or complete. |
| `outbox(publisher)` | `outbox-publisher` with `publishCompletions` reads scoped copies of completion events. Consumers deduplicate by event ID. |
| `verifyDelivery(ref, deliveryId, completedAt, worker)` | `delivery-worker` with `verifyDelivery` checks the exact scoped terminal record for Food and Finance. |
| `readAudit(worker)` | `delivery-worker` with `readDeliveryAudit` can inspect scoped transitions, destination access and successor reconciliation. |

Inject `loadDestination` for the protected Workplace lookup. Reconfirm the assigned job and duty there before disclosing the agreed desk. Inject `clock` for deterministic UTC tests. No production fixture defaults are provided.

## Storage and transaction boundaries

Install [common tables](../../packages/db-core/migrations/000.sql), [delivery jobs](../../specs/services/runner-delivery/001.sql), [encrypted records](../../packages/db-core/migrations/002.sql) and [grant bindings](migrations/003.sql) in order. Bind the non-owner runtime role to this service as described in the [PostgreSQL agreement](../../docs/architecture/POSTGRES.md). Migration 003 assumes the fresh baseline. Existing jobs would require verified destination and grant backfill before enforcing the new constraints.

Inject the restricted pool, external 32-byte key and active-writer `verify` callback through `persistence`. Each transaction rebuilds the order and active-runner indexes from the same authorised `delivery_jobs` rows. SQL enforces immutable order identity, one active assignment across campuses, expected version, explicit transfer, exact grants and a terminal server timestamp. The proof lookup reads this committed row directly under the verified worker scope. It avoids a reverse service lock when Food verifies completion.

The durable runtime commits the scoped command result, transition audit and one `delivery.completed` outbox row with the job. Per-event inbox digests, grant revocations, minimal reconciliation receipts and the detailed handover history use separate encrypted records. A replay rechecks current custody. A successor can receive an approved historical receipt without gaining job access. The service never places the actual desk location in the receipt or event.

## Verification and limits

From the repository root run `node_modules/.bin/tsc -p services/runner-delivery --noEmit` and `node_modules/.bin/vitest run services/runner-delivery --maxWorkers=1 --coverage --coverage.include='services/runner-delivery/src/**/*.ts' --coverage.reportsDirectory=services/runner-delivery/coverage --coverage.thresholds.lines=80`.

Run `node_modules/.bin/tsx tests/postgres/run.ts runner-delivery` to exercise a disposable PostgreSQL 16 cluster as `rmz_runtime`. The suite reconnects through new pools, replays commands, races competing assignments and completions, denies stale grants, recovers after staff change, and forces rollback after the handler loses authority. The cluster remains running between pool restarts.

These checks use synthetic data. The current repository serialises transactions within a campus and loads scoped records. Peak throughput, failure during database promotion, independent message publication, live Identity, Food and Workplace adapters, physical-device handover and RMZ approval remain unverified.
