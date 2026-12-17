# Workplace Services

S10 implements [27 versioned operations](../../packages/contracts/workplace-services/index.ts) for indoor directions, delivery destinations, repairs, lost and found, help desk and shuttles. See the [actor and journey matrix](../../specs/services/workplace-services/README.md) for PRD-14, PRD-19, PRD-22–25, W-06, W-12, W-19 and W-20.

## Execution and storage

Use `createPostgresService(options, persistence)` with the private PostgreSQL 16 pool, an externally managed 32-byte key and a verifier backed by the current Identity writer. Supply `options.isCurrent` for the service and worker checks. The separate `createService(options)` is process-local. Neither constructor supplies default accounts, sites, maps, desk addresses, approval evidence or service deadlines.

Apply [000](../../packages/db-core/migrations/000.sql), [001](../../specs/services/workplace-services/001.sql), [002](../../packages/db-core/migrations/002.sql) and [003](migrations/003.sql) in order with a separate migration owner. Provision the scoped `rmz_runtime` login and repository role binding described in [the integration agreement](../../docs/architecture/POSTGRES.md). The application login needs no ownership, RLS bypass or general access to the design tables in 001.

- The shared repository encrypts each repair, item report, saved draft, claim, conversation, message, timetable, map node, directed edge and desk separately. A keyed resource suffix separates towers and map audiences. ID links and message sequences survive fresh processes. Reject inconsistent history or a claim without a corresponding found item.
- Scoped domain records are authoritative for the workflows. The runtime writes encrypted replay receipts, audit and the canonical outbox in the same transaction. The closure list provides an internal inspection view. Only the common outbox should dispatch events.
- The narrow SQL table in 003 adds one award per found item, one claimant reference per award and one keyed receipt digest per return. Enforced RLS restricts write access to the on-duty desk or guard in the correct scope. The service also checks custody holder, duty, shift, grant version, explicit acceptance and evidence before release.
- The shared repository serialises transactions per service, tenant and campus and loads that scope before work. Measure latency and contention under the approved workload before production. Keep a stable external encryption key through restarts. Key migration and disaster recovery need a separate rehearsal.

## Authority and recovery

Use public `dispatch` for user operations. The private `run` callback must bind the exact verified actor and the full `workplace-services.<permission>` to each worker method. Private methods have no public routes.

| Worker | Permissions and purpose |
| --- | --- |
| Scoped site administrator | `publishWorkplaceMap` and `publishDeliveryDesks` import approved audience and desk revisions. An explicitly configured live reader takes precedence. Its failure cannot activate an older snapshot. |
| On-duty reception or guard | `saveReportDraft` and `readReportDraft` transfer only an explicitly saved, versioned report in the same tower. Submission consumes that reference once across shifts. A saved form conveys no item custody. |
| Workplace worker | `consumeWorkplaceEvent` processes grant revocation and employee departure at campus scope. Resolve exact employment grants with `offboardedGrants`. `readWorkplaceAudit` exposes scoped operation receipts. |
| Outbox publisher | `publishRepairClosure` inspects the tower’s closure events. Notifications resolves permitted destinations independently. |
| Content and Community | `resolveRepairRating` reads the closed request, requester and eligible recipient and tower references for ratings. |
| Visitors and Parcels | `resolveOutstandingClaim` checks one W-03/04 guest claim for the original visit and tower. The worker role must be `visitors-and-parcels` and the database transaction must use `workplace-services.resolveOutstandingClaim`. |

### Guest claims after checkout

Before entering a Workplace transaction, obtain fresh membership evidence from Visitors and verify the exact session, grant, tenant, campus and tower with Identity. Bind `visitorAccess` to that verified request. Never call a second outstanding lookup from inside a Workplace transaction. Visitors already calls the private Workplace reader while verifying checkout.

The active projection supplies `kind: 'ACTIVE'`, the visit ID as `id`, `memberId`, `guestId`, `entitlementId` and the fixed ISO expiry as `expiresAt`. At filing, store those opaque references and the server opening time with the encrypted claim. A later review changes the claim version and leaves the opening time and expiry intact. The private reader matches the checked-out member and original tower and confirms the claim opened by checkout. It returns only the binding, timing, open flag and current version. An unlinked older filing cannot grant post-checkout access.

For a freshly reauthorised visitor, supply `kind: 'CLAIM'` with the same membership, the exact `claimId`, the current claim `version` and a live expiry. Only `getItemClaim` is available. Its required ownership field reads `Withheld` and it omits the evidence reference. Denial, return to any claimant, stale proof or expiry ends that access. Recheck the current writer on every read, including after a reconnect.

Provide trusted readers for visitor entitlement, active staff eligibility, repair deadlines, matched items and evidence. Every protected call requires current authority, including a replay. A new shift or session reconciles a lost acknowledgement by operation ID. Check the original business key before resubmission. An unconfirmed save, unresolved custody transfer or ambiguous result requires a staffed exception. Never forward operator credentials, private notes or proof files to a new session.

## Local evidence

Run these commands from the workspace root.

```sh
node_modules/.bin/tsc -p services/workplace-services --noEmit
node_modules/.bin/eslint services/workplace-services/src services/workplace-services/tests --max-warnings=0
node_modules/.bin/vitest run services/workplace-services --maxWorkers=1
node_modules/.bin/tsx tests/postgres/run.ts workplace-services
```

Vitest covers synthetic workflows and repository boundaries. The PostgreSQL suite uses an isolated, socket-only cluster and a non-owner application role. It rebuilds the pool and service six times, exercises all public operations, races assignments, claims and receipts, and tests grant changes, scoped workers, final-check rollback and private data storage. It leaves live provider trials, Identity connectivity, media verification, notification delivery, physical device testing, performance, independent review and RMZ approval open.
