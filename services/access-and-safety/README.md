# Access and Safety · S03

This service implements the 18 operations in the [shared domain](../../packages/contracts/access-and-safety/index.ts). See [W03](../../specs/services/access-and-safety/README.md) for actor and resource boundaries, PRD-05, PRD-30, PRD-31 and W-14 to W-16.

## PostgreSQL integration

Use `createPostgresService(options, { pool, key, verify })` and expose only `dispatch` to the gateway. The [repository agreement](../../docs/architecture/POSTGRES.md) describes the dedicated non-owner runtime role, private database and externally supplied 32-byte key. Apply migrations 000, 001 for Access and Safety and 002 in order, then bind the runtime role to this service. The in-memory `createService(options)` is for local tests and loses its state at restart.

Each transaction opens one tenant and campus with fresh writer verification, including retries and worker calls. `verify(actor, permission)` must consult the current writer without taking the same service lock. The runtime serialises by service, tenant and campus and writes changed, versioned records under forced row-level security. The encrypted `rmz_records` collections own individual domain rows and unique business-key indexes. The service does not maintain a second copy in the W03 specialist tables. Proof and scan indexes resolve by ID to one credential or decision, including any physical crossing. Patrol assignments and incident transfers retain the original duty, principal and shift.

Recovery uses the runtime's encrypted receipts and audit plus domain operation references. Credential issuance returns its presentation reference once. Only the digest is retained in the domain, and a repeat issuance returns `UNKNOWN_OUTCOME`. Look up the original operation with `getAccessOperationStatus`. A verified successor can recover the identifier after transfer. Scan retries require the original operator session and a still-valid decision. Intentional denied scans preserve the gate exception. Lost authority after a positive decision rolls it back. A cached SOS acceptance cannot disclose a stale or corrected location.

## Trusted inputs

Configure [site records, a clock and dependencies](src/model.ts) explicitly. Use one site record per tenant and campus, with its response team, readers, duties, rounds, location freshness and escalation interval. A grant cannot supply the reader purpose or target team. Callbacks inside the service must use trusted, current, synchronous local checks and projections. Keep network effects outside these transactions.

- `active` verifies the session, grant version, shift, permission and resource, including MFA and campus-wide authority for site administrators. `onDuty` resolves current guard assignments. The optional `successor` callback authorises reference-only recovery after a verified transfer.
- `entitlement` and `eligible` resolve the holder and check the live grant, membership, approval, time window and revocation. Match an employee's authenticated UID to the holder and grant resource to the independently verified employment ID for pass, entries, SOS and alerts. Visitor grants can bind to a visit member.
- `provision` materialises a locally issued or pre-staged, unique, short-lived credential and presentation reference for one scan of the campus pass. Configure `verifyScan`, `vehiclePresentation` for pre-approved vehicles and `passage` for trusted reader evidence. Only a bound `access-reader` records a crossing. The decision lasts at most 30 seconds and never outlives the proof, pending equipment trials. `verifyCheckpoint` must bind each proof to its checkpoint, duty and round.
- `campaign` supplies an approved template and campus audience with canonical recipient IDs. Each receiving partition independently authorises the approved template and its local recipients.

## Private workers

Use `run(actor, permission, work)` with the verified tenant and campus and exact permission `access-and-safety.<method>`. Do not retain the transaction instance. Only the named roles and resources can use these methods.

| Methods | Role | Resource |
| --- | --- | --- |
| `resolveVisitorValidation` | `visitor-worker` | Original operator's reader ID |
| `processEscalations` | `access-worker` | Response team ID |
| `consumeIdentity`, `outbox`, `recordBroadcastDelivery`, `receiveBroadcast`, `reconcileBroadcast` | `access-worker` | Campus ID |

The Visitors worker supplies the original operator's current authority and validation ID. Visitors owns the arrival and host notification. Consume authenticated Identity events to persist revocations. SOS creation publishes a minimal `incident.created` event and stores dispatch intents atomically. A missing roster adds staffed escalation. Schedule escalation independently of devices. Delivery receipts cannot acknowledge an SOS.

Read `outbox` under each tenant's own authority and deduplicate dispatches and broadcasts by intent ID. For cross-tenant broadcasts at the same campus, route signed `broadcastHandoffs` to the approved destination worker. It verifies the audience and template before creating local targets. Record each delivery there, then send signed aggregate `broadcastReports` back to the origin for reconciliation. The origin retains opaque references and counts for other tenants. Recipient identities stay in their own partitions.

## Verification and limits

From the repository root run

```sh
node_modules/.bin/tsc -p services/access-and-safety --noEmit
node_modules/.bin/eslint services/access-and-safety/{src,tests} --max-warnings=0
node_modules/.bin/vitest run services/access-and-safety --maxWorkers=1
node_modules/.bin/tsx tests/postgres/run.ts access-and-safety
```

The [private PostgreSQL 16 exercise](tests/durability.integration.ts) uses synthetic records, independent instances and fresh connection pools. It covers all operations, scope isolation, lost replies, revocation, racing scans, crossings, assignments and patrols, transfers, escalation, and signed broadcast reconciliation.

Production work still includes scheduling, remote provider intents and delivery adapters, key rotation, retention and erasure, and performance measurement under campus contention. Historical gate health and duty snapshots require a source feed. Past views show unknown gate condition and omit live duty rows. Local tests provide no live reader, Wallet, NFC, positioning, notification, physical-device or RMZ acceptance evidence.
