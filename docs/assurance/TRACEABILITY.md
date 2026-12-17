# Acceptance cases

[How to use this register](README.md) · [Capabilities](#capabilities) · [Journeys](#journeys) · [Actors](#actors) · [Providers](#providers) · [Production conditions](#production-conditions)

Apply the [scope controls](EVIDENCE.md#scope-controls) to **each case**. Run the complete source outcome plus the observations below. For tenant or campus changes, vary each independently. Retain a valid control in an unaffected scope. Evidence links identify planned records. See [run fields and status rules](README.md#record-a-run).

**Keys.** P, W and Q in page references mean PRD, walkthrough and proposal. Bare numbers in PRD columns are capability IDs. S01–S13 and A01–A10 are [service and application delivery owners](../MASTER_PLAN.md#directory-ownership-for-wave-2), distinct from ACT persona IDs. The reviewer column proposes an accountable RMZ function. Independent engineering review still applies.

## Capabilities

[Source and full expected outcomes](../MASTER_PLAN.md#241-forty-capabilities-by-primary-milestone) · [Service ownership](../MASTER_PLAN.md#4-microservice-and-database-design) · [Actor and client coverage](#actors)

### M1

| ID | Capability · pages | Owner | RMZ reviewer | Observe success and challenge the boundary | Evidence | Status |
|---|---|---|---|---|---|---|
| PRD-01 | Identity · P4, W1, Q3 | S01 | Identity | Resolve OTP, code and invitation to one account. Keep namesakes separate across tenants and collect no contact data for code-only entry. | [Account matches](EVIDENCE.md#identity) | unverified |
| PRD-02 | Tenant setup · P3–4, Q3 | S01 | Site administration | Register a tenant and first admin. Reject reassignment by another tenant's admin, including a repeated request. | [Grant history](EVIDENCE.md#identity) | unverified |
| PRD-03 | Employee onboarding · P4, W4, Q3, Q17 | S01 | Tenant operations | Exercise four routes and three verification levels. Retry corrected bulk rows once. Offboard in one step and deny both systems while preserving unrelated employment. | [Import and departure](EVIDENCE.md#migration-and-pilot) | unverified |
| PRD-04 | Consent · P4, P12, Q3 | S01 | Privacy | Give employees and guests purpose-specific review, change, withdrawal, access and deletion. Deny another person's request and prevent restored data resurfacing. | [Consent receipts](EVIDENCE.md#identity) | unverified |
| PRD-37 | Notifications · P9–11, Q10 | S02 | Operations | Trace SMS, email, push and WhatsApp through retry. Reject an old binding after sign-out or reassignment, including previews and deep links. | [Delivery receipts](EVIDENCE.md#providers) | unverified |
| PRD-42 | Permissions · P9, P12, W4, Q3 | S01 | Security | Compare one tenant's verification rules at two campuses. Require admin MFA. Revoke one active duty, reject its cached actions and retain another duty. | [Permission matrix](EVIDENCE.md#scope-controls) | unverified |

### M2

| ID | Capability · pages | Owner | RMZ reviewer | Observe success and challenge the boundary | Evidence | Status |
|---|---|---|---|---|---|---|
| PRD-05 | Campus pass · P4, P10, W1–3, Q3 | S03 | Access operations | Use one entitlement across parking, gate and turnstile. Verify rotating QR, NFC and both Wallets. Reject revoked or other-campus scans and deduplicate passage events. | [Reader log](EVIDENCE.md#arrival-and-safety) | unverified |
| PRD-06 | Self-parking · P5, P10, W2–3, Q3 | S04 | Parking operations | Exercise FASTag, plate and same-pass fallback, visitor link or host billing. Deny unauthorised release. Reconcile a permitted pending exit without double debit. | [Exit reconciliation](EVIDENCE.md#mobility) | unverified |
| PRD-07 | Valet · P5, W6, Q3 | S04 | Parking operations | Record employee and guest drop-off, bay and advance request. Reject another car's PIN. Verify one return and one automatic fee after retries. | [Vehicle custody](EVIDENCE.md#mobility) | unverified |
| PRD-08 | Parking allocation · P5, W4, W7, Q3 | S04 | Parking operations | Race fixed and flexible assignments at quota. Reject excess and foreign-tenant use, then return the bay to the correct level and pool. | [Quota balances](EVIDENCE.md#mobility) | unverified |
| PRD-09 | EV charging · P5, P11, Q3 | S04 | Parking operations | Reserve at an equipped campus. Reject the losing final-slot claim and stale status. Match one interrupted charge to meter, bill and settlement. | [EV session](EVIDENCE.md#mobility) | unverified |
| PRD-10 | Visitor passes · P5, W2–5, Q3 | S05 | Front office | Race gate and reception for one visitor and a partial group. Confirm one host alert per reception arrival. Deny re-entry after checkout, retain only open services. | [Arrival ledger](EVIDENCE.md#arrival-and-safety) | unverified |
| PRD-11 | Cabs and deliveries · P5, P10, W5, Q3 | S05 | Security | Match employee pre-approval at the assigned gate. Deny expired, revoked, wrong-site or unrelated cab and courier passes. | [Gate decisions](EVIDENCE.md#arrival-and-safety) | unverified |
| PRD-12 | Parcels · P5, W5, Q3 | S05 | Front office | At gate and desk require intended employee approval, then one collection code. Deny wrong employee, expired code and a second claim across shifts. | [Parcel custody](EVIDENCE.md#handover) | unverified |
| PRD-30 | SOS and patrols · P8, W5–6, Q17 | S03 | Safety | Test one-tap help for employee and guest without location or push. Trace response and patrol to supervisor. Deny off-duty access and escalate unanswered calls. | [Incident timeline](EVIDENCE.md#arrival-and-safety) | unverified |
| PRD-31 | Emergency alerts · P8, Q3 | S03 | Safety | Reconcile a controlled drill across legacy, pilot and active guest groups. Recover failed deliveries and verify zero recipients at another campus. | [Drill roster](EVIDENCE.md#arrival-and-safety) | unverified |

### M3

| ID | Capability · pages | Owner | RMZ reviewer | Observe success and challenge the boundary | Evidence | Status |
|---|---|---|---|---|---|---|
| PRD-13 | Food ordering · P6, P10, W3, Q4 | S06 | Food operations | Test employee and app-free guest menu, online payment, POS status and single pickup. Deny a foreign visit or reused code. Resolve a lost POS reply. | [Order history](EVIDENCE.md#commerce) | unverified |
| PRD-14 | Desk delivery · P6, W7, Q4 | S07 | Delivery operations | Verify one ready job and live tracking. Deny unassigned pickup. Require custody transfer, leave failed delivery open and record one Delivered tap without recipient proof. | [Runner handover](EVIDENCE.md#commerce) | unverified |
| PRD-15 | Outlet management · P6, P10, W8, Q4 | S06 | Partner operations | Check every outlet's POS menu, prices, stock and status. Verify offer publication and own sales, orders and payouts. Deny another outlet's records. | [Outlet inventory](EVIDENCE.md#providers) | unverified |
| PRD-16 | Retail and pop-ups · P6, Q4 | S09 | Retail operations | Show site listings, hours and current offers. Reflect closed premises and suppress expired or other-campus offers after refresh. | [Listing sample](EVIDENCE.md#workplace-and-content) | unverified |
| PRD-17 | Deals and ads · P6, Q4 | S09 | Marketing | Target brand and outlet offers and paid placements. Reject unauthorised publication and prevent impressions for excluded tenants. | [Audience comparison](EVIDENCE.md#workplace-and-content) | unverified |
| PRD-32 | Payments and payouts · P8, P10, W8, Q4 | S08 | Finance | Match outlet and organiser splits, refunds and adjustments. Deny redirected payees, replay callbacks and release only verified amounts in a partial dispute. | [Split ledger](EVIDENCE.md#funding-and-finance) | unverified |
| PRD-33 | Vouchers · P8, W4, Q4 | S08 | Finance | Verify free and discounted food, parking and M4 amenities. Race redemption, reject expired and foreign benefits, restore only eligible value once. | [Benefit ledger](EVIDENCE.md#funding-and-finance) | unverified |
| PRD-34 | Meal cards · P8, P12, Q4 | S08 | Finance | Accept an eligible meal card. Show a decline, deny ineligible use and retry safely. Add a provider without changing clients or other services. | [Connector swap](EVIDENCE.md#providers) | unverified |
| PRD-35 | Rewards · P8, Q4 | S08 | Loyalty operations | Earn and spend at eligible outlets. Reject another person's points and reconcile retries, cancellation and refund to one correct balance. | [Points ledger](EVIDENCE.md#funding-and-finance) | unverified |
| PRD-36 | Reconciliation · P8, W8, Q4 | S08 | Finance | Match orders, refunds, transfers, RMZ share and settlements. Carry documented balances, block unexplained gaps and prevent a dispute holding another partner's funds. | [Daily close](EVIDENCE.md#funding-and-finance) | unverified |

### M4

| ID | Capability · pages | Owner | RMZ reviewer | Observe success and challenge the boundary | Evidence | Status |
|---|---|---|---|---|---|---|
| PRD-18 | Smart home · P7, W2–3, Q5 | S09 | Product | Change time, live activity and permissions without a full refresh. Remove a revoked action and old-session activity. Retain one-tap pass and SOS. | [State comparison](EVIDENCE.md#devices-and-design) | unverified |
| PRD-19 | Wayfinding · P7, P11, W3, Q10 | S10 | Campus operations | Trial employee and guest routes across buildings and floors. Exclude restricted rooms, offer a landmark on location denial and document the provider recommendation. | [Route trial](EVIDENCE.md#providers) | unverified |
| PRD-20 | Amenities · P7, W3, Q5 | S11 | Workplace operations | Race paid and voucher bookings for courts, rooms and gyms. Exclude legacy inventory. Reverse a late capture even if the resource remains free. | [Hold history](EVIDENCE.md#reservations-and-admission) | unverified |
| PRD-21 | Wellness · P7, Q5 | S11 | Workplace operations | Book and cancel classes, showers and lockers. Reject over-capacity claims and another user's cancellation. Release the correct slot once. | [Capacity comparison](EVIDENCE.md#reservations-and-admission) | unverified |
| PRD-22 | Service requests · P7, W5, W7, Q17 | S10 | Facilities | Trace employee and tenant-admin requests through lobby assignment, repair evidence, closure and rating. Deny another tower's team a write. | [Repair history](EVIDENCE.md#workplace-and-content) | unverified |
| PRD-23 | Lost and found · P7, Q5 | S10 | Front office | Receive employee and guest claims. Verify ownership at reception or Security. Reject a false claimant and a concurrent second return. | [Claim history](EVIDENCE.md#workplace-and-content) | unverified |
| PRD-24 | Help desk · P7, Q5 | S10 | Front office | Resolve employee and tenant-admin chat or tickets through lobby staff. Reject cross-tenant transcript access after reassignment. | [Support history](EVIDENCE.md#workplace-and-content) | unverified |
| PRD-25 | Shuttles · P7, Q5 | S10 | Campus operations | Change the timetable as site admin. Show the correct campus revision after reconnect and withhold it from another campus's employee. | [Timetable versions](EVIDENCE.md#workplace-and-content) | unverified |
| PRD-26 | Events · P7, W1, W8, Q5 | S12 | Events | Create free and paid events. Race one entitlement at two doors. Deny unregistered, wrong-event, cancelled and refunded tickets. | [Admission log](EVIDENCE.md#reservations-and-admission) | unverified |
| PRD-27 | Organiser management · P7–8, W8, Q5 | S12 | Events | Match sales, bookings, refunds and payout date to effective terms and settlement. Deny another organiser's report or terms. | [Terms and settlement](EVIDENCE.md#funding-and-finance) | unverified |
| PRD-28 | Community · P7, W8, Q5 | S09 | Marketing | Target news, announcements, polls, surveys and galleries. Record eligible responses, deny excluded viewers and deduplicate retries. | [Audience receipts](EVIDENCE.md#workplace-and-content) | unverified |
| PRD-29 | Ratings · P8, W5, Q5 | S09 | Product | Rate outlets, events and services. Verify permitted Facilities and lobby recipients. Exclude unrelated partners from feedback. | [Recipient list](EVIDENCE.md#workplace-and-content) | unverified |
| PRD-40 | Reports and insights · P9, P12, P14, Q5 | S13 | Data and analytics | Reconcile scoped reports and exports. Deny cross-partner downloads and reconcile missing, delayed and duplicate events at both RMZ destinations. | [Sink comparison](EVIDENCE.md#operating-controls) | unverified |
| PRD-41 | Content controls · P9, W8, Q5 | S09 | Marketing | Preview, target, schedule, revise and withdraw home content, banners, news and offers. Reject unauthorised edits. Invalidate stale copies and exclude unrelated tenants. | [Publication history](EVIDENCE.md#workplace-and-content) | unverified |

## Journeys

[Source and complete exercises](../MASTER_PLAN.md#242-twenty-four-experience-journeys) · W9 lists all tasks. The numbered W page below contains the illustration. Each run includes [device, accessibility, timing and interaction observations](EVIDENCE.md#devices-and-design). The first A-code owns the run. Repeat it on every listed client. The POS remains the outlet's system.

| ID | Task · page | Actor | Client owner | PRD | RMZ reviewer | Exercise and negative control | Evidence | Status |
|---|---|---|---|---|---|---|---|---|
| W-01 | Employee sign-in · W1 | ACT-01 | A01 | 1, 3, 4, 5 | Product | Follow invitation, consent and Wallet option to a ready pass. Reject a reused code for a different person. | [Sign-in steps](EVIDENCE.md#identity) | unverified |
| W-02 | Park and walk in · W2 | ACT-01 | A01 | 5, 6 | Parking operations | Enter without FASTag using the same pass and see the exit receipt. Deny a revoked entitlement at the next reader. | [Pass sequence](EVIDENCE.md#mobility) | unverified |
| W-03 | Invite one · W2 | ACT-01 | A01 | 10, 37 | Front office | Invite a new or recent guest for a time. Hide a prior tenant's contacts. Count one host alert after reception. | [Invitation trace](EVIDENCE.md#arrival-and-safety) | unverified |
| W-04 | Invite a group · W2 | ACT-01 | A01 | 10, 37 | Front office | Correct a pasted or uploaded roster of 25. Track each delivery and re-invite. Reject foreign group edits and duplicate arrivals. | [Member counts](EVIDENCE.md#arrival-and-safety) | unverified |
| W-05 | Lunch and court · W3 | ACT-01 | A01 | 13, 20, 32, 34 | Product | Track meal-card order and paid court together. Race the last slot and keep the meal intact on booking failure. | [Task timings](EVIDENCE.md#reservations-and-admission) | unverified |
| W-06 | Arrive by link · W3 | ACT-02 | A10 | 5, 6, 10, 19 | Front office | Open the WhatsApp invitation without signup, park, check in and navigate. Reject a copied link after checkout. | [Guest trace](EVIDENCE.md#arrival-and-safety) | unverified |
| W-07 | Order at outlet · W3 | ACT-02 | A10 | 13, 37 | Food operations | Compare app and web menu, pay and collect once without signup. Reject a QR from another campus. | [Guest order](EVIDENCE.md#commerce) | unverified |
| W-08 | Bulk onboarding · W4 | ACT-03 | A08 | 1, 3, 37 | Tenant operations | Rehearse 4,000 rows with 12 issues and 3,988 valid invitations. Correct or skip, retry, test code-only entry and deny foreign imports. | [Import counts](EVIDENCE.md#identity) | unverified |
| W-09 | Company settings · W4 | ACT-03 | A08 | 8, 10, 33, 40, 42 | Tenant operations | Edit bays, regular visitors and recurring vouchers. Check immediate effects and team reports. Deny changes to another tenant. | [Settings history](EVIDENCE.md#scope-controls) | unverified |
| W-10 | Offboard · W4 | ACT-03 | A08 | 3, 42 | Identity | Test one leaver and a list. Show pending versus verified cancellations and reclaim. Reject access in both systems while preserving unrelated grants. | [Departure report](EVIDENCE.md#migration-and-pilot) | unverified |
| W-11 | Verify employees · W4 | ACT-04 | A07 | 2, 3, 42 | Security | Approve and reject verification exceptions by tenant. Deny operator assignment beyond the administrator's resources. | [Admin audit](EVIDENCE.md#identity) | unverified |
| W-12 | Lobby oversight · W5 | ACT-05 | A06, A07 | 20, 21, 22, 24, 29 | Front office | Compare open bookings, requests, overdue flags, assignment and closure feedback. Exclude another tower's queue. | [Desk comparison](EVIDENCE.md#workplace-and-content) | unverified |
| W-13 | Reception · W5 | ACT-06 | A06, A07 | 10, 12, 37 | Front office | Check in a partial group. Retry after shift loss. Count one alert per arrival. Deny unapproved or duplicate parcel collection. | [Reception trace](EVIDENCE.md#handover) | unverified |
| W-14 | Gate and patrol · W5 | ACT-07 | A02 | 5, 10, 11, 30 | Security | Show exceptions, check scoped passes and pre-approvals, log a checkpoint. Deny another post's duty and suppress routine entry feeds. | [Guard activity](EVIDENCE.md#arrival-and-safety) | unverified |
| W-15 | SOS · W6 | ACT-07 | A02, A07 | 30 | Safety | Guard accepts with location or fallback. Supervisor tracks incident history. Deny guard-only access to supervisory review. | [Response timeline](EVIDENCE.md#arrival-and-safety) | unverified |
| W-16 | Supervisor · W6 | ACT-07 | A07 | 30, 37 | Security | Inspect gates, guards, rounds, incidents, response times and daily summary. Reject supervisor access outside assigned campus. | [Supervisor report](EVIDENCE.md#arrival-and-safety) | unverified |
| W-17 | Valet · W6 | ACT-08 | A03 | 7 | Parking operations | Match plate, person, bay, request, PIN and charge. Keep custody on wrong PIN. Repeat the retrieval safely. | [Return timing](EVIDENCE.md#mobility) | unverified |
| W-18 | Parking staff · W7 | ACT-09 | A03 | 6, 8 | Parking operations | Observe free bays and tenant usage. Recover an unreadable plate with the same pass. Reject a foreign allocation. | [Bay sample](EVIDENCE.md#mobility) | unverified |
| W-19 | Runner · W7 | ACT-10 | A04 | 14 | Delivery operations | Show one active pickup and destination, confirm delivery once. Reject parallel claims and hide another runner's desk. | [Delivery proof](EVIDENCE.md#commerce) | unverified |
| W-20 | Facility team · W7 | ACT-11 | A05 | 22, 29, 37 | Facilities | Prioritise jobs, track location, progress, proof, notice and rating. Deny changes after reassignment. | [Job history](EVIDENCE.md#workplace-and-content) | unverified |
| W-21 | Content · W8 | ACT-12 | A07 | 17, 28, 41 | Marketing | Schedule tenant news, offers and polls. Verify same-day views, taps and redemptions. Exclude other tenants. | [Campaign counts](EVIDENCE.md#workplace-and-content) | unverified |
| W-22 | Finance · W8 | ACT-13 | A07 | 32, 36, 40 | Finance | Trace daily collections, payouts and RMZ share. Apply documented exceptions and reject closure of an unexplained gap. | [Finance totals](EVIDENCE.md#funding-and-finance) | unverified |
| W-23 | Outlet staff and owner · W8 | ACT-14 | A09, POS | 13, 14, 15, 17, 29, 36, 40 | Partner operations | Prepare in own POS. Publish an offer and view sales, ratings and payouts by phone. Deny other outlet data. | [Partner comparison](EVIDENCE.md#commerce) | unverified |
| W-24 | Event organiser · W8 | ACT-15 | A09 | 26, 27, 32, 36, 40 | Events | Create, watch sales, admit with the same pass and match payout timing to terms. Reject a wrong-event scan. | [Organiser history](EVIDENCE.md#reservations-and-admission) | unverified |

## Actors

P1–2 give the actor numbers. Q15 lists 18 role and client combinations. Apply the listed PRDs per client and approved duty. These are test combinations, never a grant of access. ACT-07 on A07 is supervisor-only. ACT-14 fulfils PRD 13–14 in the outlet POS. Guest identity on A10 uses the invitation without registration. All rows include [scope and session checks](EVIDENCE.md#scope-controls).

| ID | Persona | Delivery owner and client | Q15 PRDs | RMZ reviewer | Permitted duty and denial | Evidence | Status |
|---|---|---|---|---|---|---|---|
| ACT-01 | Employee | A01 Employee | 1, 3–7, 9–14, 16–26, 28–35, 37 | Product | Use own pass, visits, orders and bookings. Reject another employee's activity after switching profiles. | [Employee scope](EVIDENCE.md#scope-controls) | unverified |
| ACT-02 | Visitor / guest | A10 Visitor Web | 1, 4–7, 10, 13, 19, 23, 30, 31, 37 | Front office | Use active invitation. After checkout deny entry and new orders while resolving only named outstanding services. | [Guest scope](EVIDENCE.md#arrival-and-safety) | unverified |
| ACT-03 | Tenant admin | A08 Tenant Portal | 1–3, 5, 6, 8, 10, 17, 22, 24, 28, 33, 34, 37, 40, 42 | Tenant operations | Manage own employees, bays and vouchers with MFA. Deny another tenant's records and unassigned campuses. | [Tenant grants](EVIDENCE.md#identity) | unverified |
| ACT-04 | Site admin | A07 RMZ Portal | 1–3, 5, 8, 15, 16, 20, 25, 31, 37, 40–42 | Security | Set up tenants and permissions within the assigned site. Deny changes without MFA or outside it. | [Site grants](EVIDENCE.md#identity) | unverified |
| ACT-05 | Community / lobby manager | A06 Front Office, A07 RMZ Portal | 1, 20–22, 24, 26, 29, 37 | Front office | Assign own tower's requests and coordinate bookings. Reject cross-tower assignment and stale desk sessions. | [Lobby scope](EVIDENCE.md#handover) | unverified |
| ACT-06 | Reception / hostess | A06 Front Office, A07 RMZ Portal | 1, 10, 12, 23, 37 | Front office | Process arrivals, claims and parcels. Reject other-campus visitors and release without approval. | [Reception scope](EVIDENCE.md#handover) | unverified |
| ACT-07 | Supervisors, guards and security | A02 Security, A07 RMZ Portal | A02 1, 5, 10–12, 23, 30, 31, 37 / A07 1, 30, 37 | Security | Verify entry and patrol on duty. Separate guard response from supervisor monitoring. Reject a guard-only portal session. | [Duty grants](EVIDENCE.md#arrival-and-safety) | unverified |
| ACT-08 | Valet attendants | A03 Parking & Valet | 1, 7, 37 | Parking operations | Accept scoped vehicle custody. Reject parking-admin changes and unaccepted transfers. | [Valet scope](EVIDENCE.md#handover) | unverified |
| ACT-09 | Parking staff | A03 Parking & Valet | 1, 6, 8, 9, 37 | Parking operations | Manage assigned bays, exits and EV. Deny valet returns without a separate grant. | [Parking scope](EVIDENCE.md#mobility) | unverified |
| ACT-10 | Runners | A04 Delivery Runner | 1, 14, 37 | Delivery operations | Claim one eligible job. Hide former assignment details after custody transfer. | [Runner scope](EVIDENCE.md#handover) | unverified |
| ACT-11 | Facility team | A05 Facilities | 1, 22, 29, 37 | Facilities | Repair assigned jobs. Reject an unrelated operator's evidence upload or rating lookup. | [Repair scope](EVIDENCE.md#workplace-and-content) | unverified |
| ACT-12 | Content and marketing team | A07 RMZ Portal | 1, 17, 26–28, 35, 37, 41 | Marketing | Manage authorised campaigns and events. Reject Finance settlement changes. | [Publisher scope](EVIDENCE.md#workplace-and-content) | unverified |
| ACT-13 | Finance | A07 RMZ Portal | 1, 15, 27, 32–34, 36, 37, 40 | Finance | Reconcile authorised partners. Deny access to guest contact details and marketing controls. | [Finance scope](EVIDENCE.md#funding-and-finance) | unverified |
| ACT-14 | F&B outlet staff and owners | A09 Partner Portal, own POS | 1, 13–17, 29, 32, 33, 35–37, 40 | Partner operations | Fulfil in own POS. Test assigned staff and owner permissions separately. Deny another outlet's orders or payouts. | [Outlet scope](EVIDENCE.md#commerce) | unverified |
| ACT-15 | Event organisers | A09 Partner Portal | 1, 26, 27, 32, 36, 37, 40 | Events | Manage own event, admissions, terms and payouts. Deny other organiser data and stale export links. | [Organiser scope](EVIDENCE.md#reservations-and-admission) | unverified |

## Providers

IDs follow PRD pp. 10–11. The assigned connector lead owns the evidence in the [integration workstreams](../MASTER_PLAN.md#wave-1--architecture-and-contracts). PRDs below identify starting points. Apply the [provider protocol](EVIDENCE.md#providers) to every applicable flow and the full [§8 failure list](../MASTER_PLAN.md#8-third-party-integration-plan) per version.

| ID | Integration · first checks | Owner | PRD | RMZ reviewer | Demonstrate and challenge | Evidence | Status |
|---|---|---|---|---|---|---|---|
| INT-01 | Razorpay · M2–M4 | Commerce integrations | 6, 7, 9, 13, 20, 26, 27, 32–36 | Finance | Test RMZ account payments, Route, refunds, meal cards and settlement. Reject wrong-account callbacks. Reconcile duplicate, uncertain, declined, disputed, delayed and failed flows. | [Gateway reconciliation](EVIDENCE.md#funding-and-finance) | unverified |
| INT-02 | Access control · M2 | Campus integrations | 5, 10, 11 | Security | Test installed readers, QR, NFC, Wallets, visitor, cab and delivery access. Deny expired, revoked and wrong-campus scans. Reconcile outage, repeat scan and replay. | [Reader matrix](EVIDENCE.md#arrival-and-safety) | unverified |
| INT-03 | Parking operator · M2 | Campus integrations | 5–8 | Parking operations | Check ANPR, FASTag, pass, bays and valet. Deny foreign quota, handle plate failure, deduplicate exit and resolve uncertain payment. | [Lane comparison](EVIDENCE.md#mobility) | unverified |
| INT-04 | Outlet POS · M3 | Commerce integrations | 13–15, 32, 36 | Food operations | Trace menu, stock, price, order and status per outlet. Reject stale price and foreign outlet. Recover lost reply, rejection, late success and repeated readiness. | [Version inventory](EVIDENCE.md#providers) | unverified |
| INT-05 | SMS gateway · M1 onward | Messaging integrations | 1, 10, 13, 31, 37 | Communications | Verify RMZ sender, OTP, passes, alerts and pickup. Reject expired OTP and stale recipient. Trace delayed receipt and rejected template. | [SMS receipts](EVIDENCE.md#providers) | unverified |
| INT-06 | Email service · M1 onward | Messaging integrations | 1, 3, 10, 37 | Communications | Send welcome, OTP, verification, passes and receipts from RMZ domain. Suppress wrong-tenant recipient. Handle bounce, duplicate dispatch and temporary failure. | [Domain receipts](EVIDENCE.md#providers) | unverified |
| INT-07 | FCM/APNs · M1 onward | Messaging integrations | 10, 14, 30, 31, 37 | Operations | Test all six apps on both OSes. Reject expired tokens, late push and stale deep links after shift change, with no previous operator preview. | [Push observations](EVIDENCE.md#devices-and-design) | unverified |
| INT-08 | WhatsApp BSP · M1 onward | Messaging integrations | 10, 13, 37 | Communications | Use approved templates for invitations, passes, updates and pickup. Reject withdrawn recipients. Handle template rejection, uncertain acknowledgement and replay. | [Template receipts](EVIDENCE.md#providers) | unverified |
| INT-09 | EV operator · M2 | Campus integrations | 9, 32, 36 | Parking operations | Reconcile availability, booking, meter, payment and settlement. Deny another site's charger and stale reservation. Test contention and interruption. | [Meter settlement](EVIDENCE.md#mobility) | unverified |
| INT-10 | Indoor maps · M4 | Campus integrations | 19 | Campus operations | Trial employee and guest routes. Exclude restricted rooms. Exercise closed or inaccessible route, missing floor and denied location before recommendation. | [Route comparison](EVIDENCE.md#devices-and-design) | unverified |

## Production conditions

[PRD pp. 13–14 and Q18 mapped in §15.1](../MASTER_PLAN.md#151-production-acceptance-record). The owner column retains the plan's evidence leads. For RMZ-led rows, delivery prepares the supporting material. An independent authorised person reviews the result. Use the [run record](README.md#record-a-run) to capture readiness and live decisions separately.

| ID | Condition | Evidence owner | RMZ reviewer | Required demonstration and failure control | Evidence | Status |
|---|---|---|---|---|---|---|
| SAT-01 | Complete | Engineering lead | Product | Match every capability, journey, actor and provider version to end-to-end production results. Keep a missing outlet version or simulated-only interface open. | [Live coverage](EVIDENCE.md#providers) | unverified |
| SAT-02 | Scalable | Performance lead | Technology | Test agreed entry and lunch peaks, soak, recovery and uptime. Include scope denials under load. Keep separate 1.5× stress and recovery results. | [Load report](EVIDENCE.md#workload) | unverified |
| SAT-03 | Easy to change | Platform and Payments | Architecture | Time a configuration-only flow change, add campus, tenant and capability, swap payment connector. Reject access expansion and prove unchanged released clients and unrelated services. | [Change rehearsal](EVIDENCE.md#providers) | unverified |
| SAT-04 | True to design | RMZ Product | Product design | Compare all approved screen revisions and states on phone, tablet and desktop. Test denied access and accessibility. Resolve differences with RMZ approval. | [Design comparisons](EVIDENCE.md#devices-and-design) | unverified |
| SAT-05 | Tested | Quality engineering | Technology | Show coverage by component and passing critical journeys, including role denials. Flag skipped suites and individual shortfalls even when totals pass. | [Coverage reports](EVIDENCE.md#merge-and-release) | unverified |
| SAT-06 | Quality gate | Engineering lead and RMZ Technology | Change authority | Prove a failing change and an unapproved critical change cannot merge. Verify independent human review of every change including AI output. | [Merge decisions](EVIDENCE.md#merge-and-release) | unverified |
| SAT-07 | Secure | Security | Security | Check PRD §6, India boundaries, encryption, secrets, MFA, tenant denials, audit, privacy and independent assessment. Block unresolved critical or high findings. | [Clearance record](EVIDENCE.md#operating-controls) | unverified |
| SAT-08 | Environments | Cloud platform | Cloud governance | Compare Google Cloud projects, policies, release identities, billing and costs. Deny non-production identities production rights and prevent production simulation. | [Environment comparison](EVIDENCE.md#operating-controls) | unverified |
| SAT-09 | Observability | Operations | Operations | Demonstrate monitoring, alert and approved crash reporting before launch. Detect a dropped signal and verify escalation, recovery and redaction. | [Incident exercise](EVIDENCE.md#operating-controls) | unverified |
| SAT-10 | Analytics | Reporting | Data and analytics | Trace every screen and key action to both RMZ sinks. Detect missing and duplicate receipts, reject cross-tenant reports and replay only the failed destination. | [Event reconciliation](EVIDENCE.md#operating-controls) | unverified |
| SAT-11 | Production-ready | Release lead | Release authority | Demonstrate six apps in both stores under RMZ accounts, four live web apps and campus configuration. Deny access outside the enabled pilot cohort. | [Release inventory](EVIDENCE.md#merge-and-release) | unverified |
| SAT-12 | Handover-ready | RMZ Technology | Technology assurance | Have a successor rebuild from RMZ's repository. Verify infrastructure, pipelines, runbooks, ADRs, licences and rights. Expose missing steps or dependence on a former operator's credentials. | [Handover drill](EVIDENCE.md#merge-and-release) | unverified |
| SAT-13 | Migrated | Migration and Finance | Operations | Match users, grants, tenants, outlets, histories and finances without re-enrolment. Rehearse deltas, parallel operation, cancellation and rollback. Reject restored access and double fulfilment. | [Cutover comparison](EVIDENCE.md#migration-and-pilot) | unverified |
