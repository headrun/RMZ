# Visitor Web · A10

The invited guest opens one member of one visit, without an account. W-06 covers the campus pass, directions, guest parking, consent and help. W-07 covers a pickup order and its payment. [The web catalogue](../../../specs/ui/web/journeys.md#a10--visitor-web) and [checkout rules](../../../specs/ui/web/README.md#visitor-checkout-test) define the remaining acceptance work.

## Local walkthrough

Start this workspace's Next development server and open `/preview`. This route returns 404 outside development. The landing page, `/visit` and `/outlet` never consume a proof on GET. The outlet alone provides no access.

1. Open the sample invitation. Show the non-scannable pass and dismiss it with Escape. Use the step-free route to the meeting. Try privacy choices, a lost-item report and SOS with a manual landmark. These actions stay in memory.
2. Under Food, add an item, review its price, place a pickup order and select a simulated payment. Check payment status. Until the outlet responds, a second payment is unavailable.
3. Under Parking, start a sample payment. Vehicle release and payment confirmation are separate.
4. Simulate reception checkout. The prior visit, pass and basket disappear. Open the remaining pickup and parking links separately. Check the outlet, refresh pickup and simulate the outlet recording collection. Check parking payment. Each closed service disappears independently. End the preview to clear the example.

The sample models visible responses only. No QR, location prompt, real contact, session credential, payment, POS request or SOS dispatch is generated. A sample service link illustrates the screen after reauthorisation.

## Headrun evaluation

The [pilot adapter](../../../tools/headrun/portals/visitor.tsx) uses the signed-in tester’s assigned guest at `headrun` / `headrun-pilot`. All transactions and incidents use test data. The pilot has no external invitation delivery, personal privacy account, payment provider, physical gate or emergency dispatch.

1. Before arrival, open **Campus pass** and show the rotating QR to the authorised pilot reception reader. The guest cannot check themselves in. An authorised check-in changes the visit to **Checked in**. The default policy requires reception. A designated gate can confirm arrival if the campus enables direct entry. Use **Refresh visit** if a different device performed the scan.
2. Use **Directions** to choose a public starting point and a destination from the approved tower map. The guest needs no location permission. **Help** supports a fictional report or matched claim.
3. Browse **Food** before arrival. After check-in, review current prices, place a pickup order and choose a test card or UPI payment. The server verifies the original obligation. A pending payment never authorises a second attempt. When the order is ready, use **Show pickup code** in the original browser session. The pilot sends no SMS or WhatsApp message.
4. Ask the parking attendant to open a linked visitor ticket. **Refresh parking** obtains its current rights. Request a valet return if applicable. The requesting browser can display the PIN once the attendant marks the vehicle ready. Only the ticket’s own payment grant can pay a visitor balance.
5. Reception checks out the visitor. The writer immediately withdraws entry and issuance. A same-browser hint locks the active view and requests fresh access. The portal also rechecks the itinerary, session and privileges on resume. A missing or denied grant cannot open an old visit. When authorised services remain, open one at a time. The browser rechecks that service on selection and closes its client when returning to the list.

The guest owner supplies the assigned order and claim references. A URL parameter cannot select a different visitor, order, claim or ticket. Pickup codes and valet PINs bypass the query cache. Navigation, lock, dismissal, issuer expiry or 30 seconds clears their display. After checkout, an ORDER grant permits tracking only. A RETURN grant can reveal a ready handback PIN only under the original requesting session.

## Connected boundary

The default route has no deployment adapter and shows a neutral invitation. The client-only integration points in [connected.tsx](src/connected.tsx) require the browser session owner to do the following.

- Supply a request-local bootstrap query session and one-use proof reader to `VisitorClient` via `exchange`. The reader must remove any transient link material before telemetry. The guest action uses `useVerifySignIn`. On verification the owner must resolve fresh server authority, a secure host-only cookie and CSRF binding before entering the visit. Keep secrets, credentials and query caches out of server component props.
- Create a separate shared SDK client for each server-issued grant. Call `bindVisitor(api, authority, assignment, checkout?, journal?)` in the browser with a verified assignment for exactly one active visit or remaining service. A failed binding returns `undefined`. Never construct permissions or resource assignments from URL parameters, form data or previous visits.
- Use the current S01 record for `kind`, `version`, `invitationId`, `visitId`, `memberId`, `entitlementId`, `towerId`, `grantActive`, `sessionActive`, `grantStartsAtMs`, `grantEndsAtMs` and `sessionExpiresAtMs`. Map the same visit and member IDs into `visit` or `remaining`. An active itinerary can advance past the original S05 revision at check-in. The browser checks grant and SDK agreement. The service writer makes the access decision on each request.
- For an active visit, bind the VISIT grant to the member. Provide verified campus and destination labels and a staffed contact. Optional adapters include a credential presenter and one-time browser transfer. The presenter renders the supplied credential only while the pass is open. It must discard material on unmount. At expiry the view removes the pass and checks the itinerary before asking for fresh material for the same entitlement. An uncertain issuance stops rotation. Keep transfer proof out of URLs, logs and storage.
- For directions and item support, provide `assignment.workplace` from a VISIT_TOWER grant with its own API client and journal. Its parent grant, invitation, visit, member, entitlement, original tower, principal, session, tenant and campus must agree with the primary grant. The report form offers approved locations for that tower. Supply `visit.match` only for an item matched by reception, optionally with an approved evidence reference. S10 checks the match, custody and ownership. Supply `visit.claimId` to open an existing claim. The guest cannot search found items or mark a return.
- Privacy actions use S01 consent, access and erasure operations. Erasure requires a second confirmation. To restore an existing request, supply its verified ID in `visit.privacyRequests.ACCESS` or `visit.privacyRequests.ERASURE`. The view checks request status without disclosing private result references. Result delivery needs the secure privacy process.
- Close `binding.session` and the host-owned journals on replacement or unmount. The primary session also closes the tower and parking payer sessions. Hidden tabs, disconnects, expiry and revocation hints close local access. Broadcast a hint without personal data on `rmz-visitor-access` when the visit ends or the grant is revoked. Reconnection needs fresh authority. The server must deny checkout, expiry and revocation immediately, including during polling.

## Active food and parking

Copy the primary VISIT grant’s `services`, `eligibilityVersion`, `eligibilityExpiresAtMs` and approved `outletIds` from the current Identity writer. Each service also requires its own operation permissions. The view disables expired service access independently of the campus pass.

- Food uses the member grant with FOOD and FOOD_PAYMENT. Supply a server-verified `visit.outletId` on the approved list. The guest can order pickup only. The menu, order, payment intent and payment status must match the original purchase. A public outlet code cannot establish authority.
- Parking uses PARKING on that member grant to read the linked `visit.parkingId`, request valet retrieval and check a lost reply by operation ID. S04 must confirm the visit and ticket owner.
- To pay during the visit, supply `assignment.parkingPayer` from S01’s VISIT_PARKING_PAYMENT child. Use a separate SDK client and journal. The parent relation, identity, eligibility, visit, tower, ticket ID, parking version, obligation ID and four payment permissions must match. Use the private Identity parking grant refresh when a fee becomes due after sign-in. Close the previous binding and supply fresh verified records and clients. Never derive this grant from the ticket ID or reuse member-level food payment permissions.
- Parking uses the existing obligation. The client reads the ticket again before charging. Payment is limited to the recorded visitor payer and a requested or unpaid cash balance. The service must offer a supported card or UPI flow. Pending attempts remain blocked. A changed or settled ticket cannot authorize another charge.

## Interrupted submissions

Supply a separate `BrowserJournalPort` from [the browser journal](../../../packages/api-clients/src/browser-journal.ts) for each grant that can submit eligible commands. The host supplies a device key, a stable installation identifier, a current grant check and authoritative status lookup. No journal means no consent changes, privacy submissions, lost-item reports, claims, valet requests, food orders or payment attempts. SOS, credential issuance and one-time proofs use their dedicated paths and never enter this journal.

The client reserves an opaque operation ID before sending a command. Unknown outcomes retain that reference. The client can check the original operation, read its result under the active grant and ask the journal to review a pending entry. Removal needs a confirmed matching status or audited case transfer. Expired entries require staff assistance. The host must route unresolved work to that process. The journal never receives form bodies, contact details, credentials, payment handles or proof. A browser payment return triggers a fresh read and cannot confirm payment.

## After checkout

Retire the active visit before exchanging a new one-time proof for an outstanding service. S01 issues a fresh restricted primary grant for each verified service. Set `remaining.kind` and `remaining.resourceId` from the trusted record. The browser checks the service, resource and exact proof revision with `getOutstandingVisitService`. A changed proof requires fresh authorization. No entry, identity, directions, reports, carts or new claims are available.

| S01 grant | Required binding and permitted action |
| --- | --- |
| ORDER | Use the exact order ID as `resourceId`. Show the funded pickup while the original order is pending with the outlet, accepted, preparing or ready. There is no payment or collection command. |
| PARKING_PAYMENT | Use the parking ticket ID as `resourceId`. Recheck the original ticket and existing obligation before payment. Pending or escalated charges permit status only. |
| RETURN | Use the parking ticket ID as `resourceId`. Show an already requested valet handback while the vehicle is parked. Payment and new return requests stay unavailable. |
| CLAIM | Use `claimId` for the primary grant and the same claim as `remaining.resourceId`. Only its CLAIM_TOWER child may call `getItemClaim` at the original tower. Refresh rechecks S05 before reading the claim. |

Only CLAIM takes a child grant after checkout. ORDER, PARKING_PAYMENT and RETURN each use their own primary client. A validated deployment adapter must obtain these grants and supply an approved checkout adapter for payments.

Deployment still needs the invitation issuer, secure transfer and presenter, redacted link handling, origin and cookie policy, cross-tab revocation, current grant and journal adapters, staffed support and verified campus, map and partner data. The neutral landing page deliberately supplies none of these.

## Checks

Run from the repository root.

```sh
node_modules/.bin/tsc -p apps/web/visitor --noEmit --incremental false
node_modules/.bin/eslint apps/web/visitor/{app,src,tests} --max-warnings=0
node_modules/.bin/vitest run --config vitest.pilot.config.mts tools/headrun/portals/visitor --maxWorkers=1
node_modules/.bin/vitest run apps/web/visitor --maxWorkers=1 --coverage \
  --coverage.include='apps/web/visitor/{app,src}/**/*.{ts,tsx}' \
  --coverage.reporter=text --coverage.reportsDirectory=apps/web/visitor/tests/coverage
```

The tests use server rendering, jsdom, synthetic SDK responses and a test journal port. They cover mismatched grants, expiry and late renewal, keyboard focus, accessible labels, privacy status, location selection, restricted claims, service eligibility, ticket and payment isolation, post-checkout links and interrupted submissions. They do not establish encrypted browser persistence or deployed service integration. Built-server and live browser journeys, real devices, screen readers, partner acceptance, independent review, RMZ approvals and release gates remain separate.
