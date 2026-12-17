# Events · W12 / S12 · v1.0.0

M4, PRD-26 and PRD-27 (approved PRD pp. 7–8), W-24 (walkthrough p. 8).
See [the master plan](../../../docs/MASTER_PLAN.md) §§4–6, 7.4, 10, 16 and 24.
Events owns the registration, its capacity slot and its single admission. Access owns
the campus credential. Finance owns the money and approved commercial rules.

## Permissions and scope

Require the exact `events.<operationKey>` permission and verify session, principal,
grant/version, role, tenant, campus, resource assignment and applicable shift against
Identity's active writer on **each** protected action, including replay, cache hits,
status and conditional reads. Check admin MFA where applicable. Resolve ownership
from stored records. Treat headers, cursors, routes and scanned references as untrusted.
Deny closed or ambiguous authority. Keep unrelated valid assignments usable.

| Operations | Actors and limits |
|---|---|
| `listCampusEvents` | Employee in the verified campus sees published listings. Organiser, RMZ content or Finance sees assigned organiser events. Front Office lobby manager sees the assigned live event on duty. |
| `createCampusEvent`, `cancelCampusEvent` | Partner Portal organiser or authorised RMZ content manager for that organiser. Verify active agreement, venue, distinct doors and approved campus pricing. One publication per organiser and stable `eventRef`. |
| `registerForEvent`, `listMyEventRegistrations`, `getEventRegistration`, `cancelEventRegistration` | Employee app, own canonical person only. Derive person and original grant on the server. Rebuild history after reinstall under fresh authority. |
| `getOrganiserTerms`, `getOrganiserEventSales` | Organiser or separately authorised Finance reviewer for that organiser. Return scoped projections without attendee identifiers or contact details. Finance maintains the terms. |
| `validateEventTicket` | Assigned organiser or Front Office lobby manager with active shift, event, door and reader. A sales grant alone cannot scan. |
| `getEventOperation` | Original authorised principal or explicitly authorised reconciliation operator for the same resource. Cross-shift scan lookup returns a decision only. Require current assignment and audit the transfer. |

Apply shared 000 then [001.sql](001.sql) once to the private PostgreSQL 16 database.
Use one non-owner, non-BYPASSRLS connection with transaction-local verified scope.
Employee history requires both the verified person as actor and the employment ID
as resource. The campus catalogue is shared by eligible employees. Lobby reads
bind resource to event, partner and administrative reads to organiser.
Only the trusted Events command handler writes under an
organiser-scoped `events-worker` grant. Bind the initiating principal and shift for
scans. Preserve the original grant, role, resource and actor for audit and replay.
Enforce least privilege including column-limited updates to event cancellation and
registration lifecycle fields. No runtime deletes. Terms are append-only.

## Booking, settlement and entry

1. Publish with server-validated UTC windows, positive capacity and integer INR paise.
   Sales and admission windows include opening and exclude closing. Treat zero price
   as free. Validate `expectedVersion` against the event on registration, scan and
   event cancellation, and against the registration on its cancellation.
2. Lock event first, registration second. Under the event lock recheck eligibility,
   price, quota, legacy allocations and availability. Insert a time-bounded `HELD`
   row with an internal seat in 1…capacity. Partial unique indexes reject a second
   active person or seat in that event. Only a fresh request can book after expiry.
   Keep legacy obligations under their original writer through closure.
3. Payments uses one `createPaymentIntent` with sourceType `EVENT` and sourceId equal
   to registration ID. Verify any permitted benefit, reserve once and collect only
   the residual. Free and fully funded orders need verified zero-cash receipts.
   Consume `funding.confirmed` for the whole obligation. Recheck current payment,
   person, originating grant, event, eligibility, terms and unexpired hold before
   conditional `HELD → CONFIRMED`. Lock before sampling database time. Record the
   exact Finance-approved organiser, terms ID and version effective at sale. Report
   `recordFundingDecision` durably with the same decision ID across retries.
4. Expiry wins at the deadline. `HELD → EXPIRED` stays expired even when a seat
   reopens. Decline, departure or cancellation releases applicable capacity once.
   `HELD/CONFIRMED → CANCELLED` blocks entry immediately. Event cancellation closes
   all doors before per-registration cleanup. Preserve completed admissions. On
   late funding, lost eligibility or cancellation, reconcile the original obligation,
   reverse only cash due and restore eligible benefits once. Refer expired benefits
   to Finance for correction. Track `REVERSAL_PENDING` until verified. Process
   `funding.reversed` by reversal ID, verify extent, block any refunded unused
   ticket and preserve admitted history for post-event adjustments.
5. Use the existing campus pass or its approved accessible representation. Resolve
   `presentationRef` through Access `validateCampusPass` with the assigned reader
   and opaque scan ID. Resolve the verified person server-side from the unexpired
   EVENT validation, bound to that reader, event, door and holder. Never accept a
   caller-supplied identity. Recheck current refund and cancellation status with
   the owners. Fail closed if validation, duty, funding or connectivity is uncertain.
   A lost callback cannot be the sole protection against a revoked credential.
