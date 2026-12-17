# Visitors and parcels

This service owns invitations, visit membership, reception confirmation, checkout, cab and courier admission, and parcel custody for PRD-10–12. The [service specification](../../specs/services/visitors-and-parcels/README.md) lists the public operations and actors. The [PostgreSQL agreement](../../docs/architecture/POSTGRES.md) defines the transaction and worker APIs.

## Writers and dependencies

Use `createPostgresService(options, { pool, key, verify })` from `src/index.ts` for all 23 operations. Give the gateway only `dispatch`. The key is a stable, externally managed 32-byte value for this service. The connection must use a non-owner writer bound to this repository. Apply db-core 000, the domain 001 and db-core 002 as the migration owner. Configure the repository role and scoped privileges separately. The disposable harness demonstrates that setup.

The runtime serializes each service, tenant and campus in PostgreSQL. It checks the active actor and permission, writes encrypted command receipts and commits audit and outbox rows with the domain change. Each visit links to separate member records by ID. Each parcel retains its assigned custodian, any named incoming duty and the current version. Receipts, intent IDs, consumed scans and proofs, business keys and identity event records survive new connections. A failed collection code attempt or expiry persists its counter or audit. Other refusals cannot advance custody. Whole-scope hydration and transaction lock contention still need measurement at campus load.

Supply the writer checks and scoped resolvers in `Options`. Verify session, grant, employment, resource, permission, staff duty and administrator MFA at the applicable writer. The host check receives the original grant and version. Current meeting place, guest eligibility, outstanding service, booking, custody assignment and recipient evidence come from their owning adapters. Missing checks fail closed. The Access validation lookup can return a promise. Resolve against live authority and avoid acquiring the Visitors lock recursively through Access. Do not perform provider writes inside any callback. The synthetic direct-entry switch applies only to the local writer. Every new durable visit uses reception confirmation.

Two other entry points serve separate uses.

- `createService(options)` is a local, single-process writer for synthetic tests.
- `createPostgresReception(options)` in `src/postgres.ts` handles existing relational visits and arrivals from migration 001. It retains its event-store journal and private confirmation API. Choose a single writer and journal for a visit. The full service stores its own encrypted records and does not import or mirror the relational visits.

## Private work

Call `service.run(actor, permission, instance => instance.method(...))` only inside trusted service code. Use a current `visit-worker` grant for the exact tenant, campus and resource. The worker must request the permission in the table for the method it calls. Client inputs cannot choose a callback or a database identity.

| Method | Permission | Resource and effect |
| --- | --- | --- |
| `lookupVisitEntitlement` | `visitors-and-parcels.lookupVisitEntitlement` | Tower. Checks the member and host grant before Access issues or validates a pass. |
| `lookupOutstandingVisitEntitlement` | `visitors-and-parcels.lookupOutstandingVisitEntitlement` | Original tower. Returns current evidence for one open service after checkout. The exact authenticated transaction permission is required. |
| `confirmArrival` | `events.consume` | Tower. Checks the full committed envelope, member, reception receipt and host grant for Notifications. |
| `arrivalOutbox` | `events.publish` | Tower. Returns the scoped event history. Use the shared publisher against `outbox_events` for actual delivery and acknowledgement. |
| `consumeIdentityEvent` | `events.consume` | Campus ID. Reconciles the writer-confirmed grant or employment revocation across affected towers and gates. |
| `notificationIntents` | `visitors-and-parcels.notificationIntents` | Tower or gate. Returns durable invitation and parcel intent references. Treat the list as history and revalidate eligibility before sending. |
| `takePickupCode` | `visitors-and-parcels.takePickupCode` | Tower or gate. Releases one active challenge to a trusted delivery worker once per intent. |
| `parcelAudit` | `visitors-and-parcels.parcelAudit` | Tower or gate. Returns custody and attempt history without proof or pickup code. |

The first qualifying reception check-in emits one `visitor.arrival-confirmed` event with visit, member, host and arrival IDs. Gate scans never notify the host. Notifications can pass the delivered envelope to `confirmArrival` under the independent Visitors grant. Checkout ends pass eligibility. A guest needs fresh authority for an exact pre-existing outstanding service.

For a post-checkout link, Identity supplies the authenticated guest and invitation binding as `OutstandingLookup` with tenant, campus, visit `id`, member, guest, service kind and resource ID. The private lookup derives the original tower, entitlement ID and checkout time from the visit. The owner adapter must independently verify that full binding and return an open record with a positive current version, an opening time no later than checkout and a future expiry. The same checks run on each public `getOutstandingVisitService` read. Identity limits the new grant to the named resource and rechecks evidence on use. This lookup never reopens entry or issues a credential. Avoid calling Visitors recursively from an owner adapter.

Pickup verification stores only a keyed digest. A separate scope-derived delivery key and random intent ID reproduce the challenge for one authorized worker read after commit. Never log or journal the worker result. The public command returns an opaque intent reference. A lost acknowledgement needs status reconciliation. Use an explicit replacement for a lost or expired code. A handover offer freezes collection until the named person on the assigned shift accepts. An incoming operator needs a verified successor assignment to inspect the original operation receipt.

## Local evidence

Run these from the repository root with the reviewed dependencies installed. The integration tests require an unprivileged local PostgreSQL 16 installation and create disposable clusters listening only on private Unix sockets.

```sh
node_modules/.bin/tsc -p services/visitors-and-parcels --noEmit
node_modules/.bin/eslint --max-warnings=0 services/visitors-and-parcels/src services/visitors-and-parcels/tests
node_modules/.bin/vitest run services/visitors-and-parcels --maxWorkers=1
node_modules/.bin/tsx tests/postgres/run.ts visitors-and-parcels
node_modules/.bin/tsx services/visitors-and-parcels/tests/postgres.integration.ts
```

The full-service harness exercises all public operations, private workers, restarts, scoped denial, receipt recovery, one reception publication, handover races and a single collection. The separate relational suite covers SQL triggers and its independent adapter. Access observations, Identity authority, recipient proof and delivery are synthetic in service tests. Live integration, provider reconciliation, hardware, load testing, independent review and RMZ acceptance remain separate gates.
