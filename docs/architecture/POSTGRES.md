# PostgreSQL service persistence

All thirteen private services export `createPostgresService(options, persistence)`. The [deployment runtime](../../packages/platform-runtime/README.md) selects the matching implementation, checks the PostgreSQL writer and rejects an unintended service binding. The gateway has no database credentials. The older `createService` factories support fast, isolated examples and unit tests. They do not provide persistence.

## Request and recovery path

1. An authenticated request enters the [Fastify gateway](../../services/api-edge-bff). A private service verifies the calling workload and delegated identity. Its [request parser](../../packages/service-runtime/src/dispatch.ts) checks the operation, scope and schema. Only the two approved Identity bootstrap operations can start without a signed-in user.
2. The [service runtime](../../packages/service-runtime/src/durable.ts) checks current authority before opening the database transaction, after acquiring the scope lock and before commit. The deployment supplies a verifier that reads current authority independently. A service must also check ownership of each object. The database scope alone cannot prove an employee owns an order.
3. [Database core](../../packages/db-core/src/index.ts) leases one writer connection and uses transaction-local PostgreSQL settings for tenant, campus, actor, role, shift, resource, grant and version. The login must be a restricted non-owner. [Forced row-level security](../../packages/db-core/migrations/002.sql) verifies the registered login, service and scope. An explicit transaction keeps settings local when a pool reuses a connection.
4. The [repository](../../packages/db-core/src/records.ts) loads scoped entities into a fresh handler. It stores separate, versioned records. The [codec](../../packages/db-core/src/record-codec.ts) authenticates encrypted values with AES-256-GCM, derives independent keys for distinct uses and uses HMAC indexes. A protected, stable 32-byte service key must come from the deployment. There is no default key. Do not treat the SQL outbox, projections, routing fields or audit metadata as encrypted application payloads. Use only the approved minimised fields.
5. The [transaction coordinator](../../packages/service-runtime/src/transactions.ts) validates outputs, writes only changed records and commits the command receipt, applicable domain projections, audit entry and event intents together. A savepoint undoes partial work on business refusal. A specific refusal may retain an intended attempt count or expiry when its service opts in. A transport failure or a final authority veto rolls back work that has not committed.
6. A retry under the original authority must have the same request digest. One-use credentials cannot be recovered from replay. If the commit acknowledgement is lost, resolve the opaque reference using a fresh authorised status read. A new operator needs explicit custody. A post-commit wakeup may fail. Only a durable intent and a verified downstream acknowledgement demonstrate delivery. Use the [publisher](../../packages/events/src/publisher.ts) for leases, bounded retry and controlled dead-letter replay.

### Guest access after checkout

The [Identity projection](../../services/identity-and-tenancy/src/visitor.ts) ties a member to the invitation and original tower. During a visit, the issuer must explicitly allow food outlets and parking. Paying for parking requires a separate grant tied to the ticket and obligation. On checkout, retire the visit session, entry pass and dependent permissions. Exchange fresh one-time proof for one outstanding service at a time. [Visitors](../../services/visitors-and-parcels/src/visits.ts) rechecks the member and asks the owning service whether the resource was open before exit and remains eligible at the requested version. The private reader checks the operation authorised for that transaction. A permission elsewhere in the grant cannot substitute for it.

| Recovery exercise | Access granted after checkout | Boundary checked on restart |
|---|---|---|
| [Lost item](../../tests/integration/guest-claim.integration.ts) | The claim plus a child grant for the original tower permit a status read. [Workplace](../../services/workplace-services/src/guest-claim.ts) withholds ownership details and evidence. | A new revision needs fresh authority. Return and expiry end access. |
| [Food order](../../tests/integration/guest-order.integration.ts) | Read the named order. Pickup uses a code delivered separately before exit. | A second guest cannot read the order. The link cannot issue a code, create a payment or start another order. Collection ends access. |
| [Parking and valet](../../tests/integration/guest-parking.integration.ts) | Check an existing return or settle an eligible released ticket through separate grants. | The wrong member and stale revisions are denied. A pending attempt cannot be charged twice. Handover or settlement closes the corresponding access. |

The [order exercise](../../tests/integration/guest-order-owners.ts) reads a versioned Finance receipt before entering the Food transaction. Refresh it after a funding decision. This lets Finance check the order without the two services waiting on each other's locks. The exercise runs status and reconciliation concurrently and rejects an outdated receipt. The [runtime bindings](../../packages/platform-runtime/README.md#guest-access-and-owner-evidence) must supply current owner evidence and the [portal](../../apps/web/visitor/README.md) must recheck the version. Synthetic exchanges and payment results still require live integration tests.

