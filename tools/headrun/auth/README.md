# Headrun browser sign-in

This gate controls access to the isolated Headrun pilot. It does not issue production grants. Only the server supplies the tester address, assigned portal roles, host key, SQL writer, S01 adapter and email transport. Never expose any of them in browser configuration, diagnostics or application logs. Keep the portal host separate from production Identity and the Firebase emulator.

Apply [the fresh schema](schema.sql) through the [pilot database installer](../database/plan.ts). The runtime uses the separate `rmz_pilot_runtime` login. The owner controls account disablement. The database keeps a separate keyed subject, registration time, status and revision for each account. The subject binds the normalized address, origin, campus and a stable, random 32-byte host key. Email comparison ignores only surrounding whitespace and case. Changing any of those bindings requires a reviewed migration or a fresh isolated installation. A second registration cannot replace a prior tester.

## Host integration

Use [registerPilotAuth](index.ts) on the trusted Fastify host. The canonical origin is `https://rmz.headrun.ai`. The explicit HTTP override accepts loopback only. All POSTs require same-origin JSON. Use the authenticated edge address for rate limits and keep browser-supplied forwarding headers untrusted.

- Register at `/customer` first. An optional company ID (`companyCode` of `HEADRUN`) on a customer registration selects the pilot employer. The pilot accepts surrounding whitespace and ignores case. A wrong ID or an ID sent for a different portal or intent suppresses delivery. By default only the invited tester may register. A separate company opt-in enables the employee path below.
- Customer registration and email sign-in use the single six-digit OTP issued by [S01](../identity/index.ts) for the employee. Admin and Tenant require the S01 email code, password and authenticator. There is no local fallback for these three portals. The invited tester uses separate browser-bound codes at the seven remaining portals. A new sign-in replaces only that portal's cookie and session.
- After S01 verifies the employee, the host rechecks the browser challenge and account revision, then commits registration and the first browser binding together. If the challenge disappeared or the account was disabled, the host rejects the login and revokes the new S01 session. The host and S01 use separate transactions.
- An email code request has a generic 202 response, including for ineligible addresses and unconfirmed delivery. Only an acknowledged delivery enables verification. Wait at least 60 seconds before resending. An email code expires after five minutes. The account can receive twelve challenges per fifteen minutes and has a five-failure limit over ten minutes. Source limits also apply. Provider delays exceeding the response floor can still affect timing.
- `current(request, portal)` authenticates the browser cookie and checks both the host and, for S01 identities, the S01 writer. Pass `false` as a third argument for read-only probes and assets. `currentAny(request)` is for the launchpad only. Session views never include cookie credentials. Maximum age is eight hours and idle timeout is fifteen minutes. Visitor access also ends at the next midnight in India.
- The internal `currentBySessionId(session.sessionId, signal, session)` verifies a previously authenticated binding against the pilot writer within a gateway or service operation. Pass the original server session. A private symbol carries the routing subject for independent identities. Serialising the session removes it. The writer checks principal, portal, MFA, expiry, account revision and any active duty. Never authenticate an incoming browser using a session ID. The S01 writer separately verifies its own grants. A fresh privileged action can use `verifyStepUp` to consume a new authenticator step.
- For the invited tester, Front Office, Parking & Valet and Delivery Runner list eligible duties without selecting one. After checking operation permissions, the gateway calls the internal `bindDuty(session, grantId, signal)` for the first request or outcome lookup and every subsequent one. The writer locks the current session and account, then binds one eligible operator, role, shift, resource and grant version. A second duty needs a fresh portal sign-in. Neither a new tab nor a server restart clears the selection.
- On logout, send `x-rmz-session-id` for a specific portal to protect a newer login from stale-tab retries. A launchpad logout attempts all portal credentials held by that browser. A 503 requires retry. Keep the UI locked during reconciliation.

## Independent identities

The host, S01 and the email relay each require explicit configuration. Use only a separately approved installation. Local tests use synthetic identities and an in-memory mail transport.

