# Mobility service

PRD-06–09 · W-02, W-06, W-09, W-17 and W-18. See the [service specification](../../specs/services/mobility/README.md) for actor permissions, guest checkout and pending-payment rules. The [canonical contract](../../packages/contracts/mobility/index.ts) defines the public operations.

## PostgreSQL entry point

Use `createPostgresService(options, persistence)` from [src/index.ts](src/index.ts) and pass gateway requests to `dispatch`. The separate `createService(options)` has instance-local state and supports deterministic tests. No built-in boot path selects a provider or provisions production data.

1. Install the DB owner's common 000 migration, Mobility 001, the encrypted repository 002 and [003](migrations/003.sql) in that order in a private PostgreSQL 16 database. The integration harness provisions a non-owner `rmz_runtime` role, binds it to Mobility and grants only the required privileges. 003 assumes that setup. Every table has forced row-level security.
2. Supply a writer pool, an externally managed 32-byte repository key and the active writer verifier. The verifier checks current principal, role, resource, grant, permission, tenant, campus and shift on every transaction. The domain's `current` check must enforce object and visitor entitlements, including a post-checkout allowlist. Identity, staff assignments, pricing, fresh EV inventory, accepted observations and meter readings come from injected trusted functions. These functions must read already verified evidence. Keep network calls outside the transaction.
3. Provide approved initial inventory for each facility. A first successful transaction seeds only the verified tenant, campus and resource. Later processes load persisted entities even if launched without the seed. Missing or inconsistent links fail closed. The live writer uses encrypted per-entity records and the relational claim index. The design tables in 001 remain available for a separately reviewed migration. Do not operate a second writer on them.
4. The shared runtime serialises one tenant and campus per service. 003 adds campus-wide uniqueness for active vehicle, bay and EV slot claims across those locks. It also guards passage, provider session, obligation, receipt and invoice reuse. Only confirmed departure frees a parking bay. EV availability probes use a rolled-back insert against authorised canonical slot IDs, exposing no claimant identity. The operator must publish one non-overlapping canonical schedule across tenants. This correctness-first path loads scoped records and probes slot keys on the writer. Peak-load and replica-failover evidence remain open.

## Guest parking and checkout

At guest admission, the trusted vehicle observation includes `visit` from Visitors' current `lookupVisitEntitlement`. The service binds the guest, visit, member, entitlement, tower and validity window to the encrypted parking row. An unlinked legacy row remains available to assigned staff. Guest access and payment proofs fail closed.

The gateway verifies the original Identity authority. Supply `visitorAccess(actor)` from that exact grant's verified, request-local Visitors evidence. For an active visit the grant resource is the member ID. After checkout use `lookupOutstandingVisitEntitlement` and a grant for exactly one parking session. This permits `getParkingSession`. An outstanding RETURN also permits `getValetPin` under the delivery restrictions below. Internally the service reads the original facility while preserving the caller grant and resource in the audit and replay checks.

The following private lookups use `run` with the original tower, exact permission and corresponding service role. Public routes and the generic Mobility worker have no access. The Identity and Visitors callers must establish current membership or checkout with Visitors. Mobility verifies the original link and current parking state.

| Role | Permission | Returned evidence |
| --- | --- | --- |
| `identity-and-tenancy` | `mobility.resolveActiveParking` | The original visitor payment obligation, session revision and window for a separately scoped active payer grant. |
| `visitors-and-parcels` | `mobility.resolveOutstandingParking` | A valet return requested or visitor charge opened by checkout. The original visit end caps expiry, as does PIN expiry for returns. |
| `payments-and-finance` | `mobility.resolveParkingFunding` | The exact original obligation, current version, payer, amount breakdown and state. Only UNPAID and REQUESTED permit payment. PENDING and ESCALATED are status-only. |

Settlement, handback or expiry closes the corresponding proof. Host billing and zero balances never confer visitor payment rights. A new charge or request after checkout cannot confer residual rights.

## Worker and recovery boundaries

Use the private `run(actor, 'mobility.worker', callback)` only with a separately verified `mobility-worker` grant. All worker methods reject a different facility, tenant or campus. No worker method belongs on a public route.

