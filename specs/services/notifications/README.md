# Notifications · W02 / S02 · v1.0.0

PRD-37, M1. [Master plan](../../../docs/MASTER_PLAN.md) §§4–8, 16, 18 and 24.
The service owns templates, bindings, delivery records, attempts and receipts. Identity owns contacts,
consent, sessions and duty. Source services own business decisions and protected details.
Use the [messaging adapter](../../integrations/messaging/) for SMS, email, push and WhatsApp.
Schema changes within v1 are additive. Breaking changes require a new major and migration.

## Authority and operations

Every operation requires its exact `notifications.<operationKey>` permission. Confirm the principal,
grant version, session, tenant, campus, role, resource and applicable shift with Identity's active writer
on every protected read, replay, send and open, even after a cache hit or before returning 304.
Derive scope from verified records. Fail closed on mismatch, expired duty or unavailable authority.

| Operations | Caller and boundary |
|---|---|
| `bindNotificationDevice`, `getNotificationBinding`, `revokeNotificationDevice` | Employee or assigned operator on their own installation, current app, session and grant. The device adapter exchanges a single-use, installation-bound registration reference for an opaque token vault reference. Verify platform and app independently. |
| `resolveNotificationHint` | Current recipient only. Match hint, binding, session, grant version, duty, app, installation, resource and expiry. Return the message ID and a permitted target. Reauthorise in the target domain. An invalid hint cannot navigate. |
| `queueNotification`, `getNotificationStatus` | Scoped source service only. Resolve a durable single-recipient intent from that service. The intent ID is the message ID. Check purpose, actor, source version, expiry and recipient eligibility. Clients cannot select a destination, template or channel. Host arrival is event-only. |
| `recordNotificationReceipt`, `getNotificationReceipt` | Authenticated adapter only. Verify the original callback bytes, provider account and replay protection, then resolve scope from the stored attempt. Normalise evidence, use a stable account/event receipt ID and supply the current message version. Reject mismatched attempts. |

Use a non-owner, non-BYPASSRLS runtime on one transaction-local connection. Set verified
`app.tenant_id`, `app.campus_id`, `app.actor_id`, `app.role`, `app.resource_id` and `app.shift_id`.
Only a separately authenticated `notification-worker` service principal writes in its assigned
resource. Preserve the initiating actor and grant in audit. Restrict update privileges to lifecycle
fields, prohibit runtime deletes and keep receipts append-only. Return only the contract projection.

## Recording and dispatch

- Scope each POST idempotency key by verified principal, grant, tenant, campus, role, resource and
  operation. Atomically commit request digest, outcome, domain change and audit. After fresh authority,
  an identical replay returns the original outcome. A changed digest gives `IDEMPOTENCY_CONFLICT`.
  Lock the row and compare `expectedVersion` on updates. On `VERSION_CONFLICT`, reread and reconcile.
  A new key cannot duplicate the source's canonical purpose, recipient and business occurrence.
- Validate CloudEvents 1.0 and v1 payloads from their registered producers. Commit `processed_events`
  and message changes together. Resolve stale versions and gaps against the source writer. Quarantine
  conflicting or unresolved events for monitored replay. Notifications emits no §5.2 event.
- Only a verified `visitor.arrival-confirmed` creates a host alert. Confirm the committed arrival
  and invitation policy with Visitors. The pilot requires reception. Gate, parking, lookup, denied
  and late scans cannot qualify. Use arrival ID for lookup and unique tenant/campus/visit/member/host
  for deduplication, even if the event ID changes. Count the recorded alert separately from delivery.
- Resolve `order.ready`, `booking.confirmed`, `repair.closed` and `incident.created` under fresh source
  authority. Resolve a guest pickup code just in time only for eligible pickup. Access owns active
  visitor, pilot and legacy drill audiences, staffed SOS fallback, acknowledgement and escalation.
  One approved intent per recipient preserves campus boundaries. Delivery never acknowledges an SOS.
