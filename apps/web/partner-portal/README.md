# Partner Portal · A09

The [partner journeys](../../../specs/ui/web/journeys.md#a09--partner-portal) cover W-23 for outlets and W-24 for organisers. The default Next.js entry requires a verified session. Only the explicit development route `/preview` imports fixtures. It returns 404 outside development.

From the workspace root, run `node tools/ci/web.mjs --preview partner-portal` and open the printed loopback URL. Choose a sample assignment and reload to reset its invented data. The preview exercises the owner, counter staff, event organiser and door views. The authenticated service flows below have separate synthetic transport tests.

In the Headrun pilot, an approved employee signs in separately to Partner after the site administrator assigns an outlet or organiser duty. The portal rechecks that single assignment before opening its workspace. Only the invited tester can switch between available practice assignments. Changing assignments clears unsaved forms. Daily pilot reports cover today and the previous 30 days in IST.

## W-23 · Outlet

- An active outlet shift with order access can review its queue, filter each page and inspect permitted delivery status. Production preparation and handover stay in the outlet’s POS. Counter payment is unavailable.
- In the [Headrun evaluation](../../../tools/headrun/portals/partner.tsx), choose **Ready for pickup**, match the order reference to the customer’s screen, then choose **Verify pickup**. Enter the six digits shown by the customer and choose **Confirm pickup**. Keep the order at the counter until the server confirms collection. The form requires the pilot POS, an active shift, an unreviewed ready pickup and separate redemption and status permissions. Desk orders show the server’s runner progress instead.
- Opening hours show only the assigned outlet. The separate `getOutletStock` permission enables paged prices and available stock with the source time and menu revision. Refresh before relying on stock. A stale or unavailable source calls for a POS check. The portal never requests the employee or guest menu.
- A permitted owner can preview, schedule and withdraw a timed offer. If the preview read fails after the server saves a draft, retrying in the same editor rechecks that draft. Sales, ratings, terms and payouts use their own permissions. Daily pilot sales group accepted orders by the date placed in IST. The separate `getOutletBenefits` read requires a current report and matching outlet, business day, version and timestamp. It shows discounts, voucher redemptions and redeemed points after reversals, excluding pending and disputed amounts. These are separate from the daily sales CSV.

## W-24 · Organiser

- Select a venue and approved entrances, set sales, admission and event times in IST, and enter a free or paid ticket price. The server checks the proposal and effective terms. Cancellation requires confirmation for the selected event and version.
- Review each event’s booking references and funding, terms at sale, split, refunds and payout timing. The open roster polls the service until cancellation or the end of the event. Event pages, rosters and payouts use independent server cursors. Daily pilot reports group bookings by the date booked in IST and include subsequent admissions and refunds. The roster shows current activity.
- The Headrun organiser can publish a free or ₹150 test-credit event at the Courtyard. To try entry, register for **Open Studio** in Customer and open a current campus pass. Under **Admissions**, select the event at the main entrance and choose **Read campus pass**. Select a single QR image while the pass is valid. The reader decodes it on the device. The server checks the pass, event, door and booking. A duplicate never grants another entry.
- The separate door assignment requires a shift, scanner and status permissions, a trusted reader and a protected journal. An optional accessible reader uses the same event, door, version and validation action. Only the Events service can confirm admission. A delayed or mismatched decision cannot authorise another event.

## Session and recovery

[bindPartner](src/connected.tsx) accepts one verified partner grant, a matching request-local or browser-session SDK, trusted labels, assigned venues and optional scoped reader and journal adapters. Mount the binding in `PartnerPortal` from a trusted session host. Keep credentials and grants out of route props. The host must revoke the server session, close its SDK on sign-out or revocation, signal other tabs on `rmz-partner-lock` and revalidate before issuing another binding. Assignment replacement retires the previous query generation. Unmount, a tab lock, hiding the page, losing connectivity or leaving the page closes the workspace. A fresh grant and client are required to return.

Commands require a protected journal that atomically reserves an opaque operation reference and reloads unresolved work for that assignment. A lost acknowledgement blocks new actions pending original-reference status lookup. A confirmed rejection permits a fresh presentation. An uncertain collection or scan must not be repeated. Unresolved cases require staffed reconciliation. The services enforce tenant, campus, role, duty, resource, timing, admission exclusivity, publication and settlement.

[Daily exports](src/reports.tsx) require a current matching report, all four export permissions and the journal. One opaque export ID covers the request, status checks, one-time claim and download. Check status manually while queued. Claim and download require separate actions. After a lost reply, check the same export. An accessed file cannot be fetched again. Leaving a known export without downloading releases the local reference and lets the server expire the file. The journal never stores CSV bytes, claim tokens or reader presentations. Browser downloads are outside the session cache.

## Checks and remaining evidence

From the workspace root, run the following commands.

```sh
node_modules/.bin/tsc -p apps/web/partner-portal --noEmit --incremental false
node_modules/.bin/eslint apps/web/partner-portal/{app,src,tests} --max-warnings=0
node_modules/.bin/vitest run apps/web/partner-portal --maxWorkers=1
node_modules/.bin/vitest run --config vitest.pilot.config.mts tools/headrun/portals/partner --maxWorkers=1
```

The [synthetic suite](tests/partner.spec.tsx) covers SSR, preview transitions, generated SDK and hooks, separate grants and cursors, wrong snapshots, event creation and cancellation, stale reader and download replies, original-reference recovery and offline lock. With fresh local Admin, Customer and Partner pilot exports, run `NODE_ENV=test node --import tsx --test tools/headrun/server/partner.test.ts` for the [named staff journey](../../../tools/headrun/server/partner.test.ts). It uses isolated Chromium profiles, an in-memory mailbox, simulated payment and a temporary PostgreSQL cluster.

The default route has no live browser identity, CSRF, journal or reader adapter. End-to-end provider, warehouse, export worker, file handling, telemetry, device and accessibility evidence and independent RMZ approval remain open. Follow the [CI and release procedures](../../../docs/CI.md).
