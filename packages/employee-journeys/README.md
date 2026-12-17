# Employee journey controllers

ACT-01 · M1–M4 · [Employee screen map](../../specs/ui/employee/README.md) · [Acceptance tests](../../specs/ui/employee/TESTS.md)

This package provides headless employee actions for E01–E30, including the employee side of W-01 through W-05. It uses the shared contract types, SDK and query sessions. The existing Employee preview and Design branches remain untouched. Fixtures live in `tests/`.

## Bind at Design handoff

1. From trusted site configuration create a bootstrap SDK client with `createApiClient({ bootstrap: { tenant, campus }, transport })`. Bind `employeeSignIn(api, tenant, campus)`. Request an OTP for an invitation, work domain or returning account as needed. Call `verify(proof)` once, including code-only or administrator verification when Identity requires it. Clear the proof immediately. Show the case on `REVIEW`. An interrupted verification needs fresh verification and reconciliation of the earlier session. Never replay the proof.
2. On `SIGNED_IN`, have the authenticated device session adapter supply a fresh `Binding` for each verified resource. A binding holds a server-issued `Authority` and a matching `createApiClient({ authority, transport })`. Use the SDK's `createFetchTransport` with a secure session-bound credential reader. The verification receipt alone cannot supply a bearer token, permissions or grants. Never manufacture a binding from a route, an ID, a test fixture or a role selector.
3. Call `openEmployee` once per employment, tenant, campus and session generation. Pass the receipt as `signIn` for the initial login. Omit it only when restoring a separately authenticated session. The controller pages through `getIdentitySession`, checks the employee grants and expires at the earliest session or grant deadline. The server must still reauthorise every operation.
4. Supply an abort signal for session loss, scope changes, backgrounding or loss of trusted connectivity. Synchronously hide protected surfaces in `onLock`, then clear navigation, local stores, credentials, previews, drafts and notifications. Await `employee.close()` and the wipe before opening another scope. Stay locked on a cleanup error. An explicit `employee.signOut()` also requests remote revocation. Provide the revocation client a scoped cleanup path, since normal session credentials are retired locally. Track unresolved server and push unbinding separately. A 401 retires all bound clients. Remove denied details on a 403.
5. Use `employee.guard(callback)` on the final UI write after asynchronous work. Honour `employee.signal` in native adapters and listeners. Rebind with fresh clients and read current state on resume, restart and reconnect. Never persist the controller, React callbacks, responses, proof inputs or checkout handles.

### Resource grants

The trusted session adapter receives Identity's [employee resource grants](../../services/identity-and-tenancy/src/resources.ts) at sign-in or through the server's `resourceGrants(primary.authority, signal)`. Send only the authenticated binding material needed by the app. For each selected `ResourceBinding`, preserve the issued `authority`, `parentGrantId` and `employmentId` and supply its matching SDK client. The controller compares the parent grant and employment to the primary binding and checks principal, tenant, campus, employee role, session, grant version and resource against the active session. The device never generates secondary grants or merges permissions.

Use `domains` for the current assignment and `actions` when an operation belongs to another grant, such as a campus timetable, gate permit or desk parcel. The payer map selects the authorised resource for each source. A supplied map fails closed if a source has no entry. Pass the payer type when reading scoped payment history or a refund. Reuse one binding for actions on the same grant. Each SDK instance belongs exclusively to its current generation.

```ts
const employee = await openEmployee({
  identity, signIn, staffedHelp, onLock, signal, journal, pass, checkout, newId,
  domains: {
    'food-ordering': outlet,
    'visitors-and-parcels': tower,
    'workplace-services': tower,
    bookings: tower,
    notifications: tower,
    mobility: facility,
    events: employment,
    'content-and-community': employment,
  },
  actions: {
    listShuttleTimetables: campusTimetable,
    preapproveVehicleVisit: gate, listVehiclePreapprovals: gate, revokeVehiclePreapproval: gate,
    listParcels: desk, decideParcelRelease: desk, requestParcelPickupCode: desk, getParcelPickupCode: desk,
  },
  foundDesk: desk,
  payers: { FOOD: outletPayer, BOOKING: amenityPayer, EVENT: eventPayer, PARKING: facility, EV: facility },
})

const onPassPress = () => employee.access.showPass()
const onSosPress = () => employee.access.sos()
```

