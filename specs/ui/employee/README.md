# Employee Expo · A01

Wave 1 · ACT-01 · Contract 1.0.0 · **Unverified product journeys**

The [acceptance register](../../../docs/assurance/TRACEABILITY.md#actors) assigns Employee 32 Phase 1 capabilities. Each row below is a functional screen or region. Design may combine them or change navigation. An employee acts only for their verified employment, tenant, campus and permitted resources. Tenant management, gate decisions, desk check-in, custody, dispatch, fulfilment, financial adjustments and publishing belong to their respective operators.

## What exists today

The [Employee preview](../../../apps/mobile/employee/README.md) has one synthetic session. [EmployeeShell](../../../apps/mobile/employee/src/shell/EmployeeShell.tsx) combines four tabs and local panels. [AccountPanel](../../../apps/mobile/employee/src/panels/AccountPanel.tsx) displays a locally rotating demo QR. SOS opens a simulation with a separate start button. The [store](../../../apps/mobile/employee/src/domain/store.ts) uses local contacts, slots, readiness timers and customer-marked collection. [Browser journeys](../../../tests/mobile/employee/flows.ts) and [Maestro smoke](../../../tests/mobile/employee/smoke.yaml) exercise that design. Keep them with the labelled fixtures while Design owns this tree.

After handover, isolate fixtures to explicit development builds and clear them before authentication. M1 connects identity and privacy. M2 adds real pass, mobility, guests and safety paths. M3 brings ordering and benefits. M4 completes workplace, events and contextual home. Never fall back to demo credentials, simulated actions or locally confirmed outcomes when a service fails. Change affected selectors, references and accessibility tests together under [CI design rules](../../../docs/CI.md#changing-a-design). RMZ has final design approval.

## Screen and operation map

Use the exact operation IDs below through one generated client and one shared hook per action. A dash means no call of that kind on this region. The [test contract](TESTS.md) specifies recovery, denial, state and device checks for **every row**. IDs stay stable across design changes. PRD numbers are Employee's actor coverage. PRD-08, 15, 27, 36, 40, 41 and 42 are dependencies or controls, never extra grants.

### M1 · Sign-in and profile

| ID | Screen | PRDs | Reads | Commands | Observable test |
|---|---|---|---|---|---|
| E01 | Sign-in and verification | 1, 3 | — | requestOtp, verifySignIn | Open an individual or bulk invitation, verified work domain or returning account. Accept the contact-free code alone for eligible accounts. Require admin MFA even when an administrator also has an employee grant. On ambiguous match show site review without a session. Reject expired proofs and reuse. |
| E02 | Session, campus and sign-out | 1, 3 | getIdentitySession | revokeIdentitySession | Check current employee grant at all three verification levels. Confirm tenant and campus from trusted context. Revoke one employment and prove both systems deny it while a separate assignment survives. |
| E03 | Consent and privacy requests | 4 | getConsentChoices, getIdentityPrivacy | setConsentChoice, requestIdentityPrivacy | Show readable purpose and notice version, unanswered choices and dated receipts. Accept, decline, change, withdraw, request access, correction or erasure. Distinguish pending acknowledgements, restricted retention and completion. |
| E04 | Notices and device registration | 37 | getNotificationBinding, resolveNotificationHint | bindNotificationDevice, revokeNotificationDevice | Use the employee binding only. Resolve opaque hints, then fetch the destination again. Test available SMS, email, push and WhatsApp routes. Reject stale bindings and copied links after sign-out. |

### M2 · Arrival, guests and emergency help

| ID | Screen | PRDs | Reads | Commands | Observable test |
|---|---|---|---|---|---|
| E05 | Campus pass and entry history | 5 | listMyCampusEntries | issueCampusCredential | One tap from Home opens the same entitlement for parking, gate and turnstile. Rotate by authoritative expiry. Verify QR, NFC and both Wallets on compatible devices. Show one entry per passage. Remove expired or denied material. |
| E06 | SOS and response | 30 | listIncidentAlerts, getIncident | createIncident, updateIncidentLocation | One tap sends immediately, even without location or push. Offer landmark and floor. Recover the caller's open incident and show verified response status. Dismissal never closes it. |
| E07 | Critical campus alerts | 31, 37 | listCampusAlerts | — | Show current drill or emergency instructions to the intended audience even after a missed push. Exclude expired broadcasts and other campuses. A recipient cannot send an alert. |
| E08 | Parking and receipt | 6 | listParkingSessions, getParkingSession | — | Rediscover bay, level, entry method and exit. Show automatic fee or zero receipt. Keep staff release separate from payment. Use E17 on the existing obligation only after verified nonpayment. |
| E09 | Valet | 7 | getParkingSession | requestValetReturn | Display recorded bay, request in advance and check custody after repeated taps. Wrong PIN keeps custody open. Verify one automatic fee on authorised handback. |
| E10 | EV charging | 9 | listMobilityVehicles, listEvSlots, listEvReservations, getEvReservation | reserveEvSlot, confirmEvReservation, cancelEvReservation | Check an equipped campus. Race the last slot. Re-read hold, provider session and meter after interruption. Match one payment and receipt. No stale availability confirmation. |
| E11 | New and recent guests | 10 | listRecentGuests | resolveGuestContacts | Send new contact rows only to Identity. Show masked eligible recent guests and correct row errors. Remove contacts and unsent roster on scope change. |
| E12 | Individual and group invitations | 10, 37 | listWayfindingLocations, listExpectedVisitors | reviewVisitRoster, createVisit, revokeVisitMember | Review opaque members with one schedule and place. Distinguish held approval, delivery and arrival per member. Retry a lost reply without resending. Revoke a member, then deny a late scan. |
| E13 | Cab and courier | 11 | listVehiclePreapprovals | preapproveVehicleVisit, revokeVehiclePreapproval | Match authorised subject, gate and window. Revoke before arrival. Verify Security rejects the expired, wrong-gate or revoked permit. |
| E14 | Parcels | 12 | listParcels | decideParcelRelease, requestParcelPickupCode | Approve or decline explicitly as intended recipient. Replace a lost or expired code. Require separate staffed collection with the valid code and recipient proof. Race gate and desk across handover for one release. |

### M3 · Commerce

Use E17 for customer checkout across domains, starting with the M2 mobility subset. Display only the server's allowed methods and integer-paise amounts formatted in INR. A payment return prompts verification. Only the owning service can confirm a booking, order or admission.

| ID | Screen | PRDs | Reads | Commands | Observable test |
|---|---|---|---|---|---|
| E15 | Outlet, menu and cart | 13, 14 | listCampusOutlets, getOutletMenu, listDeliveryDestinations | quoteFoodCart, placeFoodOrder | Compare price and stock with guest web and POS. Requote a changed menu. Choose pickup or a permitted desk before submit. A submitted order has one immutable mode. |
| E16 | Order and pickup | 13 | listMyFoodOrders, getFoodOrder, getFoodPickupCode | — | Show funded POS progress or pending review. Reveal one expiring pickup code only for eligible ready pickup. POS validates it once. No runner, customer self-collection action or counter payment. |
| E17 | Checkout, receipts and refunds | 32, 34 | getPaymentMethods, getPaymentIntent, getRefund, listMyPaymentActivity | createPaymentIntent, startPaymentAttempt | Test eligible meal card, decline, new permitted method, interrupted UPI return and duplicate callback. Reconcile one obligation. A timeout cannot cause another charge or refund. |
| E18 | Desk delivery progress | 14 | getDeliveryProgress | — | Follow one ready job by order. Observe pickup, transfer pending, failed handover and eventual delivery. No pickup code, employee PIN, photo, signature, scan or completion control. |
| E19 | Vouchers and rewards | 33, 35 | getPaymentBenefits | — | Apply through E17 to eligible purchases. Check ₹200 less 20% leaves ₹160, free use creates no cash charge, concurrent use is bounded, and eligible points and benefits reconcile once after cancellation. |
| E20 | Retail, pop-ups and deals | 16, 17 | getHome, listRetailListings, listActiveOffers, getPublication | — | Show current location, hours, closed state, outlet or brand terms and labelled paid placements. Suppress expired, withdrawn and mistargeted items. |

### M4 · Home and campus services

Start the signed-in shell in M1. Place E05 and E06 independently of home content in M2. Keep the two shortcuts usable during loading, empty content, reordering, large text and recoverable content errors.

| ID | Screen | PRDs | Reads | Commands | Observable test |
|---|---|---|---|---|---|
| E21 | Smart home and live activity | 18 | getHome | — | Change time, assignments and activity. Resolve authorised references through their own detail hooks. Show meal and court together without a reload. Remove withdrawn content and revoked actions even if a previous snapshot remains cached. |
| E22 | Indoor directions | 19 | listWayfindingLocations, getIndoorRoute | — | Walk a step-free multi-floor route to room, outlet and amenity. Select a landmark if location is denied. Reject stale map versions and restricted destinations. |
| E23 | Amenities, wellness and booking history | 20, 21 | listBookingSlots, getBookingSlot, listMyBookings, getBooking | createBookingHold, confirmBooking, cancelBooking | Exercise rooms, courts, gyms, classes, showers and lockers. Confirm a funded live hold, cancel once and release capacity. Show legacy bookings read-only. Reverse late capture once without reopening the slot. |
| E24 | Repairs | 22 | listServiceRequests, getServiceRequest | createServiceRequest | Raise a scoped issue. Follow assignment, progress, closure and E29 feedback. Deny an unrelated request and prevent premature completion on a delayed notice. |
| E25 | Lost and found | 23 | listWorkplaceItems, listItemClaims, getItemClaim | reportWorkplaceItem, createItemClaim | Report, claim a desk-matched item, verify a denial and observe one staff-confirmed return after competing claims. No general lookup of other claimants. |
| E26 | Help desk | 24 | listHelpCases, getHelpHistory | openHelpCase, replyToHelpCase | Resume a chat or ticket by sequence after disconnect. Show one copy of each reply and verified closure. Reject a stale transcript from another employee. |
| E27 | Shuttles | 25 | listShuttleTimetables | — | Display this campus's revised timetable on reconnect. Distinguish no scheduled service from failed refresh. Never display another campus's run. |
| E28 | Events and registration | 26 | listCampusEvents, listMyEventRegistrations, getEventRegistration | registerForEvent, cancelEventRegistration | Verify free and paid registration and use the existing campus entitlement. Race two doors for one admission. Deny cancelled, refunded, wrong-event and unregistered use. |
| E29 | Feedback | 29 | — | submitRating | Link an eligible outlet, event or closed service to the correct evidence. Reject unrelated submissions and duplicate effects. Verify permitted recipients separately. |
| E30 | Community | 28 | getHome, getPublication | submitSurveyResponse | Show targeted news, announcements, galleries, polls and surveys. Reject a stale revision or repeat vote. Withdraw while reading and remove the item on invalidation. |

## Validation

Run from the repository root with the reviewed runtime and existing dependencies.

```sh
node_modules/.bin/vitest run specs/ui/employee/tests --maxWorkers=1
```

[Consumer checks](tests/employee.spec.ts) compare the map with the actor and journey register and exercise versioned operation schemas using synthetic data. [Session tests](tests/session.spec.ts) exercise shared authorisation, generated hooks and the SDK with a synthetic writer and transport. Neither suite runs the Employee UI or proves service enforcement, device behaviour or provider integration. Keep the [test contract](TESTS.md) open for device, service and business evidence.
