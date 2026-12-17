# Identity and tenancy · synthetic development

Use [createPostgresService](src/index.ts) for durable operations or `createService` for isolated in-memory tests. Both implement [the shared contract](../../packages/contracts/identity-and-tenancy/index.ts). See the [M1 service specification](../../specs/services/identity-and-tenancy/README.md) for policy, recovery and acceptance cases. The migrated prototype and the new service share [one TypeScript authority](src/authority.ts). The original Node fixtures retain their import through `index.mjs`.

From the workspace root on the pinned Node 24 runtime, run the following checks.

```sh
node_modules/.bin/tsc -p services/identity-and-tenancy --noEmit
node_modules/.bin/vitest run services/identity-and-tenancy/tests --maxWorkers=1 --coverage --coverage.include='services/identity-and-tenancy/src/**/*.ts' --coverage.reporter=text
node_modules/.bin/tsx services/identity-and-tenancy/tests/postgres.integration.ts
node_modules/.bin/tsx tests/postgres/run.ts identity-and-tenancy
node --import tsx --test tools/headrun/identity/postgres.test.ts
node --permission --allow-fs-read=. --test --test-isolation=none 'services/**/*.test.mjs' 'tests/*.test.mjs'
```

## Service integration

Use an isolated synthetic environment. Pass trusted accounts, a clock and private OTP delivery via [Options](src/state.ts). The [service tests](tests/identity.spec.ts) show how to supply approved registration references, duties, purpose notices and pre-bound guest invitations. There are no preloaded accounts or external transports.

- Submit validated gateway calls to `dispatch`. The only pre-session operations are `requestOtp` and `verifySignIn`. A successful sign-in exposes metadata to the caller. Use the trusted `onSession(grants, completion)` callback to receive current grant records inside the server. Bind a single attachment to the exact tenant, campus, correlation ID, operation ID and sign-in result in the completion. A UID or session ID alone proves nothing. The gateway signs a short-lived credential separately and rechecks the complete binding through `writer` on every protected operation. Keep both interfaces private.
- Synchronous local adapters may call `lookup(binding)` for a fresh record. Check the operation against that record's current permissions. An invalid binding returns null. A visitor handoff removes the previous browser's session and engine token before issuing the replacement.
- Every seeded grant needs a resource. Administrator resources are tenant IDs, employees use employment IDs and operational roles use the assigned resource and timed shift. Extra non-identity permissions come from trusted provisioning. Imported employees start at level 1 for local tests. Administrators have level 3 with independent MFA. Rules can constrain the permitted identity actions per campus. Configure stronger proof and permissions explicitly before live use.
- To activate a first tenant administrator, attach a [private nominee](src/first-administrator.ts) to the matching registration. Keep the nominee outside the initial account seeds. The site administrator submits only the two approved references. The transaction creates exactly one tenant-admin grant at that site. The nominee then needs a fresh email challenge, their own password and an unused authenticator step. Keep the same approved identity, references and delivery destination across restarts. A changed nomination cannot inherit an earlier approval. Recover the appointment ID through `getIdentityOperation`.
- Supply `employeeGrantPolicy` when provisioning imported or approved employees. Each entry selects one tenant, campus, minimum level and explicit subset of the employee pass, personal entry, SOS, status and alert permissions. No match grants no additional access. Reader, responder and administrator permissions are rejected. A work-address or invitation OTP authenticates only the matching employment. Removing the grant retires queued invitations and their sign-in routes, invalidates pending factors and blocks automatic domain re-enrolment. Independent active duties keep their own sign-in path.
- A private code and a second-browser visitor handoff are single-use secrets in their respective first responses. Replays yield `UNKNOWN_OUTCOME`. Recover status by the original operation reference. A successful status never exposes a previous code. Disable logging and caching of credentials, requests and private responses.
- Read `invitations()`, `outbox()` and `readAudit()` only through trusted server code. They return detached snapshots. Use `acknowledgeDeparture` and `acknowledgePrivacy` only to simulate independently verified downstream receipts. Never expose these functions as client APIs.

### Headrun pilot

The [private adapter](../../tools/headrun/identity/index.ts) binds the one invited tester to a level 2 employee assignment with the resource `employment-headrun`. [Browser authentication](../../tools/headrun/auth/README.md) checks the invitation and the current account revision. S01 verifies a single email challenge for the employee. Admin and Tenant require separate level 3 sessions with all three factors. A new directory receives its configured accounts on first use. For previously initialised directories, [employee provisioning](src/provision-employee.ts) inserts a missing assignment once under the scope lock. It never reinstates an existing employee's access.