- Pin an approved, unretired template revision and sender. Check RMZ's registered SMS sender, email
  domain, WhatsApp BSP template and app-specific FCM/APNs credential. Pin the provider account,
  environment and interface version per attempt, including for lookup. Never route production to
  a simulator. Retire invalid push registrations on verified rejection. Recheck the originating grant,
  target, current purpose permission, binding and expiry before dispatch. Suppress ineligible pending
  work. Resolve destinations and expiring secrets only at send time. Exclude them from storage,
  diagnostics, previews, events and journals. Apply withdrawal, erasure and retention after restores too.

| Current evidence | Next action |
|---|---|
| `QUEUED` or due `RETRY_WAIT` | Lock one message, create one numbered `DISPATCHING` attempt and commit before I/O. Use the stored random provider key across retries. |
| Crash after claim, timeout, inconclusive callback or `UNKNOWN` | Look up the same attempt and provider key. Preserve unresolved status and escalate if lookup cannot settle it. No resend or channel change. |
| `ACCEPTED` | Await evidence or look up status. Acceptance alone proves neither delivery nor a read. No additional attempt. |
| Proven non-delivery | `RETRYABLE_FAILURE` allows bounded exponential backoff with jitter within expiry. A permanent rejection ends that route. Any fallback needs definitive failure, policy permission and fresh checks. Otherwise mark `FAILED` or `SUPPRESSED`. |
| `DELIVERED` | Terminal. Preserve late evidence separately. Ignore duplicates, prevent regression and escalate contradictory reports. |

Append each verified receipt and advance the attempt and message atomically under lock. The partial
unique index blocks another live or delivered attempt across channels. After failed commit recover
from the durable attempt by lookup. Never send from a rolled-back transaction.

## Device and interruption recovery

A binding expires with its session or duty. Rotation retires the previous generation and clears its
vault reference before activating a fresh binding ID. Fence prior installations across scopes at the
adapter. Revoke the affected binding immediately on sign-out or reassignment. Process
`identity.grant.revoked` and `identity.employee.offboarded` for scoped cleanup even if the user
cannot sign in. Preserve unrelated grants.

Push carries only an opaque hint ID. Shared apps use `useShiftSession()` to cover protected UI,
block actions, discard late replies, clear stores, history and delivered notifications and suppress
old hints immediately. Await cleanup before another sign-in. Stay locked on failure. Retry offline
revocation by non-secret reference under cleanup authority. After restart, reconcile and verify new
duty before consuming hints. Poll the source using scoped ETags and cursors after reconnect or gaps.
For a NOTICE, pass its broadcast ID to `listCampusAlerts`. Poll that list without the ID if push is absent.

For `UNKNOWN_OUTCOME`, follow `LOOKUP`. Keep only §7.4 encrypted references, including the
opaque operation ID. Check the authorised binding, intent or receipt by stable ID before retry.
A missing record needs fresh validation against the original business key. Never transfer the old
binding or credentials. An ineligible successor gets no record. Escalate unresolved cases visibly.

## Synthetic acceptance cases

| Cases | Exercise and expected result |
|---|---|
| PRD-37, PRD-01, W-01, W-04 | Verify all four channels, sender and domain. Simulate transient failure, rejection, expired OTP, bounce, lost acknowledgement, duplicate receipt and late success. One eligible delivery, no blind retry. |
| PRD-10, W-03, W-13 | Race reception devices and gate, then replay after checkout. One recorded alert per confirmed member, none from gate alone. A rollback before inbox commit permits safe replay. |
| PRD-37, PRD-42, W-10, W-13 | Reuse a connection across tenant A/B, campuses 1/2 and towers after commit, rollback and cancellation. Deny foreign reads, inserts and scope-changing updates. Keep the unaffected duty usable. |
| PRD-37, W-13, W-14 | Disconnect before receipt and after commit. Lock, reassign, restart and reconnect. Deliver the old hint in foreground, background and terminated states. No former-user preview, navigation or duplicate send. |
| PRD-30/31, W-15 | Withhold push and test an off-duty guard. Ensure the staffed route and escalation remain available. Verify the authorised drill audience and zero other-campus recipients. |
| PRD-13/20/22, W-05, W-07, W-20 | Reorder and replay order, booking and closure events. Resolve current state, suppress obsolete sends and protect the pickup code. |

These cases require service, simulator and device evidence in later waves. Verify all six installed
apps on iOS and Android, provider behaviour, customer acceptance and independent review separately.