For W-04 the host grant covers the tower assigned to the meeting place. Only Identity resolves contacts. For W-05 the inventory grant covers the tower and the payment grant can cover a narrower resource, such as the court. An `ORDER` grant for the caller's exact order can supply the `domains['runner-delivery']` binding. The Headrun pilot instead supports an explicit `actions.getDeliveryProgress` binding to the same verified outlet client as `getFoodOrder`. That route requires the server to check the caller's ownership of the exact desk order. A general outlet domain grant alone cannot enable delivery tracking.

After the server verifies ownership, refresh the selected grants through the trusted adapter. Call `await employee.rebind(nextOptions)` with fresh SDK clients and a fresh lifecycle signal. Use the returned controller. The previous generation is retired before revalidation. A change of employment or session requires a separate sign-in. Missing grants keep the affected action unavailable. Call `access.membership()` to recheck all selected grants before showing the primary employment. Failed revalidation closes the controller.

The optional `foundDesk` binding serves only the matched catalogue and desk claims. Leave personal reports and their details on the employee's own workplace grant. Keep temporary credentials in the visible surface only. The shared session bypasses the query cache on each reveal. Hide all codes on dismissal, expiry, loss of focus or connectivity, scope loss and any failed refresh.

## Screen actions

| Screens | App binding and expected result |
| --- | --- |
| E01–03 | Show `verificationLevel`, `privacy.choices()` and versioned notices. Leave unanswered choices unselected. Use `choose`, `request` and `status` for receipts, acknowledgements and restrictions. Read the current employee's `access.reviewStatus()` before offering `access.requestReview()`. A review decision cannot change the active grant. Use a fresh authenticated session for a change of scope. |
| E04 | Check `notifications.preferences`, send unlocked changes with `update`, and refresh `activity` after `markRead`. Register an attested installation with `notifications.bind`, check `status` and use `revoke` for explicit unbinding. `notifications.open` resolves an opaque hint, re-reads the destination and checks the binding again. Supply the current roster window for a visit. Sign-out cleanup remains a server responsibility. |
| E05 | Keep both shortcuts available during loading or failure of `home()`. Connect the pass presenter to an approved QR, NFC or Wallet adapter. Clear on abort, expiry, dismissal or background. Request fresh material with `showPass` while visible. The controller never generates a code. Only `entries()` proves passage. |
| E06–07 | Send SOS immediately without a confirmation or permission prompt. Only pass location if already permitted and reliable. Show the verified site contact and independent emergency instructions even when no session is available. Use `landmark` for later manual updates, `openIncidents` on resume, `incident` for progress and `alerts` for active broadcasts. An explicit `acknowledge` applies to the reviewed active drill only. It cannot close an incident. |
| E08–09 | Read `mobility.availability`, `sessions` and `parking`. Request `dropoff` after terms acceptance and refresh `dropoffs` for staffed acceptance. Request return via `valet`, then reveal the expiring `pin` only when staff confirm readiness. A staff release and a paid receipt are distinct. Use the original employee obligation only after confirmed nonpayment. |
| E10 | In `mobility.ev`, choose an eligible vehicle, slot and billing mode, then `reserve`. Re-read `reservation` for the original obligation, meter and provider state. Confirm a live prepaid hold after settlement or a live metered hold at the quoted per-kWh rate. Use `advance` for an explicit, versioned simulator action. Metered payment opens only after a final reading and matching server invoice. Use `canConfirmEv`, `canControlEv` and `canFundEv` to display these choices. Follow cancellation and reversal separately. |
| E11–12 | Send contact rows only to `visitors.resolve`. Use masked `recent` results, eligible `locations` and opaque guest IDs in `review`. Correct row issues. Call the reviewed roster's single-use `send` only after confirmation. Read `list` for approval, delivery and arrival. Use the latest member version for `revoke` or an eligible `reissue` with the selected channel. |
| E13–14 | `visitors.vehicles` lists, preapproves and revokes cab or courier permits. Only the server can verify the carrier booking. Use `parcels.detail`, `decide` and `requestCode` for recipient actions. An intent receipt proves neither code delivery nor collection. Reveal `pickupCode` only for an approved parcel still held at the desk. |
| E15–19 | Read outlets, menu and destination, then `quote` and `place` one mode. Re-read `order` for POS readiness. Display the expiring `pickupCode` only for ready pickup. Clear on expiry or scope loss. Desk orders use `delivery` without a customer completion action. |
| E17, E19 | Pass `SELECT_METHOD` as the third argument of `cafeteria.place` or `bookings.hold` for interactive checkout. Look up the source with `checkout.find`. For food or a live booking hold use `benefits` and `open`. EV checkout must preserve the original charging obligation. Display the server's paise amounts and `review` methods. Call `pay` with the reviewed version. The device checkout callback triggers server verification. Read `payment`, `status`, `history` and `refund` for authoritative outcomes. Never create another attempt on a pending, unknown or zero balance. |
| E20–21 | `community.retail` serves current listings and offers. `home()` returns live items and labels paid placements. Use `activity(orderId, bookingId)` for independent meal and reservation results. One unavailable service need not obscure the other. |
| E22–23 | Select a known landmark with `workplace.locations` and request an approved `route`. Read `bookings.slots` and `hold`. Confirm only the same live, funded platform hold. Keep legacy entries read-only. |
| E24–27 | In `workplace`, raise and track repairs, report and claim items, open a help case, read ordered `history` and `reply`. Pass only approved `photoRef` references. Read a personal `item` on the original grant. Check `found.items` and `found.claimFor` before `found.claim` at the desk. Read `shuttles` with the campus grant. |
| E28–30 | Use `community.events` for registrations. Pass the held registration ID to `checkout.open` with source `EVENT` even when the balance is zero. Refresh the registration before showing entitlement. Use the campus pass for admission. `community.feedback.submit` checks qualifying evidence and `community.publications` refreshes targeted content before responses. |