The signed-in Tenant administrator can also issue a one-use employer code for the existing pilot employee after a fresh authenticator check. The private issuer checks [the exact employment](src/employer-code.ts) and browser authority. The code carries 256 random bits, expires after ten minutes and replaces any earlier code. Only the first response can contain it. The S01 directory keeps a keyed verifier and the durable receipt records `UNKNOWN_OUTCOME`. If the response is lost, request an explicit replacement. The customer can exchange the code without entering an email address or phone number. A code cannot create an employee or confer administrator privileges.

An authenticated employee can request a separate access review. The site administrator sees one pending `LEVEL` case with an opaque reference to the verified employment. The administrator must supply the current case version and matching evidence reference. The [review handlers](src/enrolment.ts) return the latest decision only to that employee and employment. Both approval and rejection leave current access unchanged. Offboarding removes outstanding cases from the active queue.

The pilot records optional choices for indoor location and personalised offers without enabling tracking or profiling. Keeping an existing choice makes no write. An accepted purpose can be withdrawn, and a withdrawal creates a separate processing request. An access or erasure receipt confirms submission only. After a lost reply, use `getIdentityOperation` with the original operation ID and a fresh binding for the same grant. Read the resulting request through `getIdentityPrivacy`. The pilot has no downstream fulfilment worker.

With company access disabled, the private `administrationExercise` option limits the site administrator to the [named examples](../../tools/headrun/identity/samples.ts). The sample registration, policy and next-day guard shift use separate durable collections. The exercise creates no operator account, authenticating grant, approved domain or effective access rule. Browser inputs cannot select this mode.

With the private `headrun.com` opt-in, the [company directory](src/company-members.ts) checks the trusted deployment registration. Sample exercises are disabled. Without a separately provisioned nominee, the site cannot appoint an administrator through this path.

- A confirmed employee import allows a fresh work-email OTP. An unlisted address must first verify its mailbox to create a `DOMAIN` case. The applicant and reviewer can compare the opaque case reference. A site administrator must approve the exact case and evidence before the applicant can sign in with a new OTP. Rejection grants no access.
- A confirmed employer import supersedes an unverified request and invalidates its code. A verified pending review blocks the duplicate import, including when verification happened after preview.
- A tenant administrator can issue a one-use code to a current eligible employee. Contact-free batches confirmed in company mode are eligible. Earlier demonstration batches stay excluded. The tenant roster displays opaque employment labels. Contact details remain private to delivery and host account binding.
- The [private factor](../../tools/headrun/identity/members.ts) checks the current S01 assignment for the exact principal and session. Directory projections confer no authority. Offboarding removes the employee from the active directory and prevents immediate automatic re-enrolment. The [PostgreSQL tests](../../tools/headrun/identity/postgres.test.ts) check scope, lost replies, restart, simultaneous sessions and departure.

### Employee resource grants for E01–E30

The primary employee grant has the employment ID as its resource. It permits session management, the employee's own privacy requests, and guest contact preparation. The existing pass and SOS policy remains opt-in. Other services require explicit, current assignments supplied through [`Options.employeeResources`](src/resources.ts). Missing, invalid, ambiguous or unavailable evidence grants no additional authority. The callback is synchronous and reads a trusted local view. Keep provider calls outside the database lock. Returning `[]` disables all secondary grants.

For example, a trusted adapter may provide a stored, time-limited tower assignment. Always resolve the employee from authenticated server state. Never copy a role, entitlement or permission from a client request.

```ts
const employeeResources: EmployeeResourceSource = scope =>
  approvedAssignments.filter(row =>
    row.tenant === scope.tenant && row.campus === scope.campus &&
    row.principal === scope.principal && row.employmentId === scope.employmentId
  )
```

Each assignment includes those four fields, an opaque `entitlementId`, positive monotonic `version`, `kind`, `resourceId`, `active`, `minimumLevel`, `startsAt` and `endsAt` in epoch milliseconds, and an explicit `permissions` subset from the shared contracts. No resource kind grants its entire list automatically. Any permission outside its permitted list rejects that assignment. Owners still check live membership, resource assignment, ownership, approval and transaction state on every effect.

