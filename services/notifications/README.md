# Notifications · S02

All thirteen [contract operations](../../packages/contracts/notifications/index.ts) use the shared
service runtime. The [PRD-37 rules](../../specs/services/notifications/README.md) also apply to
trusted dispatchers, visitor arrivals and shared tablets. This service makes no provider calls.

## Persistent service

Use `createPostgresService(options, { pool, key, verify })` and expose only `dispatch` to the
gateway. Supply the private PostgreSQL 16 writer pool, a stable, externally managed 32-byte key
and a current writer check for each actor and exact permission. Install common schema 000,
[Notifications 001](../../specs/services/notifications/001.sql), records 002 and
[grants 003](migrations/003.sql). Bind the non-owner runtime role to `notifications` as in the
[shared harness](../../tests/postgres/harness.ts). Keep `createService(options)` for in-memory tests.

Each transaction loads one tenant and campus under the shared service lock. Bindings, consumed
registration references, message lifecycles, attempts and receipts occupy individual encrypted
records. The service rebuilds the installation, business key and hint indexes from those records.
A message holds ordered attempt IDs. An attempt records its message ID. Lookup and receipt updates
resolve these references again after restart. Command receipts and audit commit with the changes.
The service rechecks binding ownership and validity before returning a prior registration.

- Supply `active(actor, operation)` to check current authority on dispatch and replay. Supply
  `verifyRegistration(ref, actor)` to validate device proof, installation, session, app, platform and
  expiry. A fresh attestation retires the previous binding on that installation within the campus.
  The device adapter must fence installations across campuses and tenants.
- Only a scoped `notification-source` named for its service can queue and read its notifications.
  Resolve the approved intent via `resolveIntent(intentId, actor)`. Include a stable business key,
  recipient reference, account, channel and expiry. Keep contacts and tokens behind adapters.
- The authenticated `notification-adapter` uses its account reference as principal. Record verified
  evidence through `recordNotificationReceipt` with a distinct receipt ID, a matching attempt ID and
  the current message version. Read evidence with `getNotificationReceipt`.

## Employee preferences and activity

`getNotificationPreferences` returns the topic and channel matrix for the current employee,
tenant, campus and account resource. Safety and account security stay enabled on every channel.
The other topics default to in-app only. Send only changed entries and the last version to
`updateNotificationPreferences`. The service rejects duplicate entries, stale revisions and
changes to locked entries as a whole. A channel choice cannot establish provider consent.

Configure `preferenceResource` to resolve the recipient's employee account for cross-resource
messages. The dispatcher checks the originating service's topic and the selected channel on
each claim and hint open in addition to the eligibility checks below. An unresolved employee
account blocks that route. Installations without this mapping use the originating resource
for saved settings and keep the existing eligibility check for unconfigured accounts.

Supply `activity` to resolve current employee records from authorised owners for every
`listActivityNotifications` and `markNotificationsRead` call. The inbox returns up to 100
current items. It records the first observation time for each source version and stores only
that timestamp, an opaque ID and a read flag in the encrypted repository. Withdrawal hides the
item on the next refresh. A new version appears unread. Reading an incident never acknowledges
it. After an uncertain write, check `getNotificationOperation` with the original operation
and key, then refresh the corresponding read. Never replay a previous session's command.

## Visitor arrival

Call `service.consumeArrival(worker, delivery)` with a scoped `notification-worker` holding
`events.consume`. Authenticate the transport and producer first. Inject `arrivals.confirmArrival`
to read the committed reception receipt from Visitors under independent authority and
`arrivals.eligibleUntil` to check the current host grant, purpose and deadline. The inbox, audit,
immutable SQL proof in `notification_messages` and encrypted message commit in one transaction.
The SQL row records the initial queued state and unique tenant, campus, visit, member and host
identity. Read current status from the service. Exact redeliveries and changed event IDs must
match the original alert and grant. Another member gets an independent message.

The standalone `createPostgresArrivalConsumer` in [postgres.ts](src/postgres.ts) uses the same pool
and key as the service. Pass the key as `digestKey`. Its `lookup` checks the SQL identity and
provider key before returning the same lifecycle as `getNotificationStatus`. Use this lookup after
a lost commit reply and redeliver the original event for acknowledgement. Supply `resolveHostAlert`
to select the approved route at first claim. Only the subscriber may create a host arrival alert.

## Trusted workers

Use `service.run(worker, 'notifications.claimAttempt', api => api.claimAttempt(ref))` with the
assigned `notification-worker`. Supply its exact tenant, campus and resource plus the message
ID in `ref`. Each method requires the permission named after it.

- `claimAttempt` rechecks expiry and the binding. The required `isEligible(intent, bindingOwner?)`
  must verify the current source grant, purpose, consent, recipient, session, duty, route and
  target on each claim and hint open. A confirmed denial returns `null` and commits suppression.
  Invoke the adapter only after the worker call commits. Only `data.hintId` belongs in a push.
- After timeout or a lost reply, use `lookupAttempt` and check provider status. A claim, uncertain
  outcome, acceptance or delivery blocks another send. Confirmed non-delivery allows one retry
  after 1–1.255 seconds within expiry. Preserve the provider key and use a fresh attempt ID.
  Route disputed evidence to review. A delivery receipt never acknowledges an SOS.
- On verified unregistration, record permanent failure before calling `retireUnregistered`
  for that exact attempt and binding. For Identity cleanup, call `revokeBindings` with the
  affected principal, grant, session and scope. A delayed logout cannot revoke a later session.

## Local checks and limits

Run these from the repository root with synthetic data and local PostgreSQL 16.

```sh
node_modules/.bin/tsc -p services/notifications --noEmit
node_modules/.bin/vitest run services/notifications --maxWorkers=1
node_modules/.bin/tsx tests/postgres/run.ts notifications
node_modules/.bin/tsx services/notifications/tests/postgres.integration.ts
node_modules/.bin/tsx tests/journeys/visitor-restart.integration.ts
```

The private database tests use disposable Unix sockets, non-owner runtime roles and injected
writer checks. They cover cold restarts, concurrent claims, lost acknowledgements, retry,
authorisation changes, tablet rotation and receipt replay. Per-campus locking needs scale testing.
Production still needs active writer, vault, authenticated transport and provider integration,
reconciliation scheduling, review queues, other event subscriptions and installed iOS and Android
handover evidence. Existing SQL-only arrival records would require a verified migration before
opening this version on a populated database.
