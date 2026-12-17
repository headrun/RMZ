# Operational Expo journeys

Wave 1 · v1.0.0 · **Unverified**. These are acceptance scenarios for the five installed apps. Use the [session and device checks](SESSION.md) for every journey. Run `node --import tsx specs/ui/operations/verify.mjs` from the repository root to check the mapping against the [register](../../../docs/assurance/TRACEABILITY.md), service contracts and CI device requirements. This checks specifications only.

## Operator and work area

All five start in M1 with restricted sign-in (PRD-01), notification binding (PRD-37, INT-07) and active duty checks (PRD-42). After verification, identify the current duty, campus, tenant and work area on screen. Show only the assigned queue and actions. Keep a labelled handover control available during work. A change of duty goes through the same lock as a change of operator.

| Client | Folder | Device | Actor | Resource boundary |
|---|---|---|---|---|
| A02 | security | tablet | ACT-07 | Guard at an assigned gate, reader, round or response zone. Use A07 for supervisor reporting and site administrator broadcasts. |
| A03 | parking-valet | tablet | ACT-08 | Valet at the assigned stand, vehicle and bay. No quota edits or payment overrides. |
| A03 | parking-valet | tablet | ACT-09 | Parking staff at the assigned pool, level, lane or charger. No valet return. |
| A04 | delivery-runner | phone | ACT-10 | Runner at the assigned outlet. Reveal a destination only for the runner's current job. |
| A05 | facilities | tablet | ACT-11 | Maintenance worker on the assigned job and tower. Check evidence and feedback access separately. |
| A06 | front-office | tablet | ACT-05 | Lobby manager for one tower. Require a door assignment for event admission. |
| A06 | front-office | tablet | ACT-06 | Reception at the assigned desk, visitor list and custody location. No repair assignment. |

Use synthetic tenant T1, campus C1, operator A on duty D1 and eligible successor B on D2. Repeat each action with only the principal, tenant (T2), campus (C2), role, resource or operation changed. Try a guessed URL, a stale list row, a deep link and a direct request. Require zero unauthorised details or effects, including counts, previews and retained form values. Verify the unaffected T2/C2 grant with its own eligible operator. Revoke D1 mid-action and repeat on reconnect and cold start. A valid second duty still works after a fresh selection and scope check.

## Walkthrough tests