| Kind | Approved resource | Employee actions available for selection |
| --- | --- | --- |
| `EMPLOYMENT` | Exact employment ID | Pass, entry history, SOS, alerts, employee home, publications, offers, events, registration, surveys and ratings |
| `RECIPIENT` | Recipient resource from the notification intent | Register or retire the employee device, inspect its binding and resolve its hints |
| `MOBILITY` | Parking or charging facility | Own parking status, valet return, vehicles and EV reservations |
| `GATE` | Assigned gate | Employee vehicle preapproval and revocation |
| `DESK` | Assigned parcel location | Recipient parcel decisions and pickup-code requests |
| `TOWER` | Assigned building or booking tower | Host invitations, wayfinding, delivery destinations, amenity booking, repairs, lost property and help. Host-specific notifications can use the same grant when the producer requires it |
| `CAMPUS` | Exact campus ID | Read shuttle timetables only |
| `OUTLET` | Eligible outlet | Employee menu, cart, order history, pickup code and status |
| `PAYER` | Exact payer resource on the authorised source | Own funding, payment, benefits, transaction history and refund reads. An amenity's payer can be a court even when its booking grant names a tower |
| `ORDER` | Owned order ID from the trusted order service | Read that order's delivery progress only |

At sign-in, `onSession` receives the primary and eligible secondary records. Every grant belongs to the same principal, tenant, campus and session. The private adapter may call `await service.resourceGrants(primary.authority, signal)` to issue or refresh **secondary** records for the exact authenticated employment. Each result carries `employmentId`, `parentGrantId`, `kind` and a distinct server-issued authority. Sign a credential per selected record and pass those bindings to the [Employee client](../../packages/employee-journeys/README.md) through its domain, action and payer options. Only the primary binding may read `getIdentitySession`. That response lists issued, live grants with their exact IDs, resource IDs, levels, versions and validity windows.

For a desk order created after sign-in, first confirm the customer's active order in the trusted source, including any required funding decision. Refresh the original authenticated employment and bind the resulting `ORDER` grant in the same session. The outlet grant reads the order lifecycle. Selecting an order ID cannot issue access. Keep the delivery grant only for the authorised period and retire the old device binding before rebinding. The source supplies the live eligibility view and the device adapter handles credential transport. This service does not infer payment success, fetch order evidence or bind a device by itself.

Every writer check revalidates the live session, parent grant, exact employment, active entitlement, permission set and version. A changed scope or permission set needs a new revision and trusted refresh. Explicit withdrawal with `active: false` fences that version. Use the administrator's `revokeGrant` command for durable cancellation and the downstream revocation event. It revokes only the selected child, even if the source still lists it. A new entitlement ID is required after that cancellation. Revoking the parent or offboarding closes all its resources, including across restart. The [PostgreSQL exercise](tests/durability.integration.ts) tests the boundaries with synthetic assignments. Live ownership feeds and device handoff need separate acceptance.

### Guest visits and outstanding services for W03–W07

The server supplies one level-1 visitor account grant per member, scoped to the tenant and campus with the member ID as its resource. Supply a single-use link through `Options.visitors` with its invitation ID, guest UID, expiry in epoch milliseconds, private proof and [assignment](src/visitor.ts). The assignment names the visit, member, original entitlement, tower and purpose. The browser can submit only the invitation ID and opaque proof through the existing visitor exchange. Arbitrary permissions on visitor account grants are ignored. Legacy links without assignments can yield identity actions only, require exactly one matching membership and accept only a true result from the existing callback.

For each exchange and writer check, the trusted server must first read a fresh, authenticated S05 projection for the **specific invitation**. Use a visit worker bound to the original tower. Pass that request-local evidence through `Options.visitorActive` after matching the server's stored invitation, assignment, guest and scope. The callback runs synchronously under the S01 lock. Resolve ownership outside that lock and discard the snapshot after the request. An assigned link requires a complete matching projection. An unavailable, expired or mismatched projection fails closed. A failed writer check retires that link even if a previously valid projection reappears.

| Assignment | Required private evidence | Primary and secondary grants |
| --- | --- | --- |
| `VISIT` | S05 `lookupVisitEntitlement` with the active member, matching holder, visit, entitlement, tower, validity window and current member revision | `VISIT` on the member for identity, itinerary, pass, alerts and incident actions. `VISIT_TOWER` on the original tower for wayfinding, lost property and related operation status |
| `CLAIM` | A separate fresh link for one claim. S05 `lookupOutstandingVisitEntitlement` must verify checkout and the exact open S10 claim, including ownership and when it opened | `CLAIM` on that claim ID for `getOutstandingVisitService` only. `CLAIM_TOWER` on the original tower for `getItemClaim` only |
| `ORDER` | A fresh S05 outstanding projection for an eligible S06 pickup opened by this guest before checkout | `getOutstandingVisitService` and `getFoodOrder` on this order ID only |
| `RETURN` | A fresh S05 outstanding projection for an unfinished S04 vehicle return | `getOutstandingVisitService` and `getParkingSession` on this parking ticket only |
| `PARKING_PAYMENT` | A fresh S05 outstanding projection for the exact unpaid parking session, with current S04 ownership and S08 payment evidence | The two ticket reads plus `getPaymentIntent`, `getPaymentMethods`, `startPaymentAttempt` and `getFinanceOperation` for the ticket's existing obligation |