6. Take a shared event lock and lock that person's registration. Recheck the
   window, door and version. Conditionally update only `CONFIRMED → ADMITTED`
   and increment version. Exactly one successful update writes the audit, result
   and `ticket.admitted` outbox entry in the same transaction. Another authorised
   scan observes `ADMITTED` and returns `DUPLICATE` without admission. Cancellation
   contends for the same lock. A rollback permits a fresh valid scan.
7. Show live bookings, gross face value of completed sales before refunds and
   per-sale refund, terms and payout details. Count confirmed and admitted bookings
   once. A null receipt means no completed sale. Use verified Finance data for
   discounts, benefits, cash, refunds, share, payout ID, due time and actual
   settlement. Keep missing payout evidence pending. Use IST business calendars
   and agreed rules, including post-event timing. Never infer payment from a due
   date. Bind each cursor to the scope and snapshot. Refresh foreground views via
   scoped ETags and cursors, reauthorise on resume and refetch gaps.

## Replay and failure handling

The high-entropy `idempotency-key` is the operation ID. Scope by verified principal,
grant, tenant, campus, role, resource and operation. Commit the request digest,
minimal result, change and audit together. Log denials independently. Reauthorise
before returning a stored result. A changed request gives `IDEMPOTENCY_CONFLICT`.
An earlier admission result is a receipt and never a new direction to admit.
Changing the key cannot bypass the publication, seat, obligation or ticket identity.

Use the shared error envelope. Reject malformed input (400), missing authentication
(401), denied scope (403) and unavailable records (404). Resolve stale versions
and conflicts (409) by rereading. Expired holds or presentations (410) need fresh
validation. Back off with jitter for 429 or known pre-effect unavailability (503).
For `UNKNOWN_OUTCOME` use `getEventOperation` first. Keep pending or ambiguous
cases visible for staffed review. On a proven miss revalidate the original business
key or perform a fresh scan. Never replay a credential or infer offline admission.

At shift change use `useShiftSession()` on the tablet. Cover protected UI, stop
polling, block stale replies, erase secrets, drafts, notifications and navigation,
await cleanup and revoke the binding. Retain only §7.4 encrypted pending references.
Fresh staff need scoped status lookup after reconnect or restart. Escalate expired
or inaccessible references. Keep pass data out of storage, events and diagnostics.

Validate CloudEvents 1.0 and v1.0.0 payloads from the authorised producers.
Require the canonical `/services/<domain>` source and check subject against data.
`ticket.admitted` has registration as subject and only event, organiser and door
IDs in data for Reporting. Process the two Payments events above and Identity's
`identity.grant.revoked` and `identity.employee.offboarded` with an atomic inbox.
Cancel affected holds under cleanup authority. Preserve unrelated duties. Verify
entity versions, reconcile stale or missing events against writers and quarantine
conflicting deliveries for controlled replay. Use additive schema changes within v1.
Incompatible changes need a new major and migration.

## Acceptance cases

Synthetic fixtures use tenant A, campus North and organiser O. Repeat each denial
with an unaffected positive control. Record release, owner, actor, scope, actual
result, environment, device/provider, reviewer and evidence per §24.

| Case | Action and expected evidence |
|---|---|
| PRD-26-01 | Register free, mixed and paid. Check one seat, one receipt per obligation, no zero-balance charge and one campus-pass admission. Race two people for the last seat and two doors for one holder. Expect one winner per race and one admission event. |
| PRD-26-02 | Try unregistered, wrong event, wrong door, stale duty, too early, deadline, revoked, cancelled and refunded presentations. Deny without disclosure or a new effect. Race cancellation with entry. Preserve exactly the first valid transition. |
| PRD-26-03 | Delay and duplicate funding across expiry, cancel then reverse, deliver reversal before confirmation and retry after offboarding. No revived entitlement, repeated adjustment or second debit. Roll back an admission before commit. Verify no durable effect. |
| PRD-27-01 | Try tenant B, campus South and organiser P independently on reused connections after success, rollback, failed statement and cancellation. Expect zero foreign rows, no foreign writes, denied cursor/status reuse and unchanged O results. |
| PRD-27-02 | For 20,000 paise at an illustrative 80% share with no other adjustments, expect 16,000 partner and 4,000 retained. Change terms after sale. Verify one payout under the old version and reconcile a partial refund after settlement. |
| W-24 | Create, track sales, scan and verify payout dates in Partner Portal. Disconnect before receipt and after commit. Restart and change staff. Expect fresh validation on a miss, status on commit, no duplicate, no prior session data and denial for unassigned staff. |

These are acceptance targets. Live Access holder resolution, payment and settlement
evidence, durable cross-service recovery, device trials, independent review and RMZ
approval remain integration and release gates.
