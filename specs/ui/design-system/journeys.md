# Shared interactions across the 24 journeys

Follow the [acceptance register](../../../docs/assurance/TRACEABILITY.md#journeys) for the linked PRDs, full exercise and reviewer. Each row adds a design comparison using the [component roles and states](README.md#component-roles). Repeat shared tasks on **both** listed clients. POS is an existing external workflow. The fourth column identifies the parts under stress. Every case remains unverified.

| Journey | Actor | Client | Roles | What a person must be able to do and what to challenge |
|---|---|---|---|---|
| W-01 | ACT-01 | A01 | Field, Pass | Sign in by code without a contact field, review consent and open the pass. Explain a rejected code at the field and hide the prior account. |
| W-02 | ACT-01 | A01 | Pass, Status | Reach the same pass in one tap, see parking and gate events separately and find the exit receipt. Rotate the QR with large text, then revoke it while open. |
| W-03 | ACT-01 | A01 | Field, Action, Status | Invite once from a recent guest or new entry. Reject stale suggestions after a tenant switch. Distinguish invitation delivery from reception arrival. |
| W-04 | ACT-01 | A01 | Field, Queue, Status | Paste 25 guests, jump to bad rows, correct and resend eligible rows. Preserve valid results after interruption and show each guest's status. |
| W-05 | ACT-01 | A01 | Action, Status, Panel | Track meal-card order and court hold together. Lose the slot during payment and inspect recovery without disturbing the order or initiating a second charge. |
| W-06 | ACT-02 | A10 | Pass, SOS, Panel | Open an invitation without signup, use the pass for parking and reception and choose a landmark without location. On checkout remove entry, including on browser Back. |
| W-07 | ACT-02 | A10 | Queue, Action, Status | Pay from the live outlet menu, return to pending POS status and collect once. Reject a wrong-campus QR. A named open pickup can outlive entry. |
| W-08 | ACT-03 | A08 | Field, Queue, Status | Review 4,000 synthetic rows, 12 issues and 3,988 valid invitations. Move by keyboard to errors and retry corrections without duplicating successes. |
| W-09 | ACT-03 | A08 | Field, Action, Queue | Change bays, recurring vouchers and visitor settings. Show quota contention next to the edited value. Do not reuse selections on a campus change. |
| W-10 | ACT-03 | A08 | Queue, Action, Status | Review one or many leavers and submit once. Keep revocation, cancellations and restored inventory separately pending until verified. Retain unrelated employment. |
| W-11 | ACT-04 | A07 | Queue, Panel, Action | Approve or reject an exception with MFA and the current site grant. Reject a stale assignment after permissions change while the panel is open. |
| W-12 | ACT-05 | A06, A07 | Queue, Field, Status | Filter tower bookings and requests, read overdue labels and assign a repair. Show a competing assignment, refresh and return focus safely when a row disappears. |
| W-13 | ACT-06 | A06, A07 | Scan, Status, Handover | Check in one group member, then lose the reply. Recover one arrival and one queued alert. For a parcel require employee approval before single collection by code. |
| W-14 | ACT-07 | A02 | Queue, Scan, Status | Handle gate exceptions, cab pre-approvals and checkpoint evidence without a routine entry feed. Camera denial offers staffed handling. A gate observation never triggers a pilot host alert. |
| W-15 | ACT-07 | A02, A07 | SOS, Action, Status | Let a guard accept with location or landmark and a supervisor follow escalation. Deny an off-duty response and a guard-only portal session. |
| W-16 | ACT-07 | A07 | Queue, Status | Review gates, active guards, rounds, response times and daily incidents. Keep focus stable on refresh. Reject a second campus and suppress stale counts. |
| W-17 | ACT-08 | A03 | Field, Action, Handover | Match car and bay, retrieve and verify PIN. Keep custody open for a wrong PIN or unaccepted transfer. Show one fee across repeated requests. |
| W-18 | ACT-09 | A03 | Queue, Scan, Status | Read free bays and tenant usage by level, use the same pass for an unreadable plate and distinguish authorised release from settlement. Deny valet actions without the duty. |
| W-19 | ACT-10 | A04 | Queue, Handover, Action | Claim one pickup and see one destination. Transfer custody explicitly. Record Delivered in one tap with no proof prompt. Reject a simultaneous claim and hide the old desk. |
| W-20 | ACT-11 | A05 | Queue, Field, Status | Prioritise assigned work, attach repair proof, close and see feedback. Reassign during upload and discard the stale completion and preview. |
| W-21 | ACT-12 | A07 | Field, Panel, Status | Preview an audience, schedule a campaign, compare same-day views, taps and redemptions, then withdraw. Exclude stale content from other tenants. |
| W-22 | ACT-13 | A07 | Queue, Action, Status | Trace collections, retained share and payouts. Carry documented balances, block unexplained gaps with a reason and hold only the disputed portion. |
| W-23 | ACT-14 | A09, POS | Queue, Field, Action | Publish an offer and read owned sales, ratings and payouts on a phone. Keep fulfilment in POS and deny access to another outlet. |
| W-24 | ACT-15 | A09 | Field, Scan, Status | Create an event, follow bookings and payout terms, scan the campus entitlement and announce a duplicate at the second door. Reject refunded and wrong-event passes. |

Also exercise **PRD-05, PRD-18 and PRD-30** directly. On A01 and A10, run the pass and SOS shortcuts independently with live content changing, location denied, push unavailable, large text, both effects reduced and a slow or lost connection. One tap opens a valid pass or explains its unavailability. One tap initiates SOS without a permission or confirmation step. Verify the fallback contact when unconfirmed. Test the responder side separately in W-15.
