# Web acceptance catalogue

The heading gives walkthrough task, application owner and PRD persona. Each screen has a proposed route and PRD references. Apply [WEB-01 through WEB-07](README.md#isolation-and-interruption-tests) to every applicable action, including direct requests and job retries. Use the first available milestone for each capability in [§24](../../../docs/MASTER_PLAN.md#241-forty-capabilities-by-primary-milestone) and repeat the full journey as dependencies arrive. PRD-01 and PRD-37 apply to each role. The [acceptance register](../../../docs/assurance/TRACEABILITY.md#journeys) assigns the corresponding evidence and reviewer. Operation keys are integration points, never grants. All checks below require synthetic actors and provider simulations until live testing is approved.

## A07 · RMZ Portal

### W-11 · A07 · 4 · Site administrator

**Screens** `/tenants` `/verification` `/duties` `/campus` · PRD-02 PRD-03 PRD-05 PRD-08 PRD-15 PRD-16 PRD-20 PRD-25 PRD-31 PRD-40 PRD-41 PRD-42

- **Exercise** Register T1 and its first administrator. Configure different verification rules at C1 and C2. Review only flagged sign-ups by tenant and approve or reject with evidence. Assign a guard to gate 2 for one duty. Check campus permissions, bay quotas, outlet and retail listings, amenity availability, shuttle changes and permitted reports or publication previews. Send a controlled drill to C1 pilot, legacy and active guest cohorts. Reconcile intended, delivered, pending and failed counts separately.
- **Boundary** Refuse missing MFA, self-elevation, another campus and gate 1 access. Race opposite decisions on one case. Refresh the winning version after conflict or timeout. Revoke duty with an old browser open and preserve an unrelated assignment. No drill recipients or shuttle updates at C2.
- **Access** Group exceptions by tenant with counts and labelled decisions. Confirm the selected resource and duty window in text. Focus the next unresolved case.
- **Operations** `registerTenant` `configureCampusAccess` `listVerificationCases` `decideVerification` `assignOperatorDuty` `revokeGrant` `getIdentityOperation` `setParkingAllocation` `listCampusOutlets` `listRetailListings` `previewPublication` `listBookingSlots` `getBookingSlot` `setBookingSlotAvailability` `listShuttleTimetables` `publishShuttleTimetable` `createEmergencyBroadcast` `getEmergencyBroadcast`

### W-12 · A07 · 5 · Lobby manager

**Screens** `/lobby` `/requests` `/help` · PRD-20 PRD-21 PRD-22 PRD-24 PRD-26 PRD-29

- **Exercise** Combine only authorised Tower B open work and bookings, including wellness and legacy reservations, in one queue. Keep source, status, overdue flag, event schedule and last refresh visible. Assign a repair to Facilities, follow progress and evidence to closure and see permitted feedback. Resolve a tenant chat or ticket with history.
- **Boundary** Deny another tower, ineligible assignee and edits to legacy inventory. Race two managers. Reopen the authoritative assignment after timeout. If one feed fails, name the missing source, retain permitted results and retry only that feed. Never report the tower clear on partial data.
- **Access** Provide keyboard list navigation, labelled filters and textual urgency. Preserve the focused row through live resorting or return to the queue heading after removal.
- **Operations** `listServiceRequests` `getServiceRequest` `assignServiceRequest` `listTowerBookings` `listCampusEvents` `listHelpCases` `getHelpHistory` `replyToHelpCase` `resolveHelpCase` `getRatingSummary` `getWorkplaceOperation`

### W-13 · A07 · 6 · Reception

**Screens** `/reception` `/parcels` `/found-items` · PRD-10 PRD-12 PRD-23

- **Exercise** Show today's expected visitors and member progress by group. Use the same check-in action as Front Office. A successful authorised reception scan confirms one arrival per guest with or without a prior gate scan. Track the one host alert separately from delivery. Check out one member while others remain active. Log a parcel, notify its intended employee, require their explicit approval and verify recipient, code, expiry and custody for one collection. Verify ownership before one lost-item return.
- **Boundary** Race two desks and a late scan against checkout. A gate scan, lookup, failed scan or parking alone sends no alert. Keep FIRST_SCAN disabled outside an approved alternative fixture. Reject wrong desks, unapproved parcels, reused codes and unrelated claims. Lose a reply during operator change and resolve through WEB-04 with explicit custody acceptance.
- **Access** Announce the scan decision, group progress and pending approval without reading codes. Request camera only for a scan. On refusal give an accessible staffed reader path with the same checks.
- **Operations** `listExpectedVisitors` `validateCampusPass` `resolveVisitorScan` `checkInVisitor` `checkOutVisitor` `getVisitorOperationStatus` `logParcel` `receiveParcelDraft` `listParcels` `offerParcelHandover` `acceptParcelHandover` `collectParcel` `listWorkplaceItems` `reportWorkplaceItem` `offerItemCustody` `acceptItemCustody` `listItemClaims` `getItemClaim` `reviewItemClaim` `recordItemReturn`

### W-15 · A07 · 7 · Security supervisor

**Screens** `/incidents` · PRD-30

- **Exercise** Trigger one-tap guest and employee SOS separately. Observe opening, assignment, guard acceptance in Security, response, escalation and closure with automatic history. Reveal location, source and age or landmark fallback only to authorised responders or reviewers. Measure response from server timestamps.
- **Boundary** Revoke a responder, drop push and leave one alert unanswered. Verify escalation independently of polling. Deny off-duty assignment and guard-only response actions on the portal. Recover one incident after duplicate hints and a missing reply.
- **Access** Announce a new urgent incident once. Provide location as text, maintain a persistent open list and show the verified staffed alternative when delivery is uncertain.
- **Operations** `listIncidentAlerts` `getIncident` `recordIncidentResponse` `getAccessOperationStatus`

### W-16 · A07 · 7 · Security supervisor

**Screens** `/security` · PRD-30

- **Exercise** Review gates, on-duty guards by area, rounds, late or missing checkpoints, open and closed incidents and response times together. Reconcile the SECURITY_DAILY report against the same campus and day.
- **Boundary** Deny guard-only accounts, unassigned campus details and Finance reports. Disconnect a gate and delay the report. Mark unknown and stale values, then catch up without counting a replayed response twice.
- **Access** Provide a table alternative to the map and charts with accessible names for offline gates, overdue rounds, timestamps and units. Preserve focus as live counts change.
- **Operations** `getSecurityOverview` `getPatrolRound` `getIncident` `getScopedReport`

### W-21 · A07 · 12 · Content and marketing

**Screens** `/publications` `/audiences` `/engagement` · PRD-17 PRD-26 PRD-27 PRD-28 PRD-35 PRD-41

- **Exercise** Preview and schedule home banners, news, brand or outlet offers, paid placements, announcements, polls, surveys and event galleries. Verify audience, time zone and effective interval before publishing. Review event and reward campaigns within scope. Revise or withdraw and check same-day CONTENT_ENGAGEMENT for the selected publication and poll responses for the permitted audience. Count views, taps and verified redemptions separately.
- **Boundary** Try a foreign audience, a stale revision, missing schedule acknowledgement and withdrawal while a cached preview is open. Verify one effective publication, reader invalidation even on a lagging replica and no publication to excluded tenants. Roll back configuration without resurrecting withdrawn content.
- **Access** Label preview and live content distinctly. Provide keyboard scheduling, text alternatives and tabular metrics. Return focus to the publication after dismissal.
- **Operations** `createPublication` `previewPublication` `revisePublication` `schedulePublication` `withdrawPublication` `getContentOperation` `getSurveyResults` `listCampusEvents` `createCampusEvent` `cancelCampusEvent` `getScopedReport`

### W-22 · A07 · 13 · Finance

**Screens** `/reconciliation` `/exceptions` `/terms` · PRD-15 PRD-27 PRD-32 PRD-33 PRD-34 PRD-36 PRD-40

- **Exercise** Match FINANCE_DAILY to the operational ledger. Trace collections, benefits, refunds, taxes, fees, partner transfers and RMZ share to source, gateway and bank references in integer paise. Inspect the terms version at sale. For ₹35,200 due with ₹500 disputed, show ₹34,700 separately releasable. Carry documented pending or unpaid balances with evidence, age, owner and next step.
- **Boundary** An unexplained difference blocks close. A report alone cannot close the ledger. Reject partner attempts to edit terms. Race two closers, replay callbacks and lose a refund reply after payment. Recover one closure and one linked correction. Distinguish instructed from bank-settled funds and verify a late post-payout adjustment.
- **Access** Read amounts with currency and column labels. Link a blocked close to the exact unresolved row. Keep evidence and exception actions keyboard reachable.
- **Operations** `getDailyReconciliation` `getReconciliationExceptions` `documentFinanceException` `closeReconciliationDay` `getFinanceTrace` `getPartnerTerms` `setPartnerTerms` `getPartnerPayouts` `openPayoutDispute` `resolvePayoutDispute` `getRefund` `getFinanceOperation` `getScopedReport`

## A08 · Tenant Portal

### W-08 · A08 · 3 · Tenant administrator

**Screens** `/people/import` `/people/codes` · PRD-02 PRD-03 PRD-42

- **Exercise** As the appointed admin, upload 4,000 synthetic rows, inspect 12 issues and choose to skip them. Confirm 3,988 queued invitations and track delivery separately. Repeat with corrected rows, individual entry, company-domain signup and an alternative batch of 4,000 login codes without names, phones or emails. Exercise all three verification levels and escalate ambiguous matches to site review.
- **Boundary** Deny another tenant's import, a reused code and domain mismatch. Commit concurrently and lose the reply. Reopen the same batch with cursor and version. No repeated invitations, unrelated identity merges or raw rows in logs. Distinguish queued, delivered and failed.
- **Access** Provide file chooser and keyboard correction or skip. Link the issue summary to each row across pages, retain focus after correction and announce revised totals.
- **Operations** `importEmployees` `getEmployeeImport` `resolveImportRow` `confirmEmployeeImport` `issueLoginCode` `getIdentityOperation`

### W-09 · A08 · 3 · Tenant administrator

**Screens** `/settings` `/benefits` `/service` `/usage` · PRD-05 PRD-06 PRD-08 PRD-10 PRD-17 PRD-22 PRD-24 PRD-28 PRD-33 PRD-34 PRD-40 PRD-42

- **Exercise** Within the assigned quota split 600 bays into 200 fixed and 400 flexible. Check level availability, regular visitor approvals, host-paid parking, permitted offers and community content. Issue recurring 20% lunch and free parking or amenity vouchers. Verify eligibility at point of use, zero or residual payment and meal-card outcomes. Confirm immediate effective changes. Raise a scoped repair or help request and follow history through closure. Verify the permitted requester can rate the closed repair.
- **Boundary** Race for the last bay, exceed quota and replay a voucher issue after timeout. Verify one assignment and one benefit. Refuse cross-team approvals and guest records. Compare seven dated TENANT_USAGE snapshots under the selected team grant. Surface missing days and avoid summing distinct people across days.
- **Access** Label fixed, flexible, assigned and free counts. Explain recurrence and expiry before confirmation. Supply a keyboard-accessible table and an explicit data freshness warning.
- **Operations** `getParkingAvailability` `listParkingBays` `setParkingAllocation` `assignParkingBay` `getMobilityOperation` `listExpectedVisitors` `approveVisitMember` `revokeVisitMember` `listActiveOffers` `getPublication` `issueVoucher` `getFinanceOperation` `createServiceRequest` `getServiceRequest` `openHelpCase` `getHelpHistory` `submitRating` `getScopedReport`

### W-10 · A08 · 3 · Tenant administrator

**Screens** `/people/departures` · PRD-03 PRD-05 PRD-08 PRD-10 PRD-33 PRD-42

- **Exercise** Review one leaver and a list, then confirm once. Track one outcome per employment. Immediately deny the affected local sessions, grants, passes and future invites. Display legacy denial, cancellations, refunds and inventory restoration separately until verified. Return a bay to its own pool. Preserve history and independent employment.
- **Boundary** Reject a foreign leaver and keep remaining rows explicit. Race offboarding against an old tab, job and in-flight booking with stale Redis. Reconcile by employment after timeout. Keep uncertain legacy denial blocked, alerted and open, including through rollback. Revoking a single duty leaves employment and unrelated duties available.
- **Access** Read the affected employment and count before confirmation. Keep focus on the result summary and provide text status per row and dependency, including pending outcomes.
- **Operations** `offboardEmployee` `getEmployeeDeparture` `getIdentityOperation`

## A09 · Partner Portal

### W-23 · A09 · 14 · Outlet staff and owner

**Screens** `/outlet/orders` `/outlet/offers` `/outlet/sales` · PRD-13 PRD-14 PRD-15 PRD-16 PRD-17 PRD-29 PRD-32 PRD-33 PRD-35 PRD-36 PRD-40

- **Exercise** On a phone, review the assigned outlet’s orders and permitted delivery status. Compare live prices and stock from W-07 to its POS. Staff prepare, hand over pickup and handle runner collection in their POS. A permitted owner publishes a timed lunch offer and reviews opening hours, ratings, discounts, rewards, daily sales, refunds, holds and payouts. Compare OUTLET_DAILY and settlement under applicable terms.
- **Boundary** Switch only the outlet within the same partner. Try copied order, promotion, rating, sales, payout and export IDs. Refuse ungranted owner actions and organiser access. Simulate an unavailable POS, stale menu, duplicate readiness and lost publication reply. Show pending status, reconcile once and expire the offer on schedule. No portal fulfilment or counter payment.
- **Access** Preserve the outlet label on narrow screens. Expose stock status, rating count and payout date as text. Restore focus after offer preview.
- **Operations** `listOutletOrders` `getDeliveryProgress` `listRetailListings` `createPublication` `previewPublication` `schedulePublication` `withdrawPublication` `getContentOperation` `getRatingSummary` `getPartnerTerms` `getPartnerPayouts` `getScopedReport`

### W-24 · A09 · 15 · Organiser

**Screens** `/events` `/events/admission` `/events/settlements` · PRD-26 PRD-27 PRD-32 PRD-36 PRD-40

- **Exercise** Publish free and paid events with approved venue, capacity, dates, doors and effective terms. Track live bookings, sales, cancellations and refunds. Use the same campus entitlement for admission, then reconcile ORGANISER_SALES by event to terms at sale, payout due date and actual settlement including post-event delay.
- **Boundary** Deny another organiser's bookings, exports or terms. Reject wrong event, door, time, missing registration, cancellation and refund. Race two assigned doors for the last admission. Show one admission and one duplicate. Lose the reply, reconnect and look up status before another scan. No offline admission, second settlement or scanning grant implied by sales access.
- **Access** Name the event and door before enabling the camera. Announce admitted, duplicate, denied or unresolved in text. Offer an authorised accessible reader alternative with the same live decision.
- **Operations** `createCampusEvent` `listCampusEvents` `cancelCampusEvent` `getOrganiserTerms` `getOrganiserEventSales` `validateEventTicket` `getEventOperation` `getPartnerPayouts` `getScopedReport`

## A10 · Visitor Web

### W-06 · A10 · 2 · Invited visitor

**Screens** `/visit` `/pass` `/directions` `/parking` `/help` `/claims` `/privacy` · PRD-04 PRD-05 PRD-06 PRD-07 PRD-10 PRD-19 PRD-23 PRD-30 PRD-31

- **Exercise** Open an SMS, email or WhatsApp invitation with no signup. Review, change or withdraw purposes independently. Show one rotating campus pass for parking fallback, gate, turnstile and reception. Only reception triggers the pilot arrival alert. Follow an accessible route across buildings and floors to the meeting, outlet or amenity. View a drill, report a lost item and follow the desk-matched claim. Request a valet return in advance. Display the guest-link or host payer, fee and verified receipt. Resolve the parking settlement’s existing obligation ID. Offer payment only to the authorised visitor payer on a first attempt or after definitive failure.
- **Boundary** Reject expired or copied credentials, another group member, restricted destinations, wrong PIN and new work after [checkout](README.md#visitor-checkout-test). Repeated valet requests create one return. If staff release a vehicle during payment uncertainty, show release and payment separately. Reconcile before recovery and escalate unpaid balances to Finance. Never issue a separate parking QR.
- **Access** Keep pass and SOS one tap away while eligible. Describe pass validity and rotation without exposing its payload. No camera needed to display it. Give text directions and manual floor or landmark when location is denied. Start SOS immediately with available timestamped location or none, then offer a manual update. If unconfirmed, show staffed contact now. Follow W-15 through closure.
- **Operations** `verifySignIn` `getVisitorItinerary` `getConsentChoices` `setConsentChoice` `requestIdentityPrivacy` `getIdentityPrivacy` `issueCampusCredential` `listMyCampusEntries` `listWayfindingLocations` `getIndoorRoute` `listParkingSessions` `getParkingSession` `requestValetReturn` `getPaymentIntent` `getPaymentMethods` `startPaymentAttempt` `getFinanceOperation` `getMobilityOperation` `listCampusAlerts` `createIncident` `updateIncidentLocation` `getIncident` `getAccessOperationStatus` `reportWorkplaceItem` `createItemClaim` `getItemClaim` `getOutstandingVisitService`

### W-07 · A10 · 2 · Invited visitor at outlet

**Screens** `/outlet` `/order` · PRD-10 PRD-13

- **Exercise** Scan the campus and outlet QR. Use an active visit or redeem a one-time handoff from the original browser. Match live prices and stock to Employee, quote and review changes, then pay on the same web journey via UPI, card or another eligible method. Validate returns server-side. Track the original order through POS acceptance and readiness. Receive an expiring pickup code by SMS or WhatsApp. Race two redemptions and verify one collection with no runner job.
- **Boundary** Deny public QR alone, wrong campus, expired handoff, code reuse, desk delivery and counter payment. Recheck stock before submission. A lost payment or POS reply stays pending, with no second charge, premature refund or code. Resolve via original reference or staffed review. Confirmed POS rejection reverses captured funds and eligible benefits once, excludes payout and stays terminal after late success. Check out between payment and pickup and run the named ORDER test.
- **Access** Use labelled quantity controls, announce repricing and show itemised totals. Restore focus to order status on payment return. Give written pickup instructions and accessible help if messaging fails.
- **Operations** `issueVisitorHandoff` `verifySignIn` `getOutletMenu` `quoteFoodCart` `placeFoodOrder` `createPaymentIntent` `getPaymentMethods` `startPaymentAttempt` `getPaymentIntent` `getFoodOrder` `getFoodOperation` `getFinanceOperation` `getOutstandingVisitService`