The trusted `onSession` callback receives [VisitorGrant](src/visitor.ts) records with the invitation, member, visit, entitlement and tower. The secondary record also names its primary grant. Bind the same authenticated guest and session at the gateway and pass that verified ownership to S10. In particular, a tower alone cannot establish ownership of an item, operation or claim. The gateway and S10 must check the exact claim ID and membership before returning a status. S03 still checks active entry eligibility independently.

After checkout, provision a new invitation ID and proof for the named service. The claim assignment uses `claimId`. Order and parking assignments use `resourceId`. The proof cannot replace or reuse an earlier invitation. Successful exchange fences the previous active visit and caps access at the earliest of five minutes, the new proof expiry, account grant expiry and owner expiry. A change to the owner's version or validity window requires a fresh exchange. These sessions have no entry, handoff, identity, claim submission, new order or additional service permissions. The [private PostgreSQL exercise](tests/guest-grants.integration.ts) covers overlap, handoff, targeted revocation, stale evidence and expiry. Production link delivery and live service integrations require separate acceptance.

#### Active food, parking and payment

The server must select the allowed [services](src/visitor-services.ts) on a `VISIT` assignment and supply a current matching `eligibility` policy alongside the authenticated S05 visit projection on every exchange and writer call. The policy binds tenant, campus, guest ID, visit, member, original entitlement, tower, positive revision, expiry and service list. Missing or changed policy removes these extra rights without disabling the visit. A fresh invitation is required to add them. The S05 membership version may advance at check-in. Active service policy versions remain pinned. Never derive this evidence from browser input.

- `FOOD` requires a nonempty list of unique, eligible outlet IDs. The member may view an eligible menu, quote a cart, place a pickup order and read their order and operation status. `FOOD_PAYMENT` also requires `FOOD` and permits creation and payment of a matching S06 order obligation. S06 and S08 verify the current order, guest, original visit and outlet on every action.
- `PARKING` permits reading the guest's assigned parking session, requesting a valet return and checking the operation. `PARKING_PAYMENT` also requires `PARKING`. It confers **no parking payment permission on the member**. Attach the current authenticated S04 `resolveActiveParking` result as `eligibility.parking` to establish the exact ticket, obligation, revision, owner and validity window.
- At sign-in, `onSession` may receive a `VISIT_PARKING_PAYMENT` child. If the fee arises later, use `await service.parkingGrant(primary.authority, signal)` on the server to issue or refresh that one child. Its resource is the parking session ID and its grant version is the S04 revision. Its only permissions are the four existing-obligation payment operations listed above. Bind its dedicated SDK client and journal to the same session, parent grant and membership. A changed or missing ticket proof closes that revision. A newer revision requires trusted refresh. Administrator revocation remains effective across revisions and restart.

Use `isVisitorGrant` to narrow trusted writer or completion results. S01 verifies membership and policy. S04, S06 and S08 must still validate exact live ownership, amounts, operation references, eligibility and payment status before each read or effect. The browser cannot supply this authority. There is no guest access to pickup secrets, benefits, refunds, activity lists, settlement or staff operations through these grants.

### Private PostgreSQL 16 path

Use `createPostgresService(options, { pool, key, verify })` with an isolated service database, a stable external 32-byte root key and a trusted verifier. The [integration test](tests/durability.integration.ts) runs the same handlers on fresh pools using the [local harness](../../tests/postgres/harness.ts). Apply the [common migration](../../packages/db-core/migrations/000.sql), [domain schema](../../specs/services/identity-and-tenancy/001.sql), [record repository](../../packages/db-core/migrations/002.sql) and [account limits](migrations/003.sql) in that order. The runtime role is a separate non-owner named `rmz_runtime` with mandatory row security.