Bind foreground refresh and push hints through the shared query hooks at handoff, including 2-second active SOS checks and 5-second order, delivery and arrival checks with backoff. Stop at terminal state and on background or scope loss. The controllers expose explicit reads and do not start background polling.

## Recovery and verification

Use a cryptographically strong UUID generator for `newId` on devices without `crypto.randomUUID`. Supply a separately encrypted journal with an approved positive `ttlMs` for sensitive effects. Atomically `reserve` only the opaque `Pending` reference, refuse a duplicate outstanding action for the same scope and business record (including the same slot on a new hold), and `settle` by exact reference. Never store contact rows, credentials, location, forms, pass data, payment handles or a request body. Keep unresolved work across restart under [the recovery rules](../../docs/MASTER_PLAN.md#74-shift-handover). Route storage failures and expired references to staffed review.

On `PendingAction`, call `employee.recover(error.reference)` under fresh matching authority. Recovery performs status reads only. Keep missing, pending and ambiguous results visibly unresolved. Re-read current state before any new decision. SOS skips storage so a device failure cannot delay dispatch. Its unresolved reference is in memory. Reconcile caller incidents after restart and keep staffed help visible. Surface safe SDK error codes and correlation IDs. Refresh on version conflict and honour retry guidance.

```sh
node_modules/.bin/tsc -p packages/employee-journeys --noEmit
node_modules/.bin/eslint packages/employee-journeys/src packages/employee-journeys/tests --max-warnings=0
node_modules/.bin/vitest run packages/employee-journeys --maxWorkers=1
```

Package tests exercise shared SDK and query behaviour against synthetic service responses. The separate [booking integration](../../tests/integration/employee-booking.integration.ts) exercises Identity-issued tower grants through the gateway. Live sign-in, the entitlement feed, device credentials, secure storage, pass presentation, checkout, push, automatic refresh and cleanup still need integration in the approved app. Installed iOS and Android checks, device accessibility, reader and provider trials, staffed response, independent review and RMZ acceptance remain open.
