# Bookings

S11 serves employee amenity and wellness bookings, site administration and the lobby queue. See the [service contract](../../specs/services/bookings/README.md) and [storage agreement](../../docs/architecture/POSTGRES.md).

## Storage and authority

Use `createPostgresService(options, persistence)` for the persistent service. Supply a writer pool with a non-owner, non-BYPASSRLS runtime role, a stable externally managed 32-byte key and a writer-backed `verify(actor, permission)`. Supply `checkGrant` for current grant status, employee employment ID and site admin MFA. The local `createService` fixture is process-local.

The migration owner applies the common 000, Bookings 001, records 002 and Bookings 003 migrations in order. The schema targets a new database. An existing installation would need a verified employment, physical inventory, legacy revision and occupancy backfill before adopting the new constraints.

The gateway calls `dispatch`. Employee access uses the active principal and employment within the assigned tenant, campus and tower. Employee SQL reads and writes require the matching transaction-local employment. A renewed session may query current status and cancel a qualifying booking. Confirmation checks the original grant and revision. Use a fresh status lookup after a lost acknowledgement. Confirmed bookings in the active lobby shift's tower omit member and payment details.

A numbered physical slice, its owner and quota are fixed for each interval. Exclusive resources have one unit. PostgreSQL excludes overlapping slices across tenants and writers. Partial unique indexes guard each active claim. A trigger exposes occupied ordinals without exposing other members. A booking retains its original ID through hold, commitment and closure. Commands, audit, occupancy, encrypted recovery records, receipts and the confirmation outbox share one transaction.

## Worker jobs

Call `run(actor, permission, async worker => ...)` with the current scoped worker authority. Await the job inside the callback and propagate failures. Worker methods are private.

| Role | Required permission | Work |
| --- | --- | --- |
| booking-inventory | bookings.inventory | Call `installInventory` to provision verified slices, including reserved legacy allocations. Use `loseInventory` on lost proof. |
| booking-legacy | bookings.legacy | Call `installInventory` after allocation to import original reservations. Handle `onDeparture`, inspect `legacyCases` and submit verified `onLegacyClosure` updates from the original owner. |
| booking-recovery | bookings.recovery | Run `runExpiry` regularly and after pauses or proof loss. Handle `onFunding`, `reconcileBooking`, `pendingDecisions`, `onDeparture` and explicit `recordFulfilment`. |
| outbox-publisher | events.publish | Read committed confirmation envelopes for the matching tower with `outbox`. |

The trusted transport checks the producer, envelope and scope before passing a notice. Include its original `eventId` to record the inbox receipt. A changed payload under that ID fails closed. Direct calls without transport IDs rely on the booking state and authoritative lookup. Route departure to both owner roles for each affected tower. A legacy case stays open until the original owner verifies closure.

Dedicated inventory requires proof that the other system blocked it. Synced inventory requires a healthy feed. Provisioning inserts paused stock at version 1, then publishes eligible slots at version 2. Clients read the current version. Holds use the PostgreSQL clock with a default five-minute window capped by evidence expiry and slot start. The provisional cancellation rule permits cancellation before start.

The trusted `lookupFunding` adapter must scope the payment to the member, tower and booking ID, including for zero-cash obligations. Confirmation requires a verified full amount and a receipt. Send ready `pendingDecisions` to Payments through `recordFundingDecision` using the original decision ID. Resolve missing or uncertain outcomes through `reconcileBooking`. A late capture cannot restore a closed claim.

## Verification and limits

Run from the repository root.

```sh
node_modules/.bin/tsc -p services/bookings --noEmit
node_modules/.bin/eslint services/bookings/src services/bookings/tests --max-warnings=0
node_modules/.bin/vitest run services/bookings --maxWorkers=1
node_modules/.bin/tsx tests/postgres/run.ts bookings
```

The PostgreSQL 16 harness uses synthetic inputs, a private local socket and fresh runtime pools. The shared repository serializes mutations per service, tenant and campus. This adapter hydrates the visible tower rows for each transaction. Production capacity, policy sign-off, schedules, live identity, payment and legacy integration, event transport and device acceptance remain unverified.
