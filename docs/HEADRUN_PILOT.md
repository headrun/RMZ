# Headrun browser evaluation

[Start at Customer](https://rmz.headrun.ai/customer) · [All portals after login](https://rmz.headrun.ai/) · [81 reference screens](assurance/EMPLOYEE_DESIGN.md) · [RMZ acceptance](assurance/README.md)

## Register once

1. On **Customer**, choose **Register**, enter your approved work email and select **Send registration code**.
2. Keep that tab open. Enter the six-digit code from the message sent by `login@rmz-mail.headrun.ai` in the same browser. It expires in five minutes. Wait at least one minute before requesting a replacement. The newest request replaces the previous challenge for this portal.
3. Once registered, choose **Sign in** for future access. The portal directory is at the root of the site. Switching portals requires that portal’s own session. Each duty app also asks you to start or verify a shift.
4. **Admin** and **Tenant** also require a password and an eight-digit authenticator code. The owner has a separate local setup file. A code is valid for one use. Wait for the next 30-second interval before entering the other privileged portal.

## Independent accounts and the evaluation workspace

Use the [portal directory](https://rmz.headrun.ai/) after login. Only the original evaluator sees the full practice workspace. For independent tests, use a separate browser profile per person. A new tab shares cookies. The hosted scope is tenant `headrun` at campus `headrun-pilot`. Use fictional vehicle, guest and service data and only synthetic photos. Keep identity, medical and financial records out of the evaluation.

**Employee registration.** Select Register in [Customer](https://rmz.headrun.ai/customer). A listed employee with an active record can register using their verified work address. An unlisted person with an eligible `@headrun.com` address first proves mailbox access. Keep the resulting review reference. The site administrator checks the reference in [Admin](https://rmz.headrun.ai/admin) and approves or rejects it. Approval creates basic employee access. Return to Customer and request a fresh code. The earlier code cannot open the account. A generic response to a code request does not establish delivery or eligibility.

**Employer-issued code.** In [Tenant](https://rmz.headrun.ai/tenant), choose the intended employee in Onboarding, issue a one-use code and verify the fresh authenticator challenge. Hand it to the intended person privately. They choose **Use an employer code** in Customer. No contact information is needed for this method. A code expires after ten minutes and replacement invalidates the old code. A company ID alone cannot authenticate an employee.

**Administrators.** The evaluator retains the existing private setup. A separate first Tenant administrator requires a distinct pre-provisioned nominee on the server and email relay. The site administrator confirms the appointment in Admin. The nominee then signs in through Tenant with their own email code, password and authenticator. The deployment leaves the nominee unset until an actual administrator is designated. A colleague signing up at the company domain receives no administrator rights. Local tests use a separate synthetic nominee.

**Staff shifts.** Register the employee in Customer first. From Admin, open the duty roster, select the matching employee reference, duty and time window, and confirm with a fresh authenticator code. The pilot has 12 slots. A duty lasts at most 12 hours and may start up to seven days ahead. The assigned employee signs in separately on the indicated portal and starts the matching duty. Revocation must stop that duty without disabling an otherwise active Customer account. Departure in Tenant ends the employee’s authority. Only the original evaluator can switch between practice personas.

**Access reviews.** The existing **Me → Access review** journey on an active account remains distinct from a first registration. The site administrator can record the decision without removing the evaluator’s existing grant.

## Try these journeys

| Portal | Suggested test | Boundary |
|---|---|---|
| [Customer](https://rmz.headrun.ai/customer) | Review privacy choices, open the pass and try directions, food, group visits, space bookings, charging, workshop tickets, repairs and claims. Review receipts, refunds and rewards under Me. | Use the pilot vehicles, contacts and images. Test SOS cannot dispatch help. Wallet, NFC and payment results are simulations. |
| [Security](https://rmz.headrun.ai/security) | Start a shift, scan a current employee QR image and record a simulated crossing. Check employee access history and the patrol list. | A scan by itself does not record a crossing. No real gate opens. |
| [Parking and valet](https://rmz.headrun.ai/parking-valet) | Select Parking for occupancy, exit and charger updates. Select Valet to accept a drop-off, retrieve a vehicle, mark it ready and verify the owner’s PIN. | Operator B can accept a pending transfer after a fresh sign-in. All observations, fees and settlement are test records. |
| [Delivery runner](https://rmz.headrun.ai/delivery-runner) | Take a route, check the destination and offer an unfinished delivery to the second runner. Sign in as Runner B to accept. | Transfer requires explicit acceptance. No courier is dispatched. |
| [Facilities](https://rmz.headrun.ai/facilities) | Update a repair assigned by the lobby manager. Add a private test photo or sample evidence and check the employee’s status and rating. | Use fictional images only. The installed app uses sample evidence. |
| [Front office](https://rmz.headrun.ai/front-office) | Check in the visitor at reception. Log a parcel and verify the employee pass, current pickup code and approval. Inspect matched claims and record handover. | Choose Reception or Reception B before starting duty. A separate lobby manager can assign Tower A repairs. |
| [Admin](https://rmz.headrun.ai/admin) | Review verification cases, visitor and parcel histories, documented financial exceptions and report exports. | MFA is required. Setup exercises cannot issue real roles or alter physical access. Finance actions require matching evidence. |
| [Tenant](https://rmz.headrun.ai/tenant) | Review a fictional employee batch, an exit, parking allocations, benefits, service requests, offers and CSV reports. | MFA is required. Use authorised test mailboxes. Check the import preview and confirm the intended roster. Sign-in requires a separate proof. |
| [Partner](https://rmz.headrun.ai/partner) | Select the outlet for order progress and pickup proof. Select the organiser for ticket capacity, admission, ratings and payout history. | No POS integration or money transfer. Present the current matching QR for admission. |
| [Visitor](https://rmz.headrun.ai/visitor) | Open the assigned visit and scan its pass at reception. Order after arrival. Test parking payment, claims and limited access after checkout. | Active grants rotate at reception. Checkout disables entry immediately. Only eligible unfinished services survive. |

### Cross-portal exercises

- **Counter pickup.** Open Courtyard Café in Customer. This pilot outlet stays open around the clock. Preview benefits and try a declining meal card followed by a test payment. In Partner, select the outlet, open Orders and match the order reference. Use the current pickup proof once. Check that both views show Collected and that Customer has removed the code. For a refund exercise, use a cancellable funded booking and check its reversal under Me.
- **Delivery.** Choose desk delivery and match the order reference in Partner and Delivery runner. Claim the delivery to see the destination. Confirm pickup, choose **Report a problem → Recipient unavailable** and offer a transfer to `shift-runner-b`. Hand over the shift and sign in as Runner B. Check that the desk stays hidden until Runner B accepts custody. Complete delivery and check the result in Customer and Partner.
- **Test SOS.** Start duty in Security, then use the test SOS in Customer. Without a location, the guard should see a request for a landmark or floor. Select **Accept SOS** in Security and check for **Acknowledged** on the same incident in Customer. No emergency service receives these alerts.
- **Repair.** Open a request for Meeting room A in Customer using a fictional description and a sample photo. Start Front office duty as the lobby manager and assign the request. In Facilities, save a progress note, attach repair proof and close the request. In Customer, review the resolution and rate the work. In Facilities, select **Refresh feedback**.
- **Guest invitation.** In Customer, create a visit for an available test contact and share the one-use link manually. Open it in a separate browser profile. Confirm arrival by scanning the current pass in Front Office. Replacing the invitation retires the earlier session and its pass. Checkout removes entry. If an open service remains after sign-out, the host can issue a fresh link limited to eligible work.
- **Guest parking.** Use the visitor’s parking reference on the staff screen. Plate entry tests ordinary payment. Simulated FASTag entry tests a delayed provider response. Authorised parking staff can release a pending vehicle and request payment. The visitor can settle that documented request after checkout.
- **Shift change.** Use one duty assignment per sign-in. Transfer submitted work or an explicitly saved draft. Lock the outgoing session, sign in again and choose the second assignment to accept. Unsaved form data and old credentials must disappear.
- **Charging.** Compare a prepaid time slot with a metered slot. In metered mode, check the per-kWh rate before reserving. Start the session and try interruption and resumption. Pay only after the simulated charger confirms its final reading. Review the energy delivered, amount due and receipt.
- **Parking and valet.** Request a drop-off in Customer and accept the matching vehicle in Valet. Request retrieval in Customer. Mark the vehicle ready in Valet to reveal the expiring PIN to its owner. A wrong PIN keeps custody open. A successful return should remove the PIN and clear that vehicle from the desk while retaining the return receipt. An authorised parking operator can release a pending payment and leave an obligation for later reconciliation.
- **Lost property.** In Customer, open Campus → Help & support → Lost & found. Submit a lost report with fictional identifying details. In Admin, choose Reception and open Lost property. When logging the recovered item, select the corresponding lost report. Take custody. The reporting employee can now submit a claim from Found items. In Reception, check the ownership evidence, verify the claim and record a signed return receipt. A second employee should never see that match.
- **Legacy reservations.** The Magnolia example is imported on a separate, unavailable slot. Its previous-system view is a read-only snapshot. The pilot cannot modify or cancel the original reservation.

The six Expo browser entries and four Next.js exports share the design tokens, campus photography and controls from the Employee redesign. The [screen checklist](assurance/EMPLOYEE_DESIGN.md) distinguishes functioning steps from limited and missing ones. The installed Employee entry uses the same account. The standalone web preview uses fictional data. Browser checks do not certify hardware, wallet, NFC, camera, haptics or physical handover.

## Identity and data

The [edge](../tools/headrun/edge/worker.ts) authenticates the upstream call. The [host](../tools/headrun/server/host.ts) checks the edge, origin and portal session, checks CSRF on protected commands and serves only verified assets. The signed, single-use relay distinguishes the invited evaluator, eligible employees, assigned staff and an optional pre-provisioned tenant nominee. The [auth store](../tools/headrun/auth/store.ts) makes verification possible after provider acknowledgement. The email verification code is never included in an HTTP response. Admin and Tenant use the identity service for all factors. After this upgrade, return to Sign in for a fresh code if an older customer, reception, runner or parking session is rejected.

The evaluator retains practice duties and dedicated sample inventory. Named assignments and invitations persist. Finance, security, tenant and partner reports use scoped records. Content engagement metrics are unavailable without an approved reporting audience. Command state and authentication persist in PostgreSQL. The [client](../tools/headrun/client) protects pending references separately and checks outcomes under renewed authority. Never automatically replay an uncertain command. Sign out of all portals from the directory before handing a browser to another person.

## Private evidence and installed apps

For a test repair, choose a synthetic PNG or JPEG in the browser. The picker accepts up to 8 MiB and normalises the image to a PNG with a maximum edge of 1,024 pixels. The server checks the raster, strips metadata and limits the stored file to 2 MiB. The requester and assigned technician can read a photo under current authority. Stored photos are encrypted in the isolated authentication database and expire after 24 hours. Cleanup runs at startup and periodically while the service is running. No public file URL is required. The installed Facilities pilot retains sample evidence.

Installed Employee uses the authenticated pilot entry. The five operational Expo apps use the pilot entry in custom development builds with `EXPO_PUBLIC_RMZ_PILOT=1`. Unprovisioned operational devices stay locked. Use a fresh build for the updated secure-storage dependencies. Browser checks and simulated phone tests cannot approve on-device scanning, cookie storage, camera capture, push delivery, handover or performance.

## Deployed footprint

| Component | Evaluation configuration |
|---|---|
| Public edge | `rmz.headrun.ai` on the `rmz-headrun` Worker. Sending subdomain `rmz-mail.headrun.ai`. Existing corporate website and mail routing stay separate. |
| Google Cloud | Dedicated billed project `rmz-headrun-pilot`, Mumbai `asia-south1`. Cloud Run service `rmz-pilot` runs one bundled process, 1 CPU, 1 GiB, zero to one instance. Keep the maximum at one for the current in-process coordination. |
| Database | Cloud SQL `rmz-eval-pg`, PostgreSQL 16, zonal `db-g1-small`, 10 GB SSD. Mandatory connector, no authorized client networks. Thirteen private service databases and `pilot_auth`, separate restricted logins. Daily regional backup configured, seven retained backups and seven-day point-in-time recovery. Verify actual backups and restoration before relying on recovery. |
| Build and secrets | Regional Cloud Build, Artifact Registry and Secret Manager. Service credentials and the installer secret are separate. The runtime can access all pilot database credentials. Private setup files are excluded from source and builds. |

Cloud SQL remains billable while running even if Cloud Run scales to zero. Storage, builds, requests and network usage may also incur charges. Review project billing and disk capacity before extending the trial. This evaluation does not implement the [production infrastructure and cost model](MASTER_PLAN.md#17-google-cloud-resources-sizing-and-traffic). The public edge and email service also require a data-processing review before any real tenant use. No Mumbai HA, Delhi failover, production SLA or operational acceptance is asserted for this project.

See the [recorded checks and revision](architecture/HEADRUN-CHECKS.json). They identify the hosted sign-in tests, mail-server delivery, local signed-in journeys, image digest and remaining release gates.

**Employee import recovery.** Tenant can check the original result and request support when it remains unconfirmed. In Admin → Site administration → Review import cases, match the full case identifier before accepting a handover. Acceptance transfers responsibility for review. Keep the original on hold. In Tenant, choose **Check original status** again. For an existing preview use **Find a batch** with its full reference.

## Build, verify and recover

Follow the [evaluation checks](CI.md#headrun-browser-evaluation). Keep the empty-database [installer](../tools/headrun/database/README.md) separate from ordinary deployments. Never rerun it over an existing instance. Use reviewed migrations for schema changes. Refresh the process for dated fixtures and before the signing window expires. Verify the rotating visitor invitation after an India-local date change.

Package the server with `node tools/headrun/server/pack.mjs server` after all ten exports and checks. Review the resulting isolated directory and digest. Build only that directory, deploy the immutable digest to the existing service with the same secret references, then confirm every login page, a denied unauthenticated context and a denied direct origin request. Keep the previous revision. Update the Worker separately only for edge changes. Verify the exact hostname and retain the prior Worker version.

**Rollback after an import handover.** The previous revision cannot enforce the block on late execution of an import under review. Keep that writer out of traffic. Preserve the case, audit record, browser journal and original outcome. Use a reviewed build that honors existing handovers and verify recovery compatibility before reopening writes.

For rollback, suspend new sign-ins, drain the active revision and invalidate incompatible customer and duty sessions and challenges before reopening a compatible version. Keep the expanded account schema. The [migration guide](../tools/headrun/database/README.md) explains which older readers can access the original account and how to preserve new memberships. Check the stored state against the previous reader first. Never split traffic across incompatible session formats. Revert the Worker only if its contract changed. Check access and stored receipts before reopening. Preserve databases and pending outcomes. To retire the trial, disable the evaluation hostname and access, review data retention, then retire only resources in the dedicated project and the isolated sending subdomain under approved change control.

The [first RMZ production cohort](MASTER_PLAN.md#11-legacy-migration-and-production-rollout) still requires site sign-off, real providers, scoped operational users, recovery evidence and physical tests. This evaluation starts neither that launch nor the five-day expansion clock.