- With `memberDomain` set to `headrun.com`, Customer sends an S01 email OTP to the exact normalized mailbox. An active roster entry can sign in directly. For a new applicant, a successful proof returns only `{state: "REVIEW", caseId}` and consumes the challenge. The browser receives no session, and the host creates no account. After Site Admin approves that reference, a fresh OTP is required. Rejection, departure and disabled accounts do not confer access.
- With `staffEnabled` also set to `true`, a registered employee can discover a currently assigned duty on the launchpad. The host rechecks the employee, portal, shift and assignment revision before sending the duty OTP and before granting access. Each operational portal requires its own proof. Revocation or reassignment invalidates that binding. Customer remains separate.
- With `firstAdministratorEmail` matching the separately provisioned S01 nominee, the site administrator can appoint that person to Tenant. The nominee must be distinct from the tester. Only the exact Tenant login, S01 appointment, email proof, independent password and authenticator can open this account. Selecting a portal never grants a role.
- Every opt-in portal returns an indistinguishable challenge cookie for eligible and ineligible requests. Authenticated encryption binds the keyed subject and browser secret to the host, campus, portal and purpose. The host stores no mailbox, OTP or raw browser secret. S01 is the separate contact authority. The IP limit spans recipients, while send and failed-proof limits follow each subject across portals.
- Use separate browser profiles for independent accounts. A successful proof presented alongside another subject's session receives HTTP 409. Sign out of all portals and request a fresh proof. Linked visitor sessions also require a separate profile.

## Employer-issued sign-in

An eligible employee can sign in at `/customer` with a single-use employer code, without entering contact details. The company ID cannot sign anyone in.

1. A signed-in Tenant administrator submits a fresh eight-digit authenticator code and a new operation UUID to `POST /_auth/tenant/employer-code`. The session cookie, `x-rmz-session-id`, session-bound `x-csrf-token`, active tenant grant and fresh authenticator step must all match. An optional `employmentId` selects an eligible active S01 roster entry, including an approved code-only import. S01 resolves the actual employee and current grant. Only the invited evaluator may omit this field to target the original pilot employee. The issuer can request five codes per fifteen minutes.
2. S01 issues a 256-bit credential for ten minutes. Share it privately with the intended employee. A deliberate new issuance retires the previous code. Never store, log or automatically replay the code, the authenticator step or the response.
3. The employee chooses **Use an employer code** and submits only the credential to `POST /_auth/customer/employer-code`. The pilot writer keeps a single verification attempt in the existing rate-limit table, keyed by a digest of the issuer revision and credential. For an independent employee the encrypted route also binds the recipient and account revision. It consumes the attempt before contacting S01. The exchange allows ten attempts per source in ten minutes and sixty across the pilot in fifteen minutes. Email sign-in limits remain independent.
4. On success, the host replaces the customer session and revokes its predecessor. A lost response requires checking the current session first. If there is no valid session, request a replacement from the issuer or use email sign-in. The host cannot retrieve the previous credential.

## Existing pilot accounts

Keep the existing host key, origin, invitation and `headrun-pilot` campus. Use the reviewed in-place database upgrade to preserve existing registrations, revisions and disabled states. Never reapply the fresh install to an existing database. The private S01 adapter provisions the employee for older administrator-only directories. A tester registered on the previous version should choose **Sign in** and request a fresh code. Old customer cookies and unconsumed local customer codes no longer authenticate.

For the invited tester, the three multi-duty portals require a fresh sign-in after upgrading from the older format. Each stores a keyed, session-specific operator marker in the existing `sessions.principal` field. The marker starts unassigned, changes once and stays private to the host. A previous cookie lacks that binding. Other portal sessions retain their independent bindings.

## Isolated checks

Run these from the repository root with the pinned Node runtime and PostgreSQL 16. The tests use temporary private sockets, two separate databases for the S01 journey, generated factors and an in-memory mail recipient. They cover ten concurrent portal sessions, cross-grant refusal, interrupted logout, the previous account format, reconnects, disablement during verification, two hosts selecting different duties for the same session, fresh MFA for employer codes, concurrent redemption, independent employee review, first administrator appointment, live staff discovery and revocation, and isolated account disablement.

```sh
node_modules/.bin/tsc -p tools/headrun/auth
node_modules/.bin/eslint tools/headrun/auth --max-warnings=0
node --import tsx --test tools/headrun/auth/auth.integration.ts
```