Run W-13–W-18 in M2, W-19 in M3 and W-12 and W-20 in M4. PRD numbers follow [§24](../../../docs/MASTER_PLAN.md#24-requirements-and-acceptance-register). A07 is the RMZ Portal. For joint tests compare the same authorised server record across clients. W-16 belongs entirely to A07.

| Journey | Actor | Clients | PRDs | View, action and confirmed result | Denial, contention and interruption |
|---|---|---|---|---|---|
| W-12 | ACT-05 | A06, A07 | 20, 21, 22, 24, 29 | Combine tower requests, amenity and wellness bookings, help tickets and overdue flags. Open a request, assign Facilities and follow proof, closure and feedback. Resolve a chat or ticket with history. | Deny another tower's assignment and transcripts. Race two assignments, refetch the winner. If booking reads fail, mark that section unavailable. Preserve legacy ownership and never infer free inventory. |
| W-13 | ACT-06 | A06, A07 | 10, 12, 37 | Select an expected guest in a partial group. A valid reception scan confirms that member with or without previous gate passage. Update the group count, show arrival time and verify one host alert. Run parcel collection below. | Race gate, two desks, checkout and a lost reply. At most one arrival and alert per qualifying member. Deny revoked, expired or checked-out entry. Leave only named outstanding services for the guest. |
| W-14 | ACT-07 | A02 | 5, 10, 11, 30 | Show gate exceptions and aggregate counts. Check the same campus pass at gate and turnstile. Match scoped cab or courier approval and time. Record one passage per crossing and submit assigned checkpoint proof. | No routine entry feed. Deny another post, revoked approval or invalid proof. After reader loss, separate observation from confirmation. Recheck expired scans. Gate and parking alone produce zero pilot host alerts. |
| W-15 | ACT-07 | A02, A07 | 30 | Trigger one-tap SOS from Employee and Visitor Web. Guard sees a scoped alert, accepts, then sees timestamped location and source or landmark/floor fallback. Record arrival, escalation, transfer with acceptance and closure in supervisor history. | Race responders. Withhold location from an unassigned guard. Fail push, deny location, expire duty and leave a call unanswered. Verify immediate server dispatch, escalation and the independent staffed contact when status is uncertain. |
| W-16 | ACT-07 | A07 | 30, 37 | Supervisor correlates gate status, duty roster, patrols, incidents, response times and daily totals with W-14 and W-15. | Deny a guard-only portal session and any other campus. Lose connectivity during response. Catch up by version and verify one timeline entry per transition. |
| W-17 | ACT-08 | A03 | 7 | Match masked plate and campus identity, confirm bay and owner PIN issuance. Retrieve on advance request, validate the owner's PIN and show one return and automatic fee for employee or guest. Measure handoff time. | Keep custody on wrong PIN. Race retrievals, offer a handover and require incoming acceptance. On timeout, check the return and fee separately. Never retain or replay a PIN. |
| W-18 | ACT-09 | A03 | 6, 8 | Show level availability and fixed/flexible tenant usage. Use FASTag, plate or the same pass for unreadable plates. Show one obligation, payer and receipt, including zero due. Restore the correct pool on exit. | Race the last eligible bay. Deny excess or foreign allocation. For pending payment permit only an authorised, recorded release. Reconcile the original attempt. Request payment only after confirmed nonpayment and escalate unresolved debt to Finance. |
| W-19 | ACT-10 | A04 | 14 | A funded, POS-ready desk order yields one job. Claim, show outlet and one tower/floor/desk, confirm pickup and follow progress through handover. One **Delivered** tap records order, runner and time once. | Race two jobs and two runners. Deny a second destination, unassigned pickup and release after pickup. Require explicit transfer acceptance. Leave failed handover open with reason. Lose completion reply and verify one proof without PIN, photo, signature or scan. |
| W-20 | ACT-11 | A05 | 22, 29, 37 | Prioritise assigned jobs, open location, record progress, attach approved repair proof and close. Verify one requester notice and the authorised feedback summary. | Race reassignment against evidence upload and closure. Hide old details and deny stale writes or unrelated rating reads. Recover an interrupted close by status. Do not announce closure on upload alone. |

## Additional tests by duty

| Case | Actor | Client | PRDs | Acceptance check |
|---|---|---|---|---|
| Parcel | ACT-06 | A06 | 12 | Save an explicit server draft or receive and notify the employee. Require employee approval, intended recipient proof, correct location, live pickup code and accepted custody. Race two collections across shifts. Record one release, audit lost or expired codes. |
| Parcel | ACT-07 | A02 | 12 | Repeat at the gate. Offer handover to the next eligible shift at the same location, deny collection during transfer, accept as incoming custodian. Verify no duplicate receipt or notification after a lost acknowledgement. |
| Claim | ACT-06 | A06 | 23 | Review employee and guest claims at reception. Verify ownership, reject an invalid claim and record a single return against an accepted item. |
| Claim | ACT-07 | A02 | 23 | Repeat with Security. Race a desk return against a guard return. Resolve the winner by status and keep unresolved custody visible to eligible staff. |
| Drill | ACT-07 | A02 | 31 | A site admin initiates a synthetic campus drill in A07. Check the alert in A02. A supervisor in A07 compares intended, pending, delivered and failed counts across active visitors, pilot and legacy groups. Reject guard sends and other-campus receipt. |
| EV | ACT-09 | A03 | 9 | At an equipped site, race two employee reservations for the final slot and interrupt charging. Assigned EV staff reconcile one booking, meter, provider session, bill and receipt. Stop allocation on stale capacity. Deny a different site's charger. |
| Door | ACT-05 | A06 | 26 | With an assigned lobby manager, use the same campus entitlement for a free and paid event. Race two doors for one admission. Deny reception-only duty, wrong door, event, window, unregistered, refunded or cancelled entitlement. No offline admission. |

Use the invitation's versioned `RECEPTION_REQUIRED` policy throughout the pilot. Only a separately approved fixture may test `FIRST_SCAN` at a designated reader. Never switch policy during an outage. Check arrival, committed alert command and provider delivery separately. For W-19, duplicate POS readiness creates no additional work and outlet pickup creates no runner job. The outlet remains in its POS. For W-18, distinguish verified settlement, authorised release and actual exit. A payment-provider timeout can permit staffed release while Mobility is authoritative. Loss of Mobility or Identity requires the [campus continuity procedure](../../../docs/MASTER_PLAN.md#22-campus-connectivity-and-business-continuity).

## View states

Apply every row to each queue, detail and action above. Exercise the [shared interaction roles](../design-system/journeys.md) for each task. The selected design may change. Compare alternatives with identical data and record steps, taps, elapsed time, interruptions, accessibility and reviewer per task.

| State | Observable behaviour |
|---|---|
| Default | Present the current duty, assigned work and next permitted action. Label exceptions and urgency in text. |
| Loading | Announce progress, withhold unverified details, disable duplicate taps and stop repeated scanner frames. |
| Empty | Explain the absence of assigned work or matches and allow a scoped refresh. A failed section cannot report zero. |
| Success | Show the authoritative version and outcome, refresh related scoped views, announce once and restore focus to the next valid action. |
| Error | Show a safe message and correlation ID. Back off reads as directed. For a version conflict reload and ask for review. Reject changed payload under a reused key. |
| Denied | Remove inaccessible details, route and controls. Lock on expired or revoked duty. Offer a permitted, staffed alternative for permission or device refusal. |
| Offline | Display connection loss and age of any permitted non-sensitive information. Block unverified actions. Keep verified emergency contacts available even while locked. |
| Pending | For an unknown result show “Checking submission” to authorised staff. Disable repeat and conflicting actions. Resolve via the protected operation reference or assign a staffed case. |
| Locked | Cover content, reset focus, hide previews and block navigation, scanner callbacks and queued writes. Expose only sign-in when safe, cleanup status, support and emergency contacts. |

Use shared semantic tokens and controls. Compare rendered styles with active tokens, including 4.5:1 contrast for body and muted text on the actual surface and fallback. Test large targets and text, screen-reader announcements, logical focus order, keyboard input, back, cancellation, focus return, reduced motion/transparency and no-haptics operation. Provide an alternative to gestures. Use FlashList for large paginated queues and check recycled rows after every switch. For PRD-40, reconcile approved pseudonymous screen/action identifiers, timing and outcomes at both analytics destinations. Exclude raw scans, PINs, contact data, desk details, location, free text, photos and request bodies from diagnostics, analytics and previews.