- The [shared repository](../../docs/architecture/POSTGRES.md) stores encrypted entity records, indexes, receipts and audit data. Each transaction reconstructs account and employee links by ID for its tenant and campus. Durable initialization markers prevent deleted grants and spent visitor invitations from returning on restart. Accounts and legacy visitor seeds are initial data. A trusted server may append a new assigned link for an existing member using a fresh invitation ID and proof. Administrator verifiers and TOTP secrets remain in trusted configuration and must be available after restart.
- The only shared account row stores encrypted send times, failed attempts, an opaque challenge generation and the last accepted TOTP step. A separately keyed subject selects the row. Only the exact bootstrap actor may update it. The internal delivery worker can check its current generation. The command acquires its scope lock first, then at most one account lock, and commits the factor change with the scoped challenge or session. Password hashing runs between transactions. The service rechecks challenge, membership, generation, verifier, lockout and TOTP under lock.
- `requestOtp` commits a versioned delivery intent first. An internal worker claims it and derives the OTP from fresh randomness and a separate keyed function. The configured synthetic adapter runs outside the lock using the challenge ID for deduplication. Only a confirmed current delivery can enable verification. An identical request can resume a missed wakeup. An uncertain claim or delivery requires a new challenge. Login codes and visitor proofs are stored as keyed verifiers. The server-only engine token has a separate encryption layer. One-use replies never return from the command journal.
- The verifier authenticates the upstream caller and explicit permission at each boundary, including the two reserved bootstrap operations. It must not reacquire the same service lock. S01 independently checks the current scoped grant during processing and before protected replies, including receipt replays. Session revocation removes its own binding. After commit, the service rechecks grants through a fresh connection before invoking `onSession`. Other services use the asynchronous `writer(binding, signal)` to check the current grant. Never keep an instance or transaction open across requests.
- `run(actor, permission, work)` is a trusted server interface for the `identity-reconciler` role. Use the exact `identity-and-tenancy.` permission suffix matching `invitations`, `outbox`, `readAudit`, `acknowledgePrivacy` or `acknowledgeDeparture`. Snapshots require the tenant ID as the worker resource. Acknowledgements require the request ID or employment ID as the worker resource and independent evidence. Revocation events and the original departure command commit together. Later recovery reads the current departure status, including any pending legacy denial.

The encrypted entity repository is the active writer. The separate domain schema has its own RLS checks. Full-scale performance, key rotation, automated provider recovery, real invitation delivery, MFA enrolment, cross-system privacy erasure, visitor verification, push cleanup and legacy revocation remain unverified. No provider is contacted by these tests. New tenant appointments still require trusted enrolment.

## Original fixture behaviour

Run `node --test --experimental-test-coverage services/identity-and-tenancy/*.test.mjs` from the repository root with Node 24. The tests use synthetic accounts, a private in-process delivery queue, a mock signer and the public RFC 6238 test vector. They require no credentials, network, Firebase SDK or running server.

This module covers parts of PRD 1, 3 and 42 and the page 12 security requirements. The proposal’s shared-tablet and dual-role journeys guide the tests. Parcel handling (PRD 12) belongs to the visitors service. Its handlers can require the employee, guard or reception grant for the relevant resource.

The 15 December 2026 offline run on Node 24.10.0 passed 24 tests with 100% line coverage and 98.60% branch coverage across the identity module and development signer. It covered missing or incorrect factors, concurrent and expired challenges, replay, scoped revocation, employee access during admin checks and UID-only token requests to a mock issuer.

### Fixture contract

Import `createIdentityService` from `./services/identity-and-tenancy/index.mjs`. Supply trusted configuration once, outside request handling.

- `accounts` contains `{ uid, grants, totpSecret?, passwordVerifier? }` records. The provisioning system supplies one stable opaque UID per person. No contact details are needed. Each grant specifies `{ tenantId, campusId, role, level, startsAt?, endsAt? }`. IDs accept ASCII letters, digits, underscores and hyphens. Levels run from 1 to 3. Shifts include the start and exclude the end. Times use epoch milliseconds.
- `sendOtp({ uid, otp, challengeId, expiresAt })` hands the six-digit string to a synthetic delivery adapter. Resolve the destination privately by UID. Reject on failed or uncertain dispatch. Never expose the queue, OTP, tokens, code, raw adapter errors or seed in diagnostics.
- Optional `createCustomToken(uid)` accepts a UID only. Use a fake issuer locally. Optional `clock()` defaults to `Date.now`.

### Sign-in and protected requests