- `work(scope)` returns durable intents. Match each by action and obligation, or by session for the exit event. Treat these records as history. Reconcile the original business key and current state before any dispatch. The runtime inserts `parking.exit-authorised` in the CloudEvent outbox in the authorising transaction. It carries only the session, obligation and settlement status.
- `applyFunding` takes canonical Payments evidence. `confirmDeparture` requires authenticated physical passage evidence independently of funding. Unknown money stays pending. Only verified nonpayment after release creates a payment request. `escalateUnpaid` records a single Finance escalation after the recovery window. The scheduler owns that window. `expireHolds` processes a single scoped inventory. Late settlement creates one reversal intent without taking a replacement hold.
- `pendingPins` lists opaque delivery IDs. `claimValetPin` releases one transient owner-bound PIN to the trusted delivery worker after the session commits. Use its delivery ID as the stable provider key. Never log, cache or journal the PIN. A lost claim acknowledgement requires provider lookup or staffed review. Another claim returns UNKNOWN_OUTCOME. Failed guesses persist across restarts. Correct handback consumes custody. A change of operator needs explicit acceptance.
- Repeated public commands use the original high-entropy operation ID. The runtime checks its encrypted receipt against the current grant, session and shift. After handover use `getMobilityOperation` under fresh authority. Do not replay prior scans or PINs. Missing evidence stays in review until non-receipt is independently confirmed.

## Headrun evaluation

The [pilot adapter](../../tools/headrun/options/operations/mobility.ts) uses synthetic observations, a simulated exit sensor, a meter simulator and the private Payments service. It operates only in the Headrun pilot. No vehicle, hardware or money moves.

- Employee drop-off records acceptance of terms. The assigned valet must separately identify the vehicle and confirm a free bay. The owner requests retrieval. After any handover is explicitly accepted, the current custodian marks the car ready. Only the requesting owner session can reveal the six-digit in-app PIN. A provider cannot claim that delivery. The challenge expires after twelve hours or locks after five failed attempts. Handback consumes it. Never cache the response or put the code into an operation journal.
- Employee vehicles A, C, E and G simulate a successful automatic charge. B, D, F and H simulate a timeout. After authorised release and confirmed failure, the customer can settle the original obligation. Guest observations use `entry-guest` for payment before exit or `entry-guest-late` for a release exception. A repeat observation carries the corresponding prior departure, waiting drop-off or current session reference. The database enforces one use for each passage.
- Type 2 and CCS2 units offer 30, 60 and 90 minute windows. A five-minute hold ends at the slot start, or at the slot end for an eligible walk-in. Each active simulated meter sample advances energy by one minute at nominal power, bounded by the window capacity. Interruption pauses the meter.
- Prepaid reservations default to ₹30 per hour for Type 2 and ₹50 per hour for CCS2. A current receipt is required before confirmation and the final invoice covers the reserved window.
- Metered reservations require an advertised rate, ₹18 per kWh for Type 2 or ₹25 per kWh for CCS2. Confirmation leaves the original obligation unpriced. Mobility multiplies cumulative Wh by the reserved rate and rounds half up to the nearest paise. Only a matching final invoice opens payment. Payments binds the immutable meter evidence to that obligation. Zero energy requires a receipt without a debit. Replaying a stop or a settlement retains the same bill.

Confirm policy, account mappings and settlement windows before rollout. Provider delivery, production credential management, scheduled workers, broker transport, physical devices, load tests and independent RMZ approval are outside the local evidence.

## Checks

Run from the repository root with the pinned tools.

```sh
node_modules/.bin/tsc -p services/mobility --noEmit
node_modules/.bin/eslint services/mobility/src services/mobility/tests --max-warnings=0
node_modules/.bin/vitest run services/mobility --maxWorkers=1
node_modules/.bin/tsx tests/postgres/run.ts mobility
NODE_ENV=test node --import tsx --test tools/headrun/options/operations/mobility.test.ts
```

The [private cluster test](tests/durability.integration.ts) requires local PostgreSQL 16 and an unprivileged user. It runs every public operation, closes and reopens pools, drops the seed and tests durable replay, denied authority, occupancy, cross-tenant contention, custody, failed PIN limits, delayed charges, escalation, outbox uniqueness, hold replacement and meter recovery. Its identity and provider evidence is synthetic.