## Install and verify

The [platform inventory](../../specs/platform/platform.json) assigns a separate logical database to each service on one of two primaries. Each database has a separate owner and restricted application identity. For a fresh installation, apply the following in order.

| Order | Location | Purpose |
|---|---|---|
| 000 | [Common SQL](../../packages/db-core/migrations/000.sql) | Scoped audit, outbox, idempotency and inbox |
| 001 | [Domain schemas](../../specs/services) under each service | Domain relations and policies |
| 002 | [Record storage](../../packages/db-core/migrations/002.sql) | Service login registry, encrypted entity store, indexes and forced policies |
| Binding | Register only the actual login for the service | Grant connection, schema access and the required table or column privileges. The runtime must never own the database or tables. |
| 003 | [Service extensions](../../services) when present | Eleven services add relational checks or projections. Access and Visitors use 000–002. |

The [offline generator](../../packages/db-core/README.md) emits a phase at a time. It never connects to PostgreSQL. Generate a manifest first, then compare the SHA-256 of each emitted file with that manifest. Send only the correct phase to the responsible operator for review. The example uses a synthetic project identifier.

```sh
pnpm --silent database:plan iam synthetic-rmz
pnpm --silent database:plan iam synthetic-rmz sql-b install bookings
```

The [two-primary rehearsal](../../packages/db-core/tests/provision.integration.ts) installs all thirteen databases with separate owners, checks activation prerequisites and tests 156 foreign service connections and 26 maintenance connections. The IAM names are simulated. Check actual IAM membership, Cloud SQL maintenance database privileges and availability of required extensions before adopting the script.

The [local harness](../../tests/postgres/harness.ts) uses separate disposable clusters. Its repeated role name is scoped to one cluster. Do not reuse its scratch login or trust configuration in a shared instance. Generated SQL for an empty database is insufficient for a populated deployment. Any upgrade must reconcile historical records, schema versions, grants, existing receipts and keys with the original owner and verify rollback on an isolated copy first.

Run as an unprivileged user with PostgreSQL 16.14 and the [workspace toolchain](../CI.md).

```sh
pnpm test:durability
pnpm test:durability bookings
pnpm test:database-recovery
pnpm test:postgres
```

The [service matrix](../../tests/postgres/run.ts) calls each domain's durability exercise. At the first requested restart, the [recovery helper](../../tests/postgres/reopen.ts) closes the application pool, dumps the committed synthetic data and restores it into a second database in the same local cluster. It compares row counts and order-independent SHA-256 digests for every public table. It disables connections to the source, checks that the original application login can no longer open it, and continues the exercise on the restored writer. Later restarts reuse the restored database with fresh pools. The Vitest coverage run exercises ordinary pool replacement independently. Independent inspection of committed audit rows requires all 225 distinct public permissions. Both Identity bootstrap actions share one permission. This check cannot distinguish them by audit action alone. [Contract tests](../../tests/contracts/README.md) check 226 individual operations. The [platform test](../../tests/platform/boot.integration.ts) checks routing to the intended verifier, every foreign database binding and a tenant portal round trip. A route reaching a verifier alone is insufficient evidence of an allowed business effect.

The [complete SQL suite](../../tools/ci/database.mjs) includes restart, concurrent action, migration, delivery and recovery exercises. The [first restore](../../tests/recovery/README.md) covers the 000–001 baseline. The [durable restore](../../tests/durable-recovery/README.md) checks all applicable migrations, the schema, grants, scoped decryption and one Runner replay. See the [verification record](../STATUS.md#verification-record) for fixture counts. Neither rehearsal copies a live database.

## Remaining operational work

- One service, tenant and campus share a transaction lock. Rehydrating scoped collections can grow expensive even when one entity changes. Benchmark the 4-vCPU primaries under the agreed mix, measure lock waits and SQL pool usage, then narrow hot lookups and contention boundaries while retaining the same invariants.
- Prove rotation and restoration of managed keys, retention and erasure for each representation, including recovered backups. Reconcile selectively restored state against financial, partner and delivery records before re-enabling workers.
- Validate the actual Cloud SQL identities, separate primary pools, network, reconnect behaviour, relay scheduling and failover. Run backup recovery, regional promotion and return exercises under approved operational control. Local logical dumps are test fixtures and do not change the [managed backup policy](../MASTER_PLAN.md#21-backup-restoration-and-regional-disaster-recovery).