1. Await `requestOtp(uid)`. It returns only `{ challengeId }`, including for unknown, inactive or throttled accounts. A replacement cancels the previous challenge. Within five minutes, use `signInWithOtp({ challengeId, otp })` for ordinary accounts or the administrator method below. Three sends per minute and five failed attempts per ten minutes apply per account, including resends.
2. Alternatively, an authorised admin can call `issueLoginCode(adminToken, { uid, tenantId, campusId })` once per new code and hand the resulting code to the intended employee privately. Each 256-bit code replaces its predecessor and expires in ten minutes. Use `signInWithCode({ code })`. Only an account with one active employee grant and no other grants is eligible.
3. Both routes return `{ uid, sessionToken, expiresAt }`. The session expires after eight hours or fifteen minutes idle. Call `signOut(sessionToken)` on tablet handover. The device must also clear local data, notifications and any provider sessions.
4. On **every protected operation**, call `authorize(sessionToken, { tenantId, campusId, role, minLevel })`. Use the resource’s actual scope and the server’s action policy. Never accept the required grant, verification threshold or scope from the client. The default minimum is 1. A successful result identifies the authorised UID, scope, role and level. Check resource ownership separately.
5. Optional `await issueFirebaseToken(sessionToken)` rechecks the session after the issuer responds. Local revocation cannot invalidate already issued Firebase sessions. A deployed integration must [manage Firebase sessions](https://firebase.google.com/docs/auth/admin/manage-sessions) and retain server-side access checks.

### Optional server-side development signer

Pass `createDevTokenIssuer({ transport, getAccessToken, now })` from `firebase-dev.mjs` as the `createCustomToken` callback. Supply a trusted Fetch-compatible transport and a function returning a short-lived access token string. The optional clock returns epoch milliseconds. No ambient credentials or default transport are used. The offline test shows the binding without accessing Google.

Only use synthetic IDs generated as `'synthetic-' + randomUUID()`. The issuer posts a two-minute [Firebase custom-token payload](https://firebase.google.com/docs/auth/admin/create-custom-tokens) to [IAM signJwt](https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/signJwt) for `rmz-dev-auth-signer@rmz-campus-dev.iam.gserviceaccount.com` in `rmz-campus-dev`. It disables redirects, includes no roles and checks the returned algorithm, key identifier, claims and expiry. Firebase verifies the signature at exchange. The adapter performs no token exchange, IAM changes or key management.

### Administrator actions

A `site-admin` or `tenant-admin` account requires level 3, a unique 32-byte `totpSecret` Buffer and a separate password verifier. During trusted enrolment, import `createAdminPasswordVerifier` from `index.mjs` and set `passwordVerifier` to the result of `await createAdminPasswordVerifier(password)`. Generate a fresh synthetic password at runtime. Keep the plaintext, verifier, seed and codes out of logs, files and client configuration.

Use `await signInAdmin({ challengeId, otp, password, totp })`. The independent password provides the knowledge factor. The possession checks require the delivered OTP and a current [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238.html) SHA-256 TOTP (eight digits, 30-second step). The service rejects already accepted steps and rechecks the challenge after hashing. Employee sign-in and onboarding codes cannot bypass the admin flow. See [NIST SP 800-63B](https://pages.nist.gov/800-63-4/sp800-63b.html) for authentication factors.

Passwords accept 15–128 Unicode code points after NFC normalization. The verifier uses a fresh 32-byte salt, a 32-byte digest and the [OWASP scrypt profile](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt) with N = 131072, r = 8 and p = 1. Each [asynchronous scrypt check](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback) uses about 128 MiB with a 160 MiB allocation limit. The service allows one check per account and two in total at once, then compares the digest in constant time.

- `revokeGrant(adminToken, { uid, tenantId, campusId, role })` removes one grant immediately from all sessions. `offboard(adminToken, { uid, tenantId, campusId })` removes all grants in that scope. Both invalidate pending challenges and codes. Other scopes remain available and removing the final grant ends every local session.
- A tenant administrator can manage employees only. A site administrator can manage non-admin grants in the assigned scope. Mixed or privileged targets outside that authority fail closed. Neither can change their own access, grant roles or issue codes for multi-grant accounts.
- `readAudit(adminToken, { tenantId, campusId })` returns scoped copies of local admin events. No client or transport endpoint is included.

## Remaining work

These are proposed local policy values. The original in-memory fixture resets on restart. Use only synthetic data. Before live use, confirm an approved region and managed secrets, protected audit retention, transport security, abuse controls at ingress, proofing and onboarding workflows, password blocklists, secure MFA enrolment and recovery, secure delivery and independently tested downstream revocation. No cloud, provider, load, device or RMZ acceptance checks are claimed here.
