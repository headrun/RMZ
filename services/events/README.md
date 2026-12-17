# Events · S12

[PRD-26 and PRD-27, W-24](../../specs/services/events/README.md) cover Employee
bookings, Partner Portal publication and commercial reporting, and assigned
organiser or Front Office admission. Events owns the seat and ticket. Finance
owns the obligation, terms and payout. Access owns pass validation.

## PostgreSQL writer

Install [000](../../packages/db-core/migrations/000.sql),
[001](../../specs/services/events/001.sql),
[002](../../packages/db-core/migrations/002.sql) and
[003](migrations/003.sql) in order in the private PostgreSQL 16 database.
The migrator registers the restricted login for `events` and applies the shared
runtime grants described in the [integration agreement](../../docs/architecture/POSTGRES.md).
The final migration grants only domain reads, explicit inserts and lifecycle
column updates. All existing forced row policies, triggers and keys remain active.

Use `createPostgresService(options, persistence).dispatch(call)` for all eleven
public operations. Supply a writer pool, a stable externally managed 32-byte key
and an authorisation verifier for the exact permission. Recheck Identity against
its current writer, including employment, resource, grant, shift and session.
Use `createService(options)` only for isolated in-memory tests.

The transaction lock serialises writers for one tenant and campus. The repository
stores each listing, ticket, agreement, obligation binding, funding decision,
processed message, admission, revocation, operation and scan index entry separately.
Each transaction rebuilds the per-event ticket index from canonical registrations.
The server derives cursor keys from the scoped secret. The runtime binds encrypted
receipts to the original operation and duty. A replay returns the historical
receipt after authorisation. A receipt never grants another admission.

In the same transaction, the trusted handler projects approved changes into the
constrained Events tables. It binds the transaction-local writer role to the
organiser resolved from the listing or approved publication. The original actor,
grant, site and shift remain bound. The handler restores the caller's role and
resource before the common audit and outbox writes. A failed projection rolls
back the entire transaction. Event locks precede ticket mutations. PostgreSQL
checks version, windows, capacity, one active seat and person, and one validation,
scan and obligation per ticket. A successful admission publishes one
`ticket.admitted` envelope keyed by registration ID. The pass presentation
stays out of storage and diagnostics.

## Worker boundary and recovery

Only the trusted server may call `run(actor, workerPermission, work)`. Require an
`events-worker` duty with the `events.worker` permission and the assigned organiser
as resource. Bind calls to that same tenant and campus. Never expose the instance,
transaction context or connection to a client.

- Use `receive` for authenticated Finance and Identity messages. Deliver revocations
  to each affected organiser. The scoped inbox recognises duplicate messages and
  rejects changed bodies for an existing message ID.
- Use `paymentSource` for the authoritative hold and `expireHolds` for deadlines.
  The worker rechecks availability under the transaction lock. Late funding cannot
  reopen a closed seat.
- Read `fundingDecisions` by registration. After commit, reconcile each pending
  obligation with Finance using the original decision ID and expected version.
  Retain the same ID on retry and reconcile an uncertain response before any
  further effect. A reversal stays pending until verified evidence arrives.
- Use `admissionEvents` for scoped recovery. The common outbox owns publication.
  An uncertain scan requires `getEventOperation` under fresh authority. Use a
  fresh presentation for a proven miss.

Adapters must supply verified, current records. Pass resolution is a lookup
bound to the scan, holder, event and door. The handler makes no payment, payout
or physical entry call. Production provider connections, outbox delivery,
cross-service reconciliation, installed readers and sustained-load performance
remain integration and acceptance work. The scoped transaction lock prioritises
correctness and still needs throughput measurements.

## Local checks

From the repository root, run the synthetic service tests and the private
PostgreSQL harness.

```sh
node_modules/.bin/tsc --noEmit -p services/events/tsconfig.json
node_modules/.bin/eslint services/events --max-warnings=0
node_modules/.bin/vitest run services/events/tests --maxWorkers=1
node_modules/.bin/tsx tests/postgres/run.ts events
```

The harness starts an isolated local cluster, reconnects with fresh runtime pools,
and exercises scoped reads, replay, denial, competing bookings and doors, direct
seat constraints, rollback, funding, delayed payment, refund, cancellation and
revocation. It uses fictional identities and finance and reader evidence.
