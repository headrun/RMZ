# RMZ Campus Platform — Master Implementation Plan

**Implementation update · 16 December 2026.** See [the working build and evidence](STATUS.md), [local previews](../README.md#explore-the-portals) and [pilot handover](runbooks/README.md). Wave 0 has a local engineering baseline. Wave 1 produced the contracts and migration set. Wave 2 now includes [PostgreSQL persistence](architecture/POSTGRES.md) for all thirteen services, a private runtime and synthetic M1–M4 journeys through the gateway. The [Headrun evaluation](HEADRUN_PILOT.md) connects ten browser routes to a dedicated Cloud Run service and a separate PostgreSQL instance. Wave 3A adds independent Headrun accounts, review and named duties. Wave 3B connects Employee and five operational development builds to the pilot and adds one-use guest invitations and private test evidence. Installed builds still require device verification. The milestone exits, release gates and RMZ decisions remain open.

This plan covers delivery of the RMZ Campus Platform from the shared architecture through the first live pilot and campus expansion. It incorporates the decisions from the planning discussion and all 22 architecture and requirements reviews.

The [delivery proposal](../outputs/RMZ-Campus-App-Proposal.pdf) maps 40 Phase 1 capabilities to 25 modules on page 16. Its acceptance checks on pages 3–5, 10–12 and 15–18 are part of this engineering baseline. The approved PRD v3, the experience walkthrough v8 and the specific business decisions in section 2 guide implementation. Record any change to agreed scope with RMZ.

**Read first · 15 December 2026** — [Milestones](#9-milestone-implementation-schedule) · [Production evidence](#15-definition-of-completion) · [Reconciled budget](#23-infrastructure-cost-model-and-budget-monitoring) · [Acceptance register](#24-requirements-and-acceptance-register) · [Seven architecture recommendations](#25-architecture-review-decisions)

The review identified six gaps. The decisions below close them at the specification level. Each owner must still demonstrate the result on the target release.

| Area | Owner | Required proof |
|---|---|---|
| Employee departure | Identity and Migration · M1–M4 | Revoke across both systems, reconcile reservations and prevent restoration on rollback (sections 5.3 and 11.1). |
| Shared-device handover | Client platform and Operations · M1–M2 | Resolve lost acknowledgements without exposing the previous session (section 7.4). |
| Pass, safety and parcels | Access and Visitors · M2 | Show one pass across readers, an approved parcel release and campus-wide emergency coverage (section 6.1). |
| Benefits and late payment | Payments, Mobility and Bookings · M2–M4 | Settle free and discounted transactions, restore unused benefits and reverse late captures (section 6.6). |
| Food fulfilment | Food and Delivery · M3 | Demonstrate app-free ordering and mutually exclusive pickup or delivery (sections 6.3–6.4). |
| Partner completeness | Finance and Integrations · M3–M4 | Reconcile RMZ’s share and every outlet’s POS version to live evidence (sections 6.5 and 8). |

**Stack decision · 15 December 2026.** Use React Native with Expo for six mobile apps, Next.js for four web apps and Fastify for 13 services plus the gateway. The target is **100% TypeScript for first-party application logic**. One schema per operation and one shared hook per client action keep behaviour consistent. Expo's support for AI coding agents helps the team inspect and test each app against the same contracts.

**Design direction is open.** The [Employee prototype](../apps/mobile/employee/PLAN.md) demonstrates one possible design. The entire visual system, navigation and [shared mobile components](../packages/mobile-design-system/src/index.ts) may change as alternatives are evaluated. Continue implementation of shared services and user journeys without assuming a final visual direction. Start from the [reviewed runtime pins](../tools/ci/stack.json) and [agent rules](../AGENTS.md). See [design and accessibility](#73-shared-design-system), [shared-device isolation](#74-shift-handover), [CI checks](#101-automated-quality-gates) and [hardware evidence](#163-agent-workflow-and-hardware-acceptance).

Keep the existing development work, including the Employee app, identity tests and partner fixtures. Sections 1–15 define delivery. Sections 16–23 specify the stack, infrastructure and operating controls. Sections 24–25 connect the review to tests and architecture decisions.

- [16. React Native with Expo and shared TypeScript](#16-react-native-with-expo-and-shared-typescript)
- [17. Google Cloud resources, sizing and traffic](#17-google-cloud-resources-sizing-and-traffic)
- [18. PII classification and data lifecycle](#18-pii-classification-and-data-lifecycle)
- [19. SOC 2 Type II and ISO/IEC 27001 control evidence](#19-soc-2-type-ii-and-isoiec-27001-control-evidence)
- [20. Compliance logging, retention and breach response](#20-compliance-logging-retention-and-breach-response)
- [21. Backup, restoration and regional disaster recovery](#21-backup-restoration-and-regional-disaster-recovery)
- [22. Campus connectivity and business continuity](#22-campus-connectivity-and-business-continuity)
- [23. Infrastructure cost model and budget monitoring](#23-infrastructure-cost-model-and-budget-monitoring)
- [25.1 Phase 1 managed services and deferred options](#251-managed-service-recommendations)

## 1. Executive summary

| Deliverable | Planned scope |
|---|---:|
| PRD capabilities | 40 |
| Functional modules | 25 |
| User personas | 15 |
| Independently deployable microservices | 13 |
| Private logical PostgreSQL databases | 13 |
| API gateway | 1 |
| React Native mobile applications with Expo | 6 |
| Responsive web applications | 4 |
| Partner integration categories | 10 |
| Deterministic integration simulators | 10 |
| Delivery milestones | 4 |
| Architecture workstreams | 22 |
| Test population | 200,000 |
| Minimum line coverage per component | 80% |
| Monthly availability target | 99.9% |
| Target delivery period | 3 calendar months |

**Delivery strategy** — Establish shared architecture and contracts first, develop independent components in parallel, integrate continuously, and release through a controlled pilot.

**Production strategy** — Launch at one campus with selected tenants and operational staff, demonstrate five consecutive stable business days, then expand across the campus and subsequently to additional locations.

The three-month production target remains dependent on live partner access, approved designs, migration readiness, independent security clearance and store approvals.

---

## 2. Confirmed business decisions

These decisions are now part of the implementation requirements.

| Area | Confirmed decision |
|---|---|
| Initial rollout | One pilot campus followed by phased expansion |
| Pilot participants | Selected tenants and operational staff |
| Pilot inventory | Dedicated inventory where legacy synchronisation is unavailable |
| Existing bookings | Display in the new application while the original system retains ownership until completion |
| Expansion | Five consecutive stable business days |
| Official production launch | First live pilot with selected tenants, proposed to RMZ |
| Shift handover | Transfer submitted work and explicitly saved drafts |
| Work assignment | Shared queues for routine work and explicit acceptance for sensitive or physical custody transfers |
| Visitor arrival | Successful reception check-in scan automatically confirms arrival |
| Host notification | Reception confirmation only, once per visitor |
| Visitor checkout | Immediately disable entry and retain limited outstanding-service access |
| Pending parking payment | Authorised staff may release the vehicle |
| Unpaid parking recovery | Automated payment request followed by Finance escalation |
| Daily reconciliation | Carry forward documented balances and block unexplained discrepancies |
| Partner payouts | Hold only disputed amounts and release all verified amounts |

The first authorised live pilot remains the proposed production launch. Start recording availability at that instant and retain the full pilot data. The proposal links launch to the 60-day warranty, prorated support and monthly availability. Apply the proposed SLA from launch unless RMZ agrees a different contractual start or a defined cutover exclusion in writing. Section 11.2 keeps rollout approval distinct from availability accounting.

---

## 3. Target system architecture

```mermaid
flowchart TB
    M["6 React Native apps with Expo"]
    W["4 Next.js web apps"]
    E["Load balancing · Cloud Armor · public CDN"]
    B["Fastify API gateway and BFF · Mumbai"]
    I["Identity and Notifications"]
    A["Access · Mobility · Visitors"]
    F["Food · Delivery · Payments"]
    C["Content · Workplace · Bookings · Events"]
    R["Reporting"]
    D["13 private PostgreSQL databases"]
    K["Mumbai HA Redis · hints and denials"]
    P["Pub/Sub · Cloud Tasks"]
    X["10 partner adapters and simulators"]
    Q["BigQuery · raw events and curated views"]
    Y["RMZ analytics destination"]
    H["Delhi warm compute · no live traffic"]
    V["Delhi SQL replicas · recovery only"]

    M --> E
    W --> E
    E --> B
    B --> I
    B --> A
    B --> F
    B --> C
    B --> R
    I --> D
    A --> D
    F --> D
    C --> D
    R --> D
    B --> K
    I --> K
    A --> K
    I --> P
    A --> P
    F --> P
    C --> P
    P --> R
    P --> X
    A --> X
    F --> X
    P -->|Native subscription| Q
    P -->|Independent consumer| Y
    Q --> R
    D -.->|Asynchronous replication| V
    H -.->|After fencing and promotion| V
```

Each service will own its business rules, database, migrations, APIs, events and automated tests. Services exchange information through authenticated APIs and versioned events.

The gateway handles client-facing authentication, routing and response composition. Business decisions remain with the service that owns the corresponding data.

### 3.1 Technology stack

| Layer | Technology |
|---|---|
| Monorepo | pnpm workspaces, Turborepo and shared strict TypeScript configuration |
| Backend | Node.js 24.10.0 workspace and CI baseline, pnpm 11.25.0, strict TypeScript and Fastify for all 13 services and the BFF |
| Data access | Drizzle ORM, PostgreSQL 16 |
| Contracts and validation | Shared Zod definitions, generated OpenAPI and event schemas, typed API clients and shared TanStack Query hooks |
| API specifications | OpenAPI 3.1 |
| Event specifications | AsyncAPI 3.0, CloudEvents 1.0 |
| Mobile | Expo SDK 58 development builds, React Native 0.88.2, typed Expo Router 58.1.0, Reanimated 4.7.1, shared design tokens and native adapters. Section 16 distinguishes installed tools from planned dependencies. |
| Web | Next.js 16 LTS baseline, React 19, strict TypeScript, Tailwind CSS, shadcn/ui and shared TanStack Query hooks |
| Compute | Cloud Run Gen2 and Cloud Run Jobs |
| Messaging | Pub/Sub, Cloud Tasks, Cloud Scheduler |
| Caching | One Mumbai Standard Tier Memorystore for Redis, rebuildable data only |
| Analytics | Native Pub/Sub BigQuery subscription, curated reporting views and an independent RMZ analytics consumer |
| Infrastructure | Terraform |
| Observability | OpenTelemetry, Cloud Logging, Monitoring, Trace and Error Reporting. Evaluate Sentry for Expo under section 16.2. |
| Testing and delivery | Vitest, Jest with React Native Testing Library, Maestro on devices, API and contract tests, k6, Cloud Build and Artifact Registry |

**Current runtime and planned cutover.** [The stack policy](../tools/ci/stack.json), [root manifest](../package.json), [.node-version](../.node-version) and [Cloud Build](../cloudbuild.yaml) use Node 24.10.0 with pnpm 11.25.0. Start with that working baseline. The proposed [Node 22.24.0](https://nodejs.org/en/blog/release/v22.24.0) migration remains one coordinated Wave 0 change. Individual workers must not change their runtime or bypass the checks. A compatibility test is insufficient to change the active pin.

The lead checks the [support schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json) and security patches, then updates the policy, version file, root engine, Node types, lockfile, package-manager runtime, CI and container images together. Include the restricted service command in both `package.json` and `tests/run-local.sh`. For Node 22 use `--experimental-test-isolation=none` and retain filesystem restrictions. Verify the actual runtime inside pnpm and the build image, a frozen install, every CI lane, emulator and clean native builds. Promote all pins together on success or retain the current working set. Plan a supported successor before 30 April 2027 if migrating to 22. Validate Next.js 16 and React peers on the selected runtime before adding the first web portal.

### 3.2 Google Cloud topology

| Component | Architecture |
|---|---|
| Development | Existing synthetic-data-only `rmz-campus-dev` |
| Non-production | `rmz-campus-nonprod` |
| Production | `rmz-campus-prod` |
| Security and recovery | Separate RMZ-controlled projects for security evidence and protected backup copies, as proposed in section 17.1 |
| Primary region | Mumbai, `asia-south1` |
| Disaster recovery | Delhi, `asia-south2`, warm standby with no normal user traffic |
| Compute | Independent Cloud Run services with protected minimum capacity for critical journeys |
| Database | Two Mumbai Cloud SQL for PostgreSQL primaries, each with a synchronous standby in another zone and an asynchronous read replica in Delhi. Use private connectivity and separate service credentials. |
| Storage | India-region buckets for assets, authorised exports and map bundles. Keep Cloud SQL backups in a protected Delhi vault in the separate backup project. |
| Security | Cloud Armor, Secret Manager, KMS, narrowly scoped IAM |
| Deployment | Terraform modules, independent environment state and controlled promotion |
| Recovery | Cross-region database replication, redeployable infrastructure and rehearsed failover |

#### Starting database capacity and routing

The team selected this starting configuration on 15 December 2026. The 13 service-owned logical databases in section 4 share two Cloud SQL Enterprise instances. Each primary starts with **4 vCPUs, 16 GiB RAM and 256 GiB SSD**. Each standby and Delhi replica matches its primary. The two primaries together provide 8 vCPUs and 32 GiB RAM. Sharing infrastructure preserves separate database ownership, credentials and tenant controls.

- Mumbai serves 100% of normal application reads and writes. Public static assets can use the CDN. Keep Delhi deployable with minimal warm compute, asynchronous replicas and no ordinary application connections, live consumers or scheduled jobs. The Mumbai standbys provide failover only.
- All authoritative reads and writes use the active writer for that database. Offload heavy reports and exports to governed BigQuery views. Change regions only through the fenced procedure in section 21.4.
- Start at this capacity and increase it only when the tests in section 10.2 show a bottleneck. Keep Mumbai HA and Delhi recovery coverage as capacity changes.

**Planning estimate.** The [reconciled calculator](../outputs/01a27a6e-0764-7151-a16d-c10705eecae4/RMZ-Google-Cloud-Reconciled.xlsx) models **₹4,03,284 per month before GST**, or **₹4,63,776 with 15% contingency**. Round the monthly planning allowance to **₹4.65 lakh**. This includes the Phase 1 controls in section 25.1, two daily instance backups, Mumbai HA, Delhi recovery, Cloud Armor, CDN, development and staging. Section 23 gives the cost breakdown.

#### Important architecture findings

**Identity residency.** Firebase Authentication processes data exclusively in the United States according to [Google's Firebase privacy documentation](https://firebase.google.com/support/privacy). Production identity will therefore use the India-hosted identity service. Existing Firebase authentication experiments remain development evidence.

**Data residency.** Configure regional logging, backups, analytics, encryption keys and [Pub/Sub message storage policies](https://docs.cloud.google.com/pubsub/docs/resource-location-restriction). Validate the processing locations of edge services, push notifications, crash reporting and other external integrations before using real RMZ data.

**Disaster recovery.** Cross-region Cloud SQL replication is asynchronous. Recovery must account for replication lag and reconcile recent transactions. [Google's disaster recovery documentation](https://docs.cloud.google.com/sql/docs/postgres/intro-to-cloud-sql-disaster-recovery) confirms the potential for a non-zero recovery point.

These controls support RMZ’s privacy and availability objectives. Compliance and recovery performance require independent evidence.

---

## 4. Microservice and database design

Each row represents one independently deployable service and one exclusively owned logical database.

| # | Microservice | Principal database entities | PRD IDs | Milestone |
|---|---|---|---|---|
| 1 | `identity-and-tenancy` | Protected PII, users, tenants, campuses, grants, sessions, verification, consent, erasure records, shifts | 1–4, 42 | M1 |
| 2 | `notifications` | Templates, device bindings, messages, attempts, receipts | 37 | M1 |
| 3 | `access-and-safety` | Credentials, passes, entry records, incidents, patrols, broadcasts | 5, 30, 31 | M2 |
| 4 | `mobility` | Vehicles, parking sessions, bays, quotas, valet custody, EV reservations | 6–9 | M2 |
| 5 | `visitors-and-parcels` | Invitations, visit members, arrivals, courier approvals, parcels, collections | 10–12 | M2 |
| 6 | `food-ordering` | Outlets, menus, catalogue revisions, carts, orders, POS submissions | 13, 15 | M3 |
| 7 | `runner-delivery` | Delivery jobs, assignments, custody transfers, tracking, delivery proof | 14 | M3 |
| 8 | `payments-and-finance` | Payment intents, attempts, refunds, ledger entries, transfers, disputes, vouchers, rewards | 32–36 | M2–M4 |
| 9 | `content-and-community` | Listings, offers, campaigns, publications, galleries, surveys, ratings | 16–18, 28, 29, 41 | M3–M4 |
| 10 | `workplace-services` | Locations, routes, repairs, claims, conversations, tickets, timetables | 19, 22–25 | M4 |
| 11 | `bookings` | Resources, capacity, holds, reservations, cancellation records | 20, 21 | M4 |
| 12 | `events` | Organisers, events, registrations, tickets, admissions, commercial terms | 26, 27 | M4 |
| 13 | `reporting` | Event projections, report aggregates, checkpoints, export requests | 40 | M4 |

### 4.1 Mandatory database standards

All 13 services follow these database rules.

- Dedicated database credentials with denied cross-service access.
- Tenant row-level security and additional campus, outlet or organiser restrictions where required.
- Default-deny, transaction-scoped context on every tenant operation. Use the same database client for the entire transaction, including reads.
- Indexed opaque identifiers, timestamps and record versions.
- `outbox_events` for reliable event publication.
- `processed_events` for duplicate-safe event consumption.
- Durable idempotency records for externally retried commands.
- Audited administrative changes and forward-compatible migrations.
- Integer paise for INR amounts and UTC timestamps, with IST business calendars.

PostgreSQL constraints and transactions remain authoritative for inventory, financial records and exclusive state changes. Redis provides fast supporting state and short-lived coordination.

### 4.2 Connection pooling and access control

The `packages/db-core` transaction helper issues `BEGIN`, establishes the verified scope with parameterised `SELECT set_config('app.tenant_id', $1, true)` and equivalent campus, actor and resource settings, performs the work and ends with `COMMIT` or `ROLLBACK` before releasing the connection. This is the transaction-local form of [SET LOCAL](https://www.postgresql.org/docs/16/sql-set.html). Never interpolate values, set session-wide tenant state or run tenant queries through an unscoped pool. Workers, jobs and replay use the same helper. Bootstrap lookups use separately limited operations that cannot read unrestricted tenant records.

Enable and force [row-level security](https://www.postgresql.org/docs/16/ddl-rowsecurity.html) on scoped tables, with read and write policies. Require non-owner runtime roles without superuser or `BYPASSRLS`. Missing, invalid or empty scope must deny access. Validate resource ownership separately from request headers. Test two tenants reusing one physical connection after success, rollback, cancellation and a failed statement. Try a foreign insert and an update that changes the tenant. Audit narrowly authorised cross-tenant operations.

Set a connection ceiling per primary from measured limits. Reserve capacity for failover, administration and critical transactions. Enforce the combined pool budget across maximum instances, concurrent rollout revisions and jobs. Reject excess reporting work before it consumes operational capacity. Test grant checks, payments and last-slot booking during a large export and cache outage.

---

## 5. API, interface and interoperability plan

### 5.1 Shared API contract

All clients use the same generated, versioned TypeScript SDKs through the gateway. Section 16.1 assigns ownership of schemas, operations and shared hooks. The server validates every command and its permissions regardless of client-side checks.

| Contract | Standard |
|---|---|
| API prefix | `/api/v1/` |
| Authentication | Short-lived signed access tokens and revocable sessions |
| Tenant context | `x-tenant-id` |
| Campus context | `x-campus-id` |
| Traceability | `x-correlation-id` and distributed trace context |
| Mutation replay protection | `idempotency-key` |
| Pagination | Cursor-based |
| Errors | Stable error code, user-safe message, correlation ID and retry guidance |
| Concurrent modification | Expected record version |
| Event format | CloudEvents 1.0 with versioned payload schemas |

The server verifies all tenant, campus and permission contexts against trusted session and resource records.

#### Representative API coverage

| Domain | Representative operations |
|---|---|
| Identity | `POST /auth/otp/request`, `POST /auth/verify`, `POST /grants/{id}/revoke` |
| Tenant | `POST /tenants`, `POST /employees/import`, `POST /employees/{id}/offboard` |
| Access | `POST /passes/validate`, `POST /incidents`, `POST /patrols/checkpoints` |
| Visitors | `POST /visits`, `POST /visits/{id}/check-ins`, `POST /visits/{id}/checkout` |
| Mobility | `POST /parking/sessions`, `POST /parking/{id}/release`, `POST /ev/reservations` |
| Food | `GET /outlets/{id}/menu`, `POST /orders`, `GET /orders/{id}` |
| Delivery | `POST /deliveries/{id}/pickup`, `POST /deliveries/{id}/delivered` |
| Finance | `POST /payment-intents`, `POST /refunds`, `GET /reconciliation/exceptions` |
| Content | `GET /home`, `POST /publications`, `POST /publications/{id}/withdraw` |
| Workplace | `POST /requests`, `POST /claims`, `GET /routes` |
| Bookings | `POST /booking-holds`, `POST /bookings`, `POST /bookings/{id}/cancel` |
| Events | `POST /registrations`, `POST /tickets/validate` |
| Reporting | `GET /reports/{type}`, `POST /exports` |

Phase A will expand these into the complete OpenAPI specifications, including request and response schemas, errors, permissions and example payloads.

### 5.2 Event architecture

| Event family | Producer | Principal consumers |
|---|---|---|
| `identity.grant.revoked` | Identity | Access, Mobility, Bookings, Notifications |
| `identity.employee.offboarded` | Identity | All affected operational services |
| `visitor.arrival-confirmed` | Visitors | Notifications, Reporting |
| `parking.exit-authorised` | Mobility | Payments, Reporting |
| `payment.captured` | Payments | Finance ledger and funding reconciliation |
| `funding.confirmed` | Payments | Food, Mobility, Bookings, Events |
| `funding.reversed` | Payments | Food, Mobility, Bookings, Events, Reporting |
| `order.ready` | Food | Delivery, Notifications |
| `delivery.completed` | Delivery | Food, Payments, Reporting |
| `booking.confirmed` | Bookings | Payments, Notifications, Reporting |
| `ticket.admitted` | Events | Reporting |
| `incident.created` | Access and Safety | Notifications, operational monitoring |
| `content.withdrawn` | Content | Client cache invalidation, Reporting |
| `repair.closed` | Workplace | Notifications, Feedback |

Each event includes an event ID, entity ID and version, relevant scope, occurrence time, correlation ID, causation ID and schema version. For benefit-funded or mixed transactions, emit `funding.confirmed` once for the full obligation after verifying all parts, even if the cash balance is zero. Do not synthesise a capture. The receiving service rechecks eligibility and the hold at commitment. Reconcile and compensate any rejected commitment through the same business key.

The implementation will handle duplicate, delayed, missing and out-of-order events. Unresolved events enter monitored dead-letter queues with controlled replay.

Immediate permission revocation uses synchronous checks. Events drive cleanup, cache invalidation and reconciliation.

### 5.3 Identity, revocation and legacy access

1. Resolve one person across grants without matching unrelated people by name. Bind an opaque invitation or verified account to the correct tenant. Escalate ambiguous matches to site review. Never require an email or phone for a code-only invitation. Keep tenant HR integrations out of scope.
2. Verify admin MFA and scope. Distinguish terminating a single duty from ending employment. A role or shift change removes just that grant. One offboarding confirmation ends all access related to that employment, including future invites and visitor passes. Preserve unrelated valid assignments and the historical audit trail.
3. Commit the grant version increase, session denial, revocation record and outbox event together. Deny new operations from the old grant immediately after commit. Recheck the current version when a sensitive action executes. Bind jobs to the originating grant and revalidate before an irreversible effect. A previous approval does not authorise new work after revocation. Assign cleanup and reversals to narrowly scoped service identities so an offboarded person’s disabled account cannot block required refunds.
4. Apply the same denial to legacy ingress and readers through a shared policy check or a verified legacy disable operation. Require a working revocation path **before admitting a cohort**. Where the legacy app cannot consult the common check, disable the affected access in both systems and prove both denials before reporting completion. If either result is uncertain, block affected access through the tested control, alert Operations and keep the case open. If the old system offers no reliable means to deny ongoing access, keep the affected cohort outside the pilot until RMZ verifies a safe path. A delayed cleanup event cannot be the sole protection. See section 11.1 for outstanding obligations.
5. Use versioned grant keys in `api-edge-bff`, scoped to subject, campus, tenant, role and shift. Redis can reject a known stale version and cache non-sensitive data. A matching cache value alone cannot prove a grant is still valid. Confirm any permitted protected operation with Identity against the active PostgreSQL writer. A miss, stale entry or timeout goes directly to Identity. If authority is unavailable, deny the privileged action and provide the staffed alternative. Keep emergency contact options accessible.

Measure the proposed **under 2 ms p95** Redis lookup separately from database and end-to-end times. It is a performance goal. Test stale positive hits after commit, dropped invalidation, old tokens on another device, shift expiry, Redis failover, unavailable Identity and the unaffected second role. [Memorystore HA](https://docs.cloud.google.com/memorystore/docs/redis/high-availability-for-memorystore-for-redis) does not replace the authoritative record.

---

## 6. Critical transaction workflows

### 6.1 One campus pass, arrival, custody and emergency response

```mermaid
flowchart LR
    A[Invitation and policy snapshot] --> B{Successful authorised scan?}
    B -->|No| X[No arrival or alert]
    B -->|Yes| C{Qualifies for this visit?}
    C -->|No| H[Log passage only]
    C -->|Yes| D[Commit first arrival and one outbox record]
    D --> E[One host alert per guest visit]
    E --> F[Checkout ends entry immediately]
    F --> G[Outstanding services only]
```

**Arrival policy.** Store `arrival_confirmation_mode` by campus and visit type. Snapshot its version on each invitation member. `RECEPTION_REQUIRED` is the only enabled production policy for the initial rollout. A successful authorised reception check-in confirms arrival even without a prior gate scan. Parking, a gate scan, a lookup or a bypass alone cannot alert the host. Support `FIRST_SCAN` as a disabled option for a separately approved gate-only or direct-entry flow. In that mode the first successful, authorised check-in at a designated entry reader or reception qualifies. Ordinary parking, exit, denied and expired scans never qualify. Never change an issued visit retroactively or infer a policy switch during an outage.

**One effect.** Lock or atomically update the active visit member. In the same transaction insert a unique arrival and one outbox command keyed by visit, guest and host. Replays on other devices return the original result. Deduplicate notification attempts, use a stable provider key and reconcile ambiguous delivery before retrying or changing channel. Count the recorded alert separately from device delivery. Test simultaneous gate and desk scans, group members arriving independently, webhook replay and checkout racing a late scan. A checked-out or revoked credential cannot reopen a visit.

**Visitor link.** Use a revocable opaque credential exchanged for a scoped session, with no account creation. At checkout invalidate entry and issuance immediately. Permit only the named open order, outstanding parking payment, return or claim, with short-lived reauthorisation. Deny new orders, invitations, passes and unrelated records. Close each entitlement on fulfilment, settlement, revocation or expiry and test a copied link on another browser.

**Pass and parcels.** Link rotating QR, NFC and compatible Apple and Google Wallet representations to one person and the same active campus entitlement. Verify parking without FASTag, entry at an installed gate and turnstile, and one visible app entry per physical passage. Record cab or courier pre-approval, time and scope. At the gate or desk, staff log the parcel and notify the employee. Require explicit employee approval before release. The pickup code proves collection separately. Validate intended recipient, location, expiry and custody atomically. Reject unapproved pickup and concurrent second collection.

**Safety.** Both the Employee app and Visitor Web create an SOS in one tap without a location-permission prerequisite. Send last reliable location with timestamp and source when available. Offer an immediate landmark or floor fallback and a verified staffed contact if delivery is uncertain. Track acknowledgement, assignment, escalation, response and closure in the supervisor view. Test absent location, absent push, off-duty staff and unanswered incidents. Show gate exceptions, guard duties, patrol checkpoints and response times. Exercise a controlled campus-wide drill across active visitors, pilot and legacy groups, including failures, without reaching other campuses. See section 22.

### 6.2 Parking and payment recovery

```mermaid
flowchart TD
    A[Vehicle exit requested] --> B[Calculate fee and identify payer]
    B --> C[Apply eligible benefit and resolve one payment reference]
    C --> D{Payment outcome}
    D -->|Verified funded or zero due| E[Close settled session]
    D -->|Pending| F[Authorised staff release]
    F --> G[Reconcile original attempt]
    G -->|Successful| E
    G -->|Confirmed unpaid| H[Send payment request]
    D -->|Confirmed unpaid after release| H
    H -->|Paid| E
    H -->|Unresolved| I[Finance exception queue]
```

For employee parking and valet, calculate and collect the fee automatically through one agreed payer. The invited visitor pays from the pass link or the host company pays under the recorded terms. When no fee remains, issue a zero-balance receipt. Use one parking-session obligation across FASTag, Razorpay and host billing. Verify the prior attempt before any retry. For a confirmed failure before release, offer an authorised method against that obligation or route to staffed review. Never reuse a pending authorisation as proof of payment.

The system records vehicle release separately from financial settlement. Pending payments remain under reconciliation without initiating a second debit.

The valet confirms the vehicle and bay, sends a PIN to the owner, accepts an advance request and releases the car only after validation. A wrong PIN keeps custody open. Test a single fee after repeated return requests. Match each EV booking to the provider session, meter, payment and receipt, including interruption and final-slot contention.

### 6.3 Food ordering and POS recovery

```mermaid
flowchart TD
    A[Recheck menu, price and stock] --> B[Reserve benefits and price order]
    B -->|Balance due| C[Verify one payment]
    B -->|Zero due| Z[Confirm benefit funding]
    C --> D[Submit original funded order to POS]
    Z --> D
    D --> E{POS outcome}
    E -->|Accepted| F[Preparing]
    E -->|No reply| G[Pending POS]
    G --> H[Look up original order]
    H -->|Confirmed accepted| F
    H -->|Safe retry| D
    H -->|Limit reached| I[Finance and Operations review]
    E -->|Rejected| J[Reverse cash and benefits once]
    F --> K{Ready · original fulfilment mode}
    K -->|Pickup| L[Issue one collection code]
    L --> O[Validate code and collect once]
    K -->|Desk delivery| M[Create one runner job]
    M --> N[Runner delivered]
```

**Guest checkout.** The outlet QR identifies a campus and outlet only. Establish eligibility from the active visit session. If a new browser opens, provide a one-time handoff from the existing invitation, without registration or a personal identifier in the outlet QR. Deny an expired, closed or wrong-campus visit. Show the same live prices and availability as the Employee app. Complete payment on that web journey using UPI, card or another supported method. Validate any payment return on the server and show live POS progress. Never accept payment at the counter.

**Fulfilment.** Store one immutable fulfilment mode per submitted order. For pickup, bind the expiring code to the order and outlet. Display it to the employee or send it to the invited guest by SMS or WhatsApp. Confirm one atomic redemption, including simultaneous attempts, with no runner job. A desk order can create exactly one runner job and no pickup code. Test visitor checkout between payment and collection. The outstanding pickup remains accessible while entry is disabled.

The three recovery paths are mandatory.

| Outcome | Required behaviour |
|---|---|
| POS does not respond | Look up the original order. Retry with the same identifier only when the POS prevents duplicates. Keep the funding record pending fulfilment. |
| POS explicitly rejects | Reverse the captured portion once, restore benefits once, exclude payout and prevent a late success reopening the order. |
| Status remains unresolved | Route financial and order history to manual review, notify the customer and audit the resolution. |

A timeout alone cannot trigger another charge, premature refund or pickup code. For a partly or fully benefit-funded order, keep the benefit tied to this order until a definitive response or documented resolution.

### 6.4 Runner delivery

- Automatically create one job for a funded desk order when the POS reports readiness. A free order has a verified funding record.
- Enforce one active pickup and destination per runner, including concurrent claims. Show the agreed tower, floor and desk only to the assigned runner.
- Show the employee live delivery progress.
- Require explicit custody transfer after pickup if a runner changes.
- Record completion through one **Delivered** tap.
- Store the order, runner and completion time exactly once.
- Keep failed handovers open with a reason.

No employee PIN, signature, photograph or QR verification is required for delivery.

### 6.5 Financial reconciliation

Maintain an append-only financial ledger with balanced entries and stable payment, order, refund, transfer and settlement references.

**Per-payment split.** Finance versions the effective commercial terms by outlet or organiser. Snapshot the applicable version at sale. Reconcile gross price to eligible discounts, verified benefit funding and money collected. Account separately for each partner payable, RMZ’s retained share, agreed fees and taxes, reversals and refund liability. The sum of ledger debits and credits must balance in integer paise, with a deterministic rounding rule. Confirm whether each discount is partner-funded or reimbursable before calculating the split. Never count the same voucher as both a price reduction and a collection.

Release verified funds automatically when contractually due, including post-event terms when applicable. For a dispute allocate only the contested portion to a hold. If a provider cannot split an existing transfer, issue independent verified and disputed instructions before transfer or require an approved settlement alternative. Do not claim partial-release support until RMZ’s provider configuration proves it. Reconcile the Finance view against payer, partner, gateway and bank references, with scoped outlet and organiser views. Test partial refunds after payout, delayed settlement, duplicate callbacks and reversals. Retain settlement date, age, evidence, owner and next action for each carry-forward.

| Financial condition | Treatment |
|---|---|
| Verified payment | Post and reconcile |
| Confirmed POS rejection | Refund once and exclude payout |
| Documented unpaid balance | Carry forward automatically |
| Pending gateway transaction | Carry forward with evidence and ageing |
| Unexplained discrepancy | Block daily closure |
| Partner dispute | Hold the disputed amount |
| Verified partner balance | Release independently |
| Correction | Record a linked reversal or adjustment |

The existing [Razorpay adapter](../services/partners/razorpay/README.md) supports a narrower transfer and refund model. It must be extended for partial releases and subsequent adjustments.

[Razorpay Route](https://razorpay.com/docs/api/payments/route/modify-settlement-hold) provides transfer settlement controls. The proposed partial-dispute behaviour requires verification against RMZ's account configuration and actual provider capabilities.

### 6.6 Resource reservations and ticket admission

**Funding rule for food, parking, bookings and events.** Price on the server. Reserve each eligible benefit using a unique redemption record and enforce person, tenant, usage count, expiry, schedule and resource restrictions. A benefit is consumed only once at fulfilment commitment. A retry refers to the same operation. Do not reopen an expired voucher on reversal. Record an equivalent correction for Finance where the entitlement cannot be restored.

| Situation | Decision and observable result |
|---|---|
| Free use or zero balance | Verify benefit or zero-price eligibility. Record the funding source and a zero cash receipt. Do not create a gateway charge. |
| Partial discount | Reserve the discount, collect only the remaining amount and reconcile both components. For a ₹200 order with 20% off, the gateway amount is ₹160. |
| Decline or abandonment | Show the accurate status, keep an uncertain attempt under reconciliation and release stock or benefits on definitive failure or expiry. Use one obligation for any safe retry. |
| Refund, POS rejection or cancellation | Reverse only captured cash that is due back and reinstate eligible benefits once. Reverse earned points and restore spent points under the effective rules. |
| Late capture | A hold that has expired stays expired, even if the resource is free again. Reverse the late amount once, record the reason and offer a new booking. Never silently recreate a reservation or reuse a restored benefit. |

For courts, rooms, classes, lockers, EV slots and other limited inventory, acquire a time-bounded hold atomically after checking eligibility, capacity, tenant quota and legacy allocations. At confirmation, recheck authority, funding, hold ownership and expiry against server time in the committing transaction. Concurrent expiry and confirmation produce one terminal outcome. A revoked grant, lost inventory or failed commitment leads to the appropriate release or recovery instruction. Use durable commands and compensating actions across services. Reconcile uncertain outcomes before issuing another debit or refund.

Bind one event entitlement to the registered person and event. Resolve it from the existing campus pass or its accessible event representation under RMZ’s approved design. Check registration, event, door, admission window and refund or cancellation status. One atomic transition admits the holder, with a duplicate response for competing scanners. Test unregistered, wrong-event and refunded passes as well as simultaneous valid scans. Trace a paid ticket from sale to the organiser’s terms, refund status and one correct settlement.

Offline devices cannot independently confirm a globally exclusive reservation or admission. Pending actions require authoritative verification.

---

## 7. Application and UI/UX plan

### 7.1 Six mobile applications

| Application | Principal screens and journeys |
|---|---|
| **Employee** | Sign-in, onboarding, smart home, campus pass, parking, valet, EV, invitations, parcels, food, checkout, delivery tracking, bookings, directions, help, events, community, rewards and SOS |
| **Security** | Shift start, entry verification, guest records, cab and courier checks, parcels, patrols, SOS response, incidents and emergency alerts |
| **Parking & Valet** | Bay availability, tenant quotas, entry and exit, payment exceptions, valet custody, retrieval requests, PIN return and EV operations |
| **Delivery Runner** | Assignment queue, pickup, navigation, delivery progress, handover, completion and failed delivery |
| **Facilities** | Assigned jobs, location, progress, repair evidence, completion and feedback |
| **Front Office** | Visitor scanning, reception, parcels, claims, lobby operations, bookings, help desk, repair assignment, events and shift handover |

Each Expo application receives its own iOS and Android identity, release pipeline, permission configuration and store submission. Section 16 covers the shared packages and device tests for all six apps.

### 7.2 Four web applications

| Application | Principal workspaces |
|---|---|
| **RMZ Portal** | Site administration, marketing, finance, reception, lobby management and supervisor incident monitoring |
| **Tenant Portal** | Employee lifecycle, bulk onboarding, visitor approvals, bay allocation, benefits, requests and reports |
| **Partner Portal** | Scoped outlet orders, offers, sales, ratings, daily payouts, organiser events, bookings, effective commercial terms, live ticket sales, scanning and settlement reports |
| **Visitor Web** | No-signup invitation, consent, pass, indoor directions, parking, valet, outlet QR, live menu, payment, pickup, assistance, one-tap SOS, emergency alerts and lost-item claims |

Outlet staff retain their existing POS fulfilment workflow. The Partner Portal provides visibility and authorised management functions.

### 7.3 Shared design system

The active reference is the **Redesign employee app** study. Its [27 boards and 81 screens](assurance/EMPLOYEE_DESIGN.md) cover feature details as well as the home page. Use the [shared theme](../packages/design-tokens/src/campus_theme.ts) and [component guide](../specs/ui/design-system/README.md) for the warm background, deep green typography, campus photography and restrained accent. Today, Campus, Activity and Me organise the customer journeys. Preserve duty-specific navigation and permissions on operational and web surfaces. The design remains open to revision and RMZ approval.

The following requirements apply across the screen inventory.

- Default, loading, empty, success, error, denied and offline states.
- Retry handling and duplicate-action prevention.
- Phone, tablet and desktop layouts appropriate to the application.
- Portrait and landscape support on shared tablets.
- Accessible typography, focus handling, screen-reader labels and touch targets.
- Role-sensitive navigation and feature availability.
- Analytics identifiers and configuration-driven presentation.

RMZ retains final design approval. Use the 24 tasks in section 24.2 to compare iterations. For acceptance, record the chosen revision, reviewer and device evidence for each affected screen and state. Demonstrate a layout or flow change within the supported configuration options in hours, with validation, staged activation and rollback. New components, navigation patterns or native capabilities can require implementation and a new build. Configuration cannot expand server permissions or bypass native app review.

#### Design iterations and implementation boundaries

The team may replace the entire design system, including branding, typography, iconography, visual materials, controls, motion, haptics, layouts and navigation. Evaluate alternatives against the same tasks and synthetic data so differences in usability are visible. The Employee, operational and web products can use different layouts for the same capability.

| Area | What can change | What must hold across designs |
|---|---|---|
| Visual language | Replace Liquid Glass with an opaque, minimal or entirely different treatment. | Define reusable values in [design-tokens](../packages/design-tokens/src/index.ts). Refer to their purpose, such as primary action or critical message, so screens can change appearance together. Keep palette literals out of views. |
| Components | Replace buttons, cards, sheets and even the component library. | Expose actions and state through shared mobile and web components. Keep screen-reader names, focus, text scaling, contrast, disabled states and safe tap handling. |
| Interaction | Change or remove animation, gestures, visual effects and haptics. | Keep actions understandable without those effects. Respect reduced motion and transparency, offer accessible alternatives and verify responsiveness on devices. |
| Navigation and layout | Rearrange tabs, change screen order or replace a sheet with a page. | Preserve task outcomes, quick pass access, one-tap SOS, permission checks, safe back navigation, deep links and analytics coverage. |
| Data and actions | Recompose screens using the same authenticated queries and commands. | Keep domain rules, transaction ownership, session isolation and retry protection independent of views. Review any change to required data, permissions or business steps with the service owner. |

**While exploring.** Keep candidate designs independently previewable using the same fixtures and view state. Keep feature code free of assumptions about glass, shadows, spring presets or a particular tab layout. The current prototype’s [glass and spring values](../packages/design-tokens/src/glass_tokens.ts) describe that iteration only. There is no requirement to ship multiple themes.

**When selecting a design.** Update the affected tokens, components, layouts, screenshots and appearance-specific assertions together. Run the [Employee journeys](../tests/mobile/employee/flows.ts) against the chosen design. A new pass page, for example, can replace the old modal and blur assertions while still checking pass visibility, rotation, expiry, focus return and denial after sign-out. Retain equivalent coverage for accessibility, session isolation, critical actions and device performance. Section 10 distinguishes these checks from visual comparisons.

### 7.4 Shift handover

| Work category | Behaviour |
|---|---|
| Server-confirmed submissions | Persist with original attribution. Transfer the work reference and current status. |
| Submitted, result unknown | Keep a durable operation reference or a staffed reconciliation item until a definitive response. Never silently drop or blindly resubmit it. |
| Explicitly saved drafts | Transfer a server-confirmed version to the correct queue. An unacknowledged save shows as pending and follows the same recovery rule. |
| Unsaved forms | Cleared at handover |
| Routine work | Claimed by eligible incoming staff |
| Physical custody | Explicitly accepted by the incoming operator |
| Sensitive tasks | Audited reassignment and acceptance |
| Previous session and operator cache | Erase tokens, secrets, personal cache, navigation state and unsaved input. Isolate pending operation references from all user storage. |
| Previous operator notifications | Suppress previews immediately, remove delivered notifications where supported, revoke the device binding and reject late pushes and stale deep links. |

An operator's role, active shift and resource scope are checked again when work resumes.

**Shared session contract.** Every operational Expo app calls the single `useShiftSession()` from `@rmz/mobile-auth-session` directly in its root layout. Apply the same boundary to idle lock, expired duty, explicit sign-out and reassignment. The hook and its tests are M1 deliverables. The current Employee demo does not establish shared-tablet support.

1. Synchronously lock and cover the protected view, invalidate the session generation and block new actions. Cancel outstanding requests, stop polling and subscriptions and reject late responses, cached navigation and push callbacks from the old generation.
2. Clear query and mutation state, Zustand stores, unsaved forms, navigation stacks and operator storage. Await SQLite and SecureStore cleanup and notification removal before another operator can enter. If a step fails, keep the device locked and expose a recoverable support state. Keep only the separately protected references described below.
3. Revoke the old session and push binding on the server. If offline, persist a non-secret revocation reference for retry and suppress the old binding locally. Show remote cleanup as pending. On reconnect reconcile revocation, require fresh sign-in, check assignment and initialise new scoped stores before consuming notifications or resuming work. Never transfer identity along with custody.

**Lost-acknowledgement rule.** Before sending an eligible mutation, persist a device-scoped encrypted journal entry with an opaque operation ID, resource reference, original actor reference, scope, creation time, expiry and status. The device key is separate from operator secrets and access is limited to the reconciliation process. Keep credentials, pass images, contact details, form bodies and unsaved drafts out. The journal conveys no authority. If storage is unavailable, show that the submission cannot be confirmed and open the staffed exception process.

After operator change or restart, a newly authenticated eligible operator checks the status by operation ID. If committed, display the scoped result without a second effect. If missing, require fresh validation or a new scan against the original business key. Only safe server-held commands can be replayed under fresh authority. For ambiguous state or an expired reference, open a visible exception and preserve attribution. Remove the reference after acknowledgement or audited transfer to a durable case. Never replay an outgoing employee’s credentials.

Test disconnection before receipt and after commit but before reply. Switch staff, restart and reconnect in both cases. Verify no silent loss, no disclosure, one eligible result or a visible unresolved item and at most one arrival alert. Repeat with a parcel, an accepted draft, an unsaved form and an incoming operator without scope.

---

## 8. Third-party integration plan

Every integration will contain a typed interface, live provider adapter, deterministic simulator, contract tests, failure scenarios and operational documentation.

| Integration | Live functionality | Mandatory simulation scenarios |
|---|---|---|
| Razorpay | RMZ account, UPI, cards, Route, refunds, settlements, meal cards, paid app and visitor web flows | Duplicate callbacks, uncertain capture, decline, partial dispute, delayed settlement and failed payout |
| Access control | Rotating QR, NFC, Wallet, guest, cab and delivery passes on installed readers, return events to the app | Expiry, revocation, repeat scan, reader outage and event replay |
| Parking operator | ANPR, FASTag, campus pass, occupancy, tenant allocation and valet custody | Plate failure, duplicate exit, quota conflict and uncertain payment |
| Outlet POS | Each agreed vendor and version, live menu, stock, prices, order and status | Stale price, lost response, rejection, late success, duplicate readiness |
| SMS gateway | OTP, passes, alerts and applicable pickup codes from RMZ’s registered sender | Expired OTP, delayed receipt, rejected template |
| Email service | Welcome, OTP, verification, passes and receipts from RMZ’s domain | Bounce, duplicate dispatch, temporary failure |
| FCM/APNs | Push to all six apps across iOS and Android | Token expiry, shift change, stale deep link, delayed delivery |
| WhatsApp BSP | RMZ-selected provider, approved invitations, updates, passes and pickup codes | Template rejection, ambiguous acknowledgement, replay |
| EV operator | Availability, booking, payment, metering and settlement at equipped campuses | Concurrent reservation, interrupted session, stale status and reconciliation |
| Indoor maps | Trial employee and guest-web routes across buildings and floors, then recommend a provider to RMZ | Closed route, inaccessible path, restricted room, denied location and missing floor |

### Simulator standards

- Repeatable scenarios with seeded synthetic data and controllable time.
- Configurable delays, failures, duplicate and reordered events.
- Identical business interfaces for simulator and live adapters.
- Restricted simulator administration in development and testing environments.
- Production configuration protected against accidental simulation.
- Separate evidence for simulated, sandbox and live results.

**POS scope.** Reconcile the RMZ outlet inventory to one row per outlet, vendor, interface version and location. Record commercial scope, access date, status lookup and cancellation rules, owner, sandbox result, live test and retest. Every distinct system identified before commercial sign-off stays in scope even if credentials arrive late. Reuse an existing interface where possible. Escalate a newly discovered interface for written scope and pricing resolution. Do not mark complete while any required outlet lacks a working integration. The outlet keeps its POS and its reports.

**Connector replacement test.** Keep provider-specific code behind Payment and a stable checkout contract. Expose a provider-neutral hosted or redirect flow and typed capability discovery. Exercise a replacement gateway and an added meal-card provider using only their adapters and configuration. Reuse released app binaries, the web build and all other service images. Verify refunds, signed callbacks, payout matching, replay and rollback. A mandatory new native SDK would fail this test and requires a different integration path before acceptance. Test the future wallet interface with fixtures only.

For every provider, record the account, version or hardware, campus, incident contact, retry rules, reconciliation and evidence. Agree access-control and parking providers and map trial dates at kickoff. Own escalations until recovery and verification.

Approved simulations can support milestone acceptance under the proposed commercial terms. Record RMZ's written approval of each scenario, trigger, expected outcome and live retest owner. Live partner verification remains necessary for production acceptance. Apply the data-flow register in section 18 to every live integration.

---

## 9. Milestone implementation schedule

Development streams overlap where contracts permit. The master plan targets completion of M4 builds in week 10, later than the indicative month-two feature target on PRD page 15. Protect the release window by agreeing the kickoff date, three-month deadline, holidays, named reviewers and partner dates up front. Review the schedule weekly. Record any remaining delay after resequencing work and reforecast the pilot. Do not compress security, migration or store checks to meet a calendar date.

Request RMZ-approved designs for M1 at kickoff, M2 by the start of week 2, M3 by week 4 and M4 by week 6. If visual exploration continues, progress the service contracts, fixtures, reusable actions and behaviour tests. Mark visual acceptance pending for affected screens and track any schedule impact. For each milestone, attach the section 24 rows, approved screen revisions, working builds, test data, device matrix, negative tests, agreed peak results, separate stress report, defects and simulated versus live results. Review targets below are proposed.

| Milestone | Delivery target | Capabilities | Review target |
|---|---|---:|---|
| M1 | End of week 3 | 6 | Week 4 |
| M2 | End of week 5 | 10 | Week 6 |
| M3 | End of week 8 | 10 | Week 9 |
| M4 | End of week 10 | 14 | Week 11 |
| **Total** | | **40** | |

### M1 — Foundation, tenancy and identity

**Weeks 1–3**

#### Deliverables

- pnpm and Turborepo workspace, shared TypeScript contracts, query hooks and automated checks for generated files and duplicated operations.
- Produce independent Expo SDK 58 development builds. Use the Employee prototype to exercise the pass, café status and accessibility across candidate layouts. Start the section 16 hardware checks and shared-device tests.
- PII register, purpose and consent rules, masked views, regional key management and four logging streams.
- SOC 2 and ISO 27001 evidence register, automated backups, first isolated restore and cost alerts.
- Terraform foundation and environment configuration. Apply Organization Policy and review permissions with IAM Policy Simulator. Use Privileged Access Manager for temporary recovery access during the isolated restore exercise. Keep the evidence in section 25.1.
- API gateway, identity and notifications services.
- Tenant creation, first administrator appointment, one account per person and four paths for onboarding employees.
- OTP and non-PII code authentication.
- Three verification levels, administrator MFA and consent workflows.
- Immediate role-specific revocation.
- Shift handover and tablet session isolation.
- Runnable initial builds for all ten applications.
- Four messaging connectors and simulators.
- Analytics instrumentation and initial migration mapping.

#### First end-to-end acceptance journey

An RMZ administrator registers the first tenant and appoints its administrator. Exercise a no-PII code, individual entry, bulk upload and company-domain self-signup with exceptions, duplicates and three verification levels. Check consent review, change and withdrawal for employees and guests. Configure a second tenant and a second campus with different permission rules without code.

Deny cross-scope access, including cached records on the same device. Confirm one-step employee departure and separate single-duty revocation. Test the legacy denial contract with fixtures in M1 and repeat against the actual systems at cutover. Repeat the cross-domain cleanup as dependent services become available.

#### Exit criteria

- All six Expo apps build for both mobile platforms and all four Next.js clients run against the same versioned API contracts.
- Show one schema change reaching the gateway, mobile app and portal with no handwritten duplicate. Pass shared hook, cache isolation and compatibility tests.
- Demonstrate a protected audit event, a traceable erasure request, budget alert routing and a first isolated restore with synthetic data.
- Tenant isolation and role revocation tests pass.
- Shared-device handover leaves no previous session data.
- Notification dispatch and session cutoff are verified.

- Pass the query isolation and shift handover contracts in sections 7.4 and 16.1. Demonstrate immediate locking, cleanup failure, delayed push, offline recovery and an unrelated operator denied access to pending work.
- Keep the Employee behaviour and accessibility checks passing while replacing fixtures. Verify visual details against the chosen revision. Attach release-specific hardware evidence separately from local CI output.
- M1 coverage, peak and stress reports are available.

**Evidence due** — Section 24.1 IDs 1–4, 37 and 42. Cover both handover failure points in section 7.4, connection reuse in section 4.2, protected service checks without Redis and both analytics destinations with test events.

---

### M2 — Access, mobility, visitors and safety

**Weeks 2–5**

#### Deliverables

- Unified campus passes and credential integrations.
- Individual and group visitor workflows.
- Reception check-in and host notifications.
- Cabs, couriers and parcel custody.
- Self-parking, fixed and flexible allocations.
- Valet request, custody and PIN return.
- EV discovery, reservation, metering and billing.
- Guest and employee SOS, patrols and emergency broadcasts.
- Campus continuity procedures, redundant connectivity checks, staged regional failover and emergency handover drills.
- Initial Payments service functionality for mobility.
- Authorised exit exceptions and outstanding-payment tracking.

#### Acceptance journeys

1. Scan a visitor at the gate and twice at reception. Verify one arrival and one host alert.
2. Revoke one role while preserving the operator's other authorised duties.
3. Release a visitor vehicle during uncertain payment. Replay the payment confirmation and verify one charge.
4. Race two customers for one EV slot.
5. Transfer parcel custody across shifts and verify one collection.
6. Initiate employee and guest SOS in one tap, track guard response and supervisor oversight and exercise a controlled campus-wide drill including legacy users and active guests.
7. Demonstrate one pass at parking, gate and turnstile, visible app events, scoped cab and courier approvals, and separate parcel approval and collection.
8. Prove the production reception-only default and a separately enabled gate-only test fixture. Exercise concurrent scans, partial group arrivals, revoked invitations and limited post-checkout access.

#### Exit criteria

- Gate decision p95 at or below 300 ms under agreed load.
- Duplicate entry, collection, payment and booking tests pass.
- Payment outcomes remain traceable for M3.
- Live equipment dependencies and outstanding simulator scenarios are documented.
- Demonstrate that a network interruption, shift change or replica lag cannot restore a revoked pass or generate a second host alert. Record observed failover times and emergency fallback results.

**Evidence due** — Section 24.1 IDs 5–12, 30 and 31. Repeat the M1 privacy fixture on the implemented visitor service. Verify automatic parking and valet payment, a successful EV settlement and benefit-aware mobility pricing with the M3 payments contract.

---

### M3 — Commerce, delivery, payments and finance

**Weeks 4–8**

#### Deliverables

- Live menus and outlet catalogue synchronization.
- Employee and guest online-only ordering with prepaid or verified zero-balance checkout.
- POS submission and recovery.
- Runner assignments and live tracking.
- Single-tap delivery proof.
- Retail listings, offers and paid placements.
- Razorpay payment, refund and split settlement flows.
- Vouchers, employer meal cards and loyalty ledger.
- Daily reconciliation, financial exceptions and partial payout holds.
- Financial audit evidence, recovery after a lost acknowledgement and reconciliation of restored orders against payment and POS records.
- Finance and Partner Portal operational workflows.

#### Acceptance journeys

1. Complete a desk order from menu selection through delivery and settlement.
2. Simulate a POS timeout after payment and recover the original order.
3. Reject an order, issue one refund and replay a late POS success.
4. Repeat the runner's Delivered action and verify one proof record.
5. Carry documented outstanding balances into the next day.
6. Hold ₹500 of a ₹35,200 payout and release ₹34,700.
7. Continue gate operations during peak food ordering.
8. Exercise both employee and no-signup guest pickup, plus a separate desk order. Verify no counter payment, code reuse or double fulfilment.
9. Reconcile a free redemption, partial discount, declined meal card, loyalty refund, outlet split and RMZ’s retained amount. Swap the payment connector using unchanged released clients and other services.

#### Exit criteria

- No duplicate charges, refunds, runner jobs or payouts.
- Confirmed rejection remains terminal. Reverse the cash and benefit components that were actually used.
- Finance can reconcile and investigate every transaction.
- Unexplained discrepancies block closure.
- Verified partner balances remain independently releasable.
- Rehearse payment recovery across a restore and prove one collection, refund or payout per approved instruction. Retain provider reconciliation and exception evidence.

**Evidence due** — Section 24.1 IDs 13–17 and 32–36. Produce the POS inventory, split and reversal ledger, carry-forward report and outstanding live checks by outlet and version.

---

### M4 — Workplace, bookings, events and reporting

**Weeks 6–10**

#### Deliverables

- Context-aware employee home screen.
- Indoor wayfinding and approved campus maps.
- Amenity and wellness bookings.
- Repair requests, lost and found, help desk and shuttle schedules.
- Free and paid events.
- Organiser settlement and reporting isolation.
- Multi-door ticket admission.
- Community content, surveys, galleries and feedback.
- Content preview, scheduling, revision and withdrawal.
- BigQuery reporting and real-time RMZ analytics delivery. Verify tenant row policies and dynamic column masking on queries and exports before granting report access.
- Migration rehearsal, operational readiness and handover documentation.
- Full regional recovery and return exercise, tenant restoration, independent penetration assessment, remediation and the SOC 2 and ISO 27001 evidence package.
- Budget reforecast using peak traffic, restoration, log volumes, cache hit rates, subscription bytes, replay, SQL lag and measured provider costs.

#### Acceptance journeys

1. Race concurrent users for the final available booking.
2. Reverse a late payment after expiry with inventory still free, reallocated or forbidden after revocation. Verify a restored voucher is not consumed twice.
3. Scan one paid event ticket simultaneously at two doors.
4. Assign a repair through Front Office, complete it in Facilities and confirm closure to the requester.
5. Withdraw targeted content without affecting unrelated tenants.
6. Match every screen and key action to both RMZ destinations and test portal reports, exports and cross-scope denials.
7. Complete the entire visitor journey from invitation through checkout and payment.

#### Exit criteria

- All 40 capabilities have passing acceptance evidence.
- All 15 personas are covered.
- All ten applications and ten integration categories are represented.
- Approved peak tests and separate 1.5× stress tests are complete.
- Migration, failover and rollback rehearsals are documented.
- Remaining live launch dependencies have accountable owners.
- Report measured RTO and RPO against section 21.3, restore integrity and campus continuity outcomes. Record residual risks and retests. Require the independent security clearance and production checks in sections 10 and 15 before live traffic.

**Evidence due** — Section 24.1 IDs 18–29, 40 and 41. Repeat the other milestones under combined load, cover every walkthrough task, reconcile the organiser’s sale through settlement and exercise the legacy rollback with delayed payments.

---

## 10. Engineering quality and performance

### 10.1 Automated quality gates

| Quality gate | Required result |
|---|---|
| Requirements traceability | Each section 24 capability, walkthrough task, persona and integration links to test evidence and an accountable owner. No unresolved critical omissions. |
| Line coverage | At least 80% per service, application and connector |
| Critical journeys | 100% passing |
| Tenant isolation | Forbidden access or zero unauthorised rows |
| API compatibility | Existing supported clients continue to work |
| Payment retries | No duplicated financial effect |
| Concurrency | No duplicate confirmed allocation or admission |
| Infrastructure | Terraform formatting, validation and reviewed plans |
| Shared TypeScript | One source per contract and common hook, reproducible clients, device tests and older-client compatibility |
| Privacy and audit | Verified isolation, no secrets or raw PII in logs, traceable administrator actions and erasure tests |
| Resilience | Isolated restore evidence, regional recovery measurements and campus continuity exercise |
| Security | Dependency, secret and source checks |
| Production clearance | Independent assessment and verified correction of critical and high findings |
| Critical paths | No placeholder implementations |

**Enforcement.** Protect the merge branch. Require type checks, lint, generated contract and schema checks, tests, coverage, scans and independent human review on every change, including agent output. Require recorded RMZ approval before merging critical changes. Verify the gate by submitting a deliberately failing test in an isolated test repository. Include all production source files, including unexecuted ones, and document justified generated-code exclusions. Never average a weak component into a passing repository total.

**Coverage target.** Use Vitest for services, gateway, web apps, shared non-native packages and connectors. Use Jest with the Expo preset and React Native Testing Library for the six apps and native UI packages. Publish separate results with at least 80% line coverage per component and 100% critical-journey success. Preserve the current permission-restricted tests and the two isolation contract suites. Keep test discovery separate to avoid duplicate collection.

**Current verification path.** Follow [the CI runbook](CI.md) and the [Cloud Build configuration](../cloudbuild.yaml). Capture the source revision or fingerprint, effective pins, result and any missing gates.

| Stage | Required command and evidence |
|---|---|
| Development | `pnpm check` runs policy checks and their regression tests, strict type checks, lint and mobile unit tests. Review indirect imports, duplicate business logic and generated output separately. |
| Device-independent verification | `pnpm ci:software` checks software with disposable PostgreSQL 16 clusters, synthetic providers and isolated builds. Record missing devices separately. This command cannot clear integration or promotion. |
| Integration | `pnpm ci:verify` adds restricted service tests, all thirteen SQL exercises, cross-service restart and recovery tests, coverage, service packaging, portal builds, Expo dependency checks and Doctor, isolated native project generation, exports, bundled assets and Employee browser journeys and presentation checks for the active design. Native or operational changes require the corresponding trusted development-device evidence. |
| Promotion | `pnpm ci:release` requires matching physical release reports and the verification suite. Validate report provenance, actual device traces and installed binaries independently. Missing reports block release. |

These commands describe the current repository. Extend them to cover each new package, portal, service and connector as it lands. A successful local run alone cannot prove the planned coverage threshold, live partner acceptance, protected branch rules or a remote trigger. The release owner must verify the protected Cloud Build status and reviewer rules in RMZ’s repository before relying on them.

### 10.2 Performance testing

| Workflow | p95 target |
|---|---:|
| Gate entry decision | ≤300 ms |
| Routine reads | ≤500 ms |
| Order submission | ≤1,000 ms |
| Booking submission | ≤1,000 ms |

The k6 suites will use a synthetic population of 200,000 records.

Before development, agree and version the workload mix, per-journey peak concurrency and requests per second, environment, burst and soak duration, error limit, latency boundaries and test data. The population alone cannot establish throughput. The agreed peak governs milestone acceptance. Run 1.5× at the same mix as a separate stress test and record recovery and capacity limits. Include the extra polling requests, analytics volume and contention from real client behaviour.

Performance tests cover the following scenarios throughout delivery.

- Morning sign-in and entry rush.
- Concurrent gate and reception scans.
- Bulk tenant onboarding.
- Lunch ordering and payment bursts.
- Notification backlogs and provider recovery.
- Last-slot booking contention.
- Event admission across multiple doors.
- Reporting load during operational peaks.
- Sustained operation, recovery and 1.5× stress.

Exercise all 13 logical databases on starting hardware. Record end-to-end and internal p95, errors, throughput, CPU, memory, query plans, connection saturation, disk latency and replica lag. Repeat during a Mumbai zonal failover, cache bypass, a backup, a heavy BigQuery export and an isolated Delhi promotion rehearsal. Verify no normal user requests reach Delhi, no stale grant authorises access and no duplicate payment or booking occurs. Include actual data loss, downtime, maximum queue age and time to recover. Verify each service’s isolated restore.

OpenTelemetry will measure total customer wait, internal processing and verified external provider delays separately. Overlapping provider waits are counted once. Internal queues and retries remain included.

### 10.3 Availability and support

| Metric | Proposed target |
|---|---|
| Availability | 99.9% monthly |
| Allowable downtime in a 30-day month | 43 minutes 12 seconds |
| P1 initial response | 15 minutes, 24/7 |
| P1 restoration or workaround | 4 elapsed hours |
| P2 initial response | 1 business hour |
| P3 initial response | 4 business hours |
| P4 initial response | 1 business day |

Use the proposal’s service levels on page 14 as the operating baseline for agreement. Proposed restoration or workaround times for P2, P3 and P4 are eight business hours, three business days and ten business days respectively. Proposed permanent fixes for P1–P4 are two, five, ten and twenty business days after workaround. Maintain 24/7 P1 escalation. P2–P4 use 09:00–18:00 IST on agreed business days. Name the responsible partner, retain timestamps and verify the permanent correction. Availability and incident restoration have independent clocks.

---

## 11. Legacy migration and production rollout

### 11.1 Migration sequence

| Stage | Activities |
|---|---|
| Month 1 | Inventory users, tenants, outlets, permissions, credentials and histories. Map stable IDs, define ownership and test existing-user sign-in without re-enrolment. |
| Month 2 | Rehearse initial load, ongoing changes, duplicates and reverse cutover. Compare counts, sampled histories, active entitlements and finance totals. Record exceptions and owners. |
| Parallel operation | Maintain one authoritative writer for each record or explicitly separated inventory allocation |
| Month 3 | Complete live partner checks, security clearance, store readiness and cutover rehearsal |
| Pilot | Enable selected tenants and operational teams |
| Expansion | Activate remaining campus users after five stable business days |
| Further campuses | Repeat readiness checks and staged activation |

Existing confirmed bookings remain visible in the new application. The original system retains responsibility for cancellation, fulfilment, refunds and voucher adjustments through closure.

Where synchronisation is unavailable, exclusive pilot inventory must be enforceable in both platforms. Existing reservations must be protected before new capacity is published.

Campus-wide emergency communication must continue covering everyone throughout parallel operation, including people still using the legacy system.

**Cross-system departure.** Rehearse one leaver with two live sessions, a Wallet pass, allocated bay, future group invitations, voucher, paid legacy booking and new hold. Delay events, disable booking sync and replay offboarding. Deny affected access immediately at both systems. Reclaim the bay, invalidate invites and benefits, release the new hold and route each old booking cancellation, refund and voucher correction once to the original owner. Where an API is absent, use a tracked legacy operator case with acknowledgement. Keep inventory blocked pending confirmation. Update the read-only record through closure by controlled import or verified operator update. Preserve the leaver’s historical records without restoring access.

**Cutover and reversal.** Pause a cohort if a critical journey, revocation, financial comparison or ownership check fails. Fence the current writer, record a change checkpoint, account for intervening transactions, reapply revocations and erasures, reconcile both inventories and restore the prior route and sole writer. Prove no record can be fulfilled twice. Retest before RMZ authorises resumption. A rollback never cancels a verified payment or reactivates a leaver.

### 11.2 Pilot success criteria

The pilot must meet all of these criteria for five consecutive business days.

- No duplicate charges, bookings or unauthorised access.
- No unresolved critical or high-severity defects.
- Performance within agreed thresholds.
- Daily reconciliation completed under the agreed rules.
- No unexplained financial discrepancies.
- Successful shared-device handover.
- Healthy audit delivery, confirmed backup integrity and current campus fallback procedures.
- Working operational support and incident escalation.
- Verified rollback readiness.

**Engineering default:** A material failure restarts the five-day observation period after correction and verification. Documented outstanding payments alone do not invalidate a stable day.

**Launch and SLA.** Begin telemetry, support and the proposed 99.9% monthly measurement at the first authorised live pilot, including the five business days. Campus expansion remains conditional on recorded sign-off. Agree monitored journeys, sample interval, partial-outage rules, month-one denominator and exclusions with RMZ before build. Report raw and eligible downtime, reasons and non-overlapping intervals. Count pilot disruption unless the contract expressly excludes a specific window. A later contractual SLA start requires a written amendment, with the full pilot series retained.

#### Indicative release calendar

| Period | Target |
|---|---|
| Week 10 | M4 evidence submitted |
| Week 11 | Review and corrections |
| Week 12 | First authorised live pilot |
| Week 13 | Campus-wide expansion if stability criteria pass |
| Subsequent releases | Additional campuses |

The actual calendar must account for holidays and the three-calendar-month deadline. M4 submission should occur at least ten business days before that deadline.

---

## 12. Repository and documentation structure

This tree combines existing and planned directories. Preserve the reviewed pins, [root policy](../AGENTS.md), [CI runbook](CI.md) and [mobile verification runner](../tools/ci/mobile.mjs) while extending the workspace.

```text
RMZ/
├── AGENTS.md
├── cloudbuild.yaml
├── tools/ci/                    Workspace policy and evidence checks
├── README.md
├── docs/
│   ├── MASTER_PLAN.md
│   ├── CI.md
│   ├── STATUS.md
│   ├── adr/
│   ├── architecture/
│   ├── migration/
│   ├── assurance/
│   └── runbooks/
├── specs/
│   ├── services/
│   ├── interop/
│   ├── integrations/
│   ├── ui/
│   └── platform/
├── services/
│   ├── identity-and-tenancy/     S01, including the preserved synthetic tests
│   ├── partners/                 Existing integration work
│   ├── api-edge-bff/
│   └── <12 other domain services>/
├── apps/
│   ├── mobile/                   Six independent Expo apps
│   └── web/                      Four Next.js applications
├── packages/
│   ├── contracts/                Canonical TypeScript schemas by domain
│   ├── shared-types/             Utilities and re-exports
│   ├── query-hooks/              Shared client operations
│   ├── design-tokens/
│   ├── device-adapters/
│   ├── db-core/
│   ├── auth-rbac/
│   ├── observability/
│   ├── connectors/
│   ├── api-clients/
│   ├── mobile-design-system/
│   ├── mobile-auth-session/
│   ├── mobile-scanner-nfc-wallet/
│   └── web-ui/
├── infra/
│   └── terraform/
├── tests/
│   ├── contracts/
│   ├── integration/
│   ├── journeys/
│   ├── performance/
│   ├── migration/
│   ├── mobile/                   Maestro journeys
│   └── recovery/
└── outputs/
```

Existing project instructions, development configuration, test fixtures, proposal documents and partner experiments will be preserved.

Protect ongoing Employee design work and reusable behavioural fixtures. Coordinate replacement of shared UI components with their owners. S01 consolidated the former `services/identity` sources and tests in [Identity and Tenancy](../services/identity-and-tenancy/README.md) after the baseline run. The original OTP, code, consent, MFA, revocation, multi-role and tenant isolation tests stay in the restricted suite. Keep the synthetic Firebase emulator separate from production identity. Do not run two identity authorities.

### Architecture decision register

Wave 0 recorded [ADR-001](adr/ADR-001.md) through [ADR-022](adr/ADR-022.md) under `docs/adr/`. Each decision tracks alternatives, owner, consequences and evidence to collect. Check the [implementation status](STATUS.md) before relying on any control.

| ADR | Decision and proof |
|---|---|
| ADR-001 | Shared Node 24.10.0 and pnpm 11.25.0 baseline. Fastify, Next.js and Expo. Mumbai active, Delhi warm. Verify clean builds and regional routing. |
| ADR-002 | 13 services and their private databases across two HA primaries. Deny cross-service writes and cap aggregate pools. |
| ADR-003 | Bind RLS scope inside each transaction. Prove reuse after commit, rollback and cancellation with a non-owner role. |
| ADR-004 | Require admin MFA and synchronous grant checks against the active writer. Rehearse stale Redis and cross-system departure. |
| ADR-005 | Generate contracts and clients from one versioned source. Demonstrate compatibility with previously released clients. |
| ADR-006 | Persist transactional outbox and inbox keys, deduplicate events and rehearse controlled replay to both analytics sinks. |
| ADR-007 | Resolve one funding obligation and ledger per transaction. Verify zero, partial and full payments, RMZ share and partial disputes. |
| ADR-008 | Resolve unknown POS outcomes by lookup. Reverse confirmed rejections once. Make pickup and delivery exclusive. |
| ADR-009 | Enforce atomic holds, one inventory owner and final eligibility. Reverse late captures even when capacity remains free. |
| ADR-010 | One shift-session hook locks immediately and awaits local cleanup. Reconcile server revocation and opaque pending references after interruption. Verify role and custody transitions. |
| ADR-011 | Snapshot visit policy, require reception by default and restrict remaining link capabilities after checkout. |
| ADR-012 | Give every provider a live adapter and simulator. Prove POS inventory and payment connector replacement without app changes. |
| ADR-013 | Use native BigQuery delivery and independent RMZ ingestion. Restrict reporting and exports to verified scope. |
| ADR-014 | Keep identity and data in approved India locations. Enforce masking, purpose, withdrawal, retention and restore-time erasure. |
| ADR-015 | Measure peak and end-to-end latency, stress separately and report the pilot from day one. Record signed SLA rules. |
| ADR-016 | Migrate all users, tenants, outlets and history with sole writers. Prove rollback and five stable business days before expansion. |
| ADR-017 | Independently deploy and revert reviewed builds. Require merge checks, RMZ critical approval and separate directory owners. |
| ADR-018 | Fence jobs and writers before regional promotion. Verify new protection, site fallback, measured recovery and failback. |
| ADR-019 | SDK 58, typed Router 58, Reanimated 4, generated native projects, shared tokens and hooks. Keep the visual system replaceable. Require physical-device evidence for the chosen design. |
| ADR-020 | Retain the SOC 2 and ISO/IEC 27001 control index, named review owners, failed checks and external assessment evidence. |
| ADR-021 | Back up both instances daily, retain 35 days and seven-day PITR. Rehearse selective restore from an isolated instance. |
| ADR-022 | Track the revised budget and reserve separately. Reconcile billing, HA, DR, analytics, CDN and backup changes with Finance. |

---

## 13. Parallel agent execution plan

All implementation, debugging, review and verification work will use **GPT-6.3 Astra at Extra High**, following the RMZ project-specific instructions. Every fresh assignment must carry the applicable [engineering rules](../AGENTS.md), PRD journey, actor, tenant and campus scope, exclusive paths, dependencies and acceptance checks. The lead alone integrates native configuration, external dependency changes, shared contracts and pipeline policy. Keep frozen installs and resolve failures at their source.

### Wave 0 — Shared foundation

The lead coordinates the following work.

- Repository preservation and workspace configuration.
- Master plan and decision register.
- Shared identifiers, headers and error standards.
- Canonical event and permission conventions.
- Shared TypeScript and Expo workspace configuration, package ownership, schema generation and hook reuse checks.
- Package dependency boundaries.
- Use the section 24 register as the initial traceability record. Assign a reviewer, evidence reference and status to every row. Confirm the acceptance targets on PRD page 14 with RMZ before the build.
- Integration sequence and release controls.

**Wave 0 close.** Confirm the current RMZ project rules, record directory ownership, reviewed workspace pins, protected merge requirements and each decision in ADR-001 through ADR-022. Reconcile the Employee app, design tokens and CI changes with their owners before touching their files. Verify the current workspace globs and add any new service and connector roots to package discovery and affected test commands with their first implementation. Review the workload, device, migration and provider test plans with named owners. Open parallel specification work only after the shared identifiers, permission scheme, schemas and failure semantics have one authoritative version.

### Wave 1 — Architecture and contracts

| Agent | Ownership | Assigned scope |
|---|---|---|
| 01 | `specs/services/identity-and-tenancy` | Identity and tenancy |
| 02 | `specs/services/notifications` | Messaging and device bindings |
| 03 | `specs/services/access-and-safety` | Passes, SOS and patrols |
| 04 | `specs/services/mobility` | Parking, valet and EV |
| 05 | `specs/services/visitors-and-parcels` | Guests and parcels |
| 06 | `specs/services/food-ordering` | Menus and orders |
| 07 | `specs/services/runner-delivery` | Delivery lifecycle |
| 08 | `specs/services/payments-and-finance` | Financial transactions and reconciliation |
| 09 | `specs/services/content-and-community` | Content and engagement |
| 10 | `specs/services/workplace-services` | Workplace operations |
| 11 | `specs/services/bookings` | Amenities and wellness |
| 12 | `specs/services/events` | Registration and admission |
| 13 | `specs/services/reporting` | Reporting and analytics |
| 14 | `specs/interop` | Fastify gateway, contract generation, shared SDK and hook interfaces, events and cross-service workflows |
| 15 | `specs/integrations/commerce` | Razorpay and POS |
| 16 | `specs/integrations/campus` | Access, parking, EV and maps |
| 17 | `specs/integrations/messaging` | SMS, email, push and WhatsApp |
| 18 | `specs/ui/design-system` | Replaceable mobile and web components, shared semantic tokens, accessibility, design comparisons and device tests |
| 19 | `specs/ui/employee` | Employee Expo app and customer-facing integration tests |
| 20 | `specs/ui/operations` | Five operational Expo apps, shared-tablet handover and offline behaviour |
| 21 | `specs/ui/web` | Four web applications |
| 22 | `specs/platform` | Cloud topology, Terraform, privacy and audit evidence, recovery, continuity, cost, performance and migration |

Each of the 13 service workstreams produces database DDL and migrations with indexes and RLS policies, OpenAPI requests, responses, errors and access rules, state transitions and concurrency proofs, versioned emitted and consumed events and concrete acceptance cases. Workstreams 14–22 integrate shared contracts, provider protocols, design states, device tests, Terraform and release evidence. Test success, denial, duplicate, race, timeout and recovery cases with synthetic data.

The [version 1.0.0 baseline](architecture/WAVE-BASELINE.md) has 210 operations and 14 event families. The lead reconciles the [public schemas](../packages/contracts/index.ts), checks producer and consumer compatibility and generates the API specifications and shared hooks together. Re-run `pnpm contracts:check` and the compatibility suites when changing the baseline.

### Wave 2 — Implementation

The [Headrun evaluation](HEADRUN_PILOT.md) is a separate deployment of six Expo web builds and four Next.js exports for the original evaluator and approved, independently authenticated Headrun colleagues. Its test grants, single Cloud Run process and small zonal database are restricted to this environment. Exclude this traffic from RMZ launch, SLA and expansion decisions.

The parallel service and app assignments use separately owned directories. See the [current evidence and open work](STATUS.md). The original 210-operation compatibility baseline remains frozen. The [separate compatibility fixtures](../tests/contracts/README.md) pin two outlet reads, fourteen employee and operations routes and additive fields. The current interface has 226 operations on 209 paths, with 14 event families and 48 subscriptions.

Each of the thirteen services now has a [PostgreSQL request path](architecture/POSTGRES.md). A [private service runtime](../packages/platform-runtime/README.md) checks the matching writer before accepting work. The [offline SQL plan](../packages/db-core/README.md) separates database owners and runtime logins across the two primaries. The [release builder](../tools/release/README.md) packages each private service and the gateway separately. Live environment bindings, managed keys, migration from existing data, load and disaster recovery evidence remain open.

The [Employee controllers](../packages/employee-journeys/README.md) run without a prescribed visual design. Keep the preview and the real session separate. A controller test cannot certify one-tap access or accessibility on an installed app.

| Stream | Responsibility |
|---|---|
| Platform | Terraform, networking, cloud environments and deployment configuration |
| Shared backend | Authentication, database helpers, events and observability |
| Connectors | Ten integration families and deterministic simulation |
| Backend services | Thirteen independently deployable services |
| Gateway | Fastify API composition, generated TypeScript clients and common React hooks with the client platform owner |
| Mobile | Six React Native applications with Expo, device adapters and independent release profiles |
| Web | Four Next.js applications sharing typed operations, query hooks and design tokens with mobile |
| Quality engineering | Contract, integration, Maestro, tenant isolation, privacy, performance and recovery tests |
| Migration | Import, reconciliation, parallel operation and rollback |
| Release readiness | Monitoring, operational documentation and handover |

#### Directory ownership for Wave 2

Assign one worker to each service and each client. Before work begins, record the owner, base revision or file digest, permitted paths, dependent contract version and release status in the [ownership manifest](../tools/ownership/manifest.json). The lead checks for overlapping paths, including parent directories, before starting a worker. Use the [changed-path checks](../tools/ownership/README.md) for each handoff. The tests include conflicts and moves. These checks detect changes when invoked. Hosted branch protection remains outstanding. Owners release their paths only after review and tests. The Employee source, tokens and mobile design system remain reserved for the existing contributor until handover. A01 work outside these reserved trees covers specifications, shared controllers, SDK journeys and behavioural checks.

| Service owner | Exclusive service root | Application owner | Exclusive application root |
|---|---|---|---|
| S01 | `services/identity-and-tenancy/` | A01 | `apps/mobile/employee/` |
| S02 | `services/notifications/` | A02 | `apps/mobile/security/` |
| S03 | `services/access-and-safety/` | A03 | `apps/mobile/parking-valet/` |
| S04 | `services/mobility/` | A04 | `apps/mobile/delivery-runner/` |
| S05 | `services/visitors-and-parcels/` | A05 | `apps/mobile/facilities/` |
| S06 | `services/food-ordering/` | A06 | `apps/mobile/front-office/` |
| S07 | `services/runner-delivery/` | A07 | `apps/web/rmz-portal/` |
| S08 | `services/payments-and-finance/` | A08 | `apps/web/tenant-portal/` |
| S09 | `services/content-and-community/` | A09 | `apps/web/partner-portal/` |
| S10 | `services/workplace-services/` | A10 | `apps/web/visitor/` |
| S11 | `services/bookings/` | — | — |
| S12 | `services/events/` | — | — |
| S13 | `services/reporting/` | — | — |

Each owner writes tests under the owned subtree. Each new workspace needs its own strict TypeScript project, typecheck command and `workspace:*` references to internal dependencies. Assign central journeys, service-independent test harnesses, infrastructure, `services/api-edge-bff/`, individual connector packages and shared packages to separate named owners. The lead alone merges root package files, lockfile, runtime pins, shared migrations, generated schemas and CI changes. Route cross-owner needs through a contract change. Do not overwrite another worker’s work. The lead integrates M1 through M4 in dependency order with a clean build, test reports, reviews and rollback evidence for each baseline.

---

## 14. Existing work and implementation risks

**Employee reference · 15 December 2026.** The [Employee app](../apps/mobile/employee/README.md) and [design system](../packages/mobile-design-system/src/index.ts) implement a synthetic single-user session. The [preview evidence](../outputs/employee-preview/verification.md) covers mobile web journeys, an iOS simulator and interaction checks. Browser animation callbacks near 60 Hz and a recorded haptic request do not establish physical presentation, 120 Hz or tactile feedback. Require fresh evidence for the current fingerprint. The current local `pnpm ci:verify` run passed the policy, mobile, restricted service and browser checks, including isolated Prebuild and platform exports. The release validator correctly rejected missing hardware reports. These are local checks on the Employee demo. Hosted branch enforcement and physical release performance remain unverified.

| Existing component | Current position | Planned treatment |
|---|---|---|
| [Identity prototype](../services/identity-and-tenancy/README.md) | Synthetic authentication, MFA and role tests | The fixture suite moved with the prototype and passed after consolidation. Verify the new authority separately. |
| [Campus simulations](../services/partners/campus/README.md) | In-memory access, mobility, EV and map scenarios | Extend contracts and validate against installed equipment |
| [POS prototype](../services/partners/pos/README.md) | Ordering and recovery behaviour | Add durable state and real POS transports |
| [Razorpay prototype](../services/partners/razorpay/README.md) | Payment, refund and transfer groundwork | Extend financial controls and verify actual account behaviour |
| [Messaging prototype](../services/partners/messaging/README.md) | Synthetic transport and deduplication | Add persistent delivery evidence and live provider checks |
| [Google Cloud development setup](../outputs/RMZ-Google-Cloud-Services.md) | Development APIs and configuration | Keep isolated from RMZ production environments |
| [Firebase verification](../outputs/RMZ-Firebase-Verification.json) | Development registrations and synthetic authentication evidence | Retain for development and device integration testing |

### External dependencies to track

| Dependency | Engineering approach |
|---|---|
| Access-control and parking providers | Continue against simulators until actual protocols and test equipment are available |
| POS inventory | Maintain one canonical interface with provider-specific implementations |
| Apple and Google Wallet approvals | Develop credential interfaces and test representations, then verify on real devices |
| Razorpay linked accounts and meal-card support | Implement provider-independent payment contracts and verify account capabilities |
| Existing application data | Prepare migration mappings and synthetic rehearsals while awaiting authorised exports |
| Indoor maps | Agree trial dates at kickoff, verify indoor routes on employee and guest devices, recommend a provider and retain a fallback for missing positioning. |
| Approved application designs | Track the section 9 due dates. Keep signed comparison evidence for each design revision and non-default state. |
| Native integration gaps | Demonstrate access credentials, payments, indoor maps, background alerts and Employee home on physical iOS and Android devices under section 16. |
| Data processors and retention | Complete the regional data-flow review and obtain RMZ's retention schedule and evidence owners before real data. |
| Peak traffic measurements | Parameterise load tests and establish agreed acceptance workloads |
| Security assessment | Prepare controls and evidence from M1, book independent review before launch |
| Cloud expenditure and deployment | Prepare reviewed infrastructure and pipelines within RMZ-specific authority |

These dependencies can progress independently through contracts and simulators. Production acceptance requires their corresponding live evidence.

---

## 15. Definition of completion

The project will be tracked through four distinct completion states.

| State | Required evidence |
|---|---|
| **Architecture complete** | Reviewed service contracts, database designs, event definitions, UI specifications and infrastructure plan |
| **Implementation complete** | Working applications and services, automated tests, verified coverage and reproducible builds |
| **Milestone accepted** | Required UAT evidence, agreed peak results, stress report, defect register and RMZ acceptance under agreed terms |
| **Production accepted** | Live integrations, migration, security clearance, published applications, monitoring, operational handover and production verification |

The final handover will include source code, infrastructure configuration, architecture decisions, API specifications, migration tools, release pipelines, test evidence, operational runbooks and licence records.

Include the approved data classification and retention register, privacy flows, audit evidence matrix, incident and breach response procedures, restore reports, regional and site continuity results, release signing responsibilities and the latest cost forecast. Deliver the operating evidence described in sections 16–23 with named owners for outstanding actions.

Phase 2 AI assistants, AI agents, stored-value wallets and top-ups remain outside this implementation. Their future integration boundaries will be preserved.

### 15.1 Production acceptance record

Use PRD pages 13–14 and proposal page 18. Agree targets, critical paths, devices, reviewer and the evidence boundary with RMZ before development. Track readiness separately from live acceptance. Every row needs a dated result, environment, revision, exception owner, due date and RMZ reviewer. A failed or simulated live requirement stays open.

| No. | Condition | Evidence owner | Demonstration |
|---:|---|---|---|
| 1 | Complete | Engineering lead | Retest every approved simulation in production with the appropriate permissions. Record end-to-end results across all scoped journeys and provider versions. |
| 2 | Scalable | Performance lead | Agree traffic mix, concurrency, rates, duration, errors, measurement boundary and uptime calculation before build. Keep agreed peak acceptance separate from 1.5× stress and evaluate sustained load, entry and lunch together. |
| 3 | Easy to change | Platform and Payments | Time a configuration-only screen or flow change in hours, configure a new campus and tenant, add a capability and swap a payment connector without other service or client changes. Assess mobile SDK dependencies before fixing the payment interface. |
| 4 | True to design | RMZ Product | Link each approved design version to phone, tablet and desktop comparisons, including loading, empty, denied and error states. Record feedback, resolution and RMZ approval. |
| 5 | Tested | Quality engineering | Agree the proposed 80% line coverage per component and require all critical journeys. Show separate reports per app, service and connector. |
| 6 | Quality gate | Engineering lead and RMZ Technology | Demonstrate that failed checks prevent merge and critical changes require prior RMZ approval. Retain human review of AI-assisted changes. |
| 7 | Secure | Security | Confirm India data boundaries, tenant denial, admin MFA, full administrative audit, privacy workflows and independent penetration testing before launch and every major release. Close and retest high and critical findings. |
| 8 | Environments | Cloud platform | Compare production and non-production project IDs, policies, deployment identities, billing and costs. |
| 9 | Observability | Operations | Choose an approved crash reporting path before release. Trigger a controlled crash and alert. Verify detection, delivery to an owner, recovery and sanitized evidence. |
| 10 | Analytics | Reporting | Enumerate screens and key actions. Compare actual receipts in the data store and analytics tool for every event with expected counts and an agreed delivery window. |
| 11 | Production-ready | Release lead | Confirm all six apps on both stores from RMZ accounts, four live web apps and campus-specific configuration. Distinguish store publication from pilot access. |
| 12 | Handover-ready | RMZ Technology | Keep source, configuration, pipelines, runbooks and evidence in RMZ’s repository throughout. Rebuild from a clean checkout and document prior tools, licence obligations and continuing rights. |
| 13 | Migrated | Migration and Finance | Reconcile users, tenants, outlets, permissions, financial totals and histories without re-enrolment. Rehearse final deltas and rollback across both apps, including legacy cancellations and payments during the transition. |

Keep the approved commercial scope, payment schedule, staffing, references, warranty, enhancements and incident cover in the proposal and contract record. Check these separately against PRD pages 15–16. Engineering acceptance cannot create a commercial commitment.

---

## 16. React Native with Expo and shared TypeScript

**Decision.** All six mobile products use React Native with [Expo Development Builds](https://docs.expo.dev/develop/development-builds/introduction/). The four web applications use Next.js. The 13 services and the gateway use Fastify. All first-party application code and shared business logic use strict TypeScript. This gives developers and AI coding agents the same contracts, tooling and test conventions across 23 products and services, plus the gateway.

**Employee experience comes first.** The [current prototype](../apps/mobile/employee/PLAN.md) uses Home, Explore, Activity and Profile with shared sheets. Other iterations may replace the entire structure. Prioritise easy access to the pass, help, urgent notices and live activities across layouts. Clearly distinguish simulations from real actions. Retain [artwork provenance](../apps/mobile/employee/assets/ARTWORK.md) for assets used in each revision.

**Replace demo state by milestone.** M1 binds authenticated scope and clears the synthetic session when switching to a real account. M2 connects pass, entry, parking, visitors and SOS. M3 connects orders and pickup. M4 adds real room availability and the context-aware home. Keep fixtures behind an explicit development boundary. Production must never generate its own entry QR, mark an order collected from a timer or present a simulated booking, charge or SOS as confirmed. Test lack of service, rejected permissions and delayed acknowledgements at each transition.

### 16.1 One source for each schema and shared hook

| Owner and package | Rule | Proof in continuous integration |
|---|---|---|
| Service owner in `packages/contracts/<domain>` | Define each public request, response and event payload once in Zod. Generate the OpenAPI 3.1, JSON Schema and AsyncAPI artefacts from those definitions plus route and channel metadata. Fastify validates with the same contracts. | Regenerate specifications and clients in a clean checkout. Fail on drift, unversioned breaking changes or invalid examples. |
| Gateway owner in `packages/api-clients` | Generate one typed client for each exposed API. Provide common error, tracing, paging and retry behaviour. Keep database rows and privileged service credentials on the server. | Build the current clients and run compatibility tests against previously released clients. |
| Client platform owner in `packages/query-hooks` | Share query keys, query functions, mutations, invalidation and one hook per operation across Expo and Next.js client components. Use pure types and functions for server components and services. | Reject duplicated operations and app-local hook copies. Test each scope dimension and stale callbacks after a switch. |
| Design and device owners | Share tokens, validation, pure business rules and analytics names. Use web and mobile views with platform-specific adapters for navigation, secure storage, camera and permissions. | Require package boundaries, strict type checks and consumer tests for affected apps. Keep native modules out of web and backend bundles. |

For example, the reception tablet and RMZ portal both call `useCheckInVisitor`. The same client sends the same command and recognises a replay. The visitor service alone decides whether to record an arrival and emit an alert. A new optional response field requires one schema edit. Neither screen needs a second schema or a copied hook.

**Zero duplicated schemas or shared hooks** is a release check. Each operation has one owner and one registered source. Generated outputs are reproducible. Database schemas stay private to their services. Infrastructure definitions, generated native projects and unavoidable Swift or Kotlin vendor bridges sit outside the TypeScript application layer. Each native bridge exposes a tested TypeScript interface.

Keep the headless code in the packages above. Do not create a second monolithic `app-core`. Keep session credentials, pass authorisation, POS state, settlement and reconciliation under server control. A browser or native store holds presentation state and the last verified status.

Use `scopedKey(scope, operation, ...args)` from `packages/query-hooks/src/scopedKey.ts` for each query, mutation and cache operation. The prefix is `[principal, tenant, campus, role, resource, operation]`. Create one client per browser or mobile session and one per server request. Discard the old generation on sign-out, scope change or expired duty. Verify late replies, background notifications and reconnect cannot repopulate an earlier scope.

Make `packages/query-hooks/tests/isolation.test.ts` part of the first query package change. Export `useShiftSession` from `packages/mobile-auth-session/src/index.ts` and ship `packages/mobile-auth-session/tests/handover.test.ts` before integrating an operational app. The [isolation checks](../tools/ci/isolation.mjs) run these as independent Node tests with tsx when their respective code is present. Exercise every key dimension and both lost-acknowledgement cases. Empty or skipped suites cannot satisfy this contract.

### 16.2 Mobile components and independent releases

| Need | Selected approach |
|---|---|
| Navigation and presentation | Expo SDK 58.1.3, React 19.3.0, React Native 0.88.2, typed Expo Router 58.1.0 and Reanimated 4.7.1. Compose the selected design through replaceable shared components. Review extra graphics dependencies such as Skia only when measurements justify them. |
| State and connectivity | Zustand for local interface state, TanStack Query for server state, REST commands, push hints and adaptive conditional polling with cursor catch-up. |
| Device storage | SQLite for expiring operator cache and [SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/) for session secrets. Wipe operator state on handover. Keep the encrypted, reference-only device journal in section 7.4 separately protected. Never retain raw pass tokens, OTPs or unsaved input there. |
| Payments, credentials and messaging | Use a stable checkout interface with the initial Razorpay adapter, FCM and APNs. Isolate Apple Wallet, Google Wallet, NFC, camera and indoor maps in tested native adapters. Request only the entitlements actually needed by each app. |
| Diagnostics | Use one crash reporting interface. Evaluate [Sentry](https://docs.expo.dev/guides/using-sentry/) as the Expo default and Crashlytics as the existing alternative. Enable one approved destination only after the data-flow review in section 18. Keep sensitive payloads, screenshots and session replay off. |
| Builds and tests | Use a [pnpm workspace](https://docs.expo.dev/guides/monorepos/) and Turborepo. Pin a compatible Expo SDK, React Native, React and Node toolchain. Run unit and component tests plus Maestro device journeys. Each app owns separate development, preview and signed production profiles for iOS and Android. |

Keep six independent app identities, update channels and release histories. Use RMZ-controlled signing and store accounts. Build locally or on approved runners. Hosted EAS Build, Submit or Update requires an approved account, data path and budget. Test over-the-air changes against the matching native runtime and roll back by app. Native SDK, entitlement and permission changes require a new binary.

**Continuous Native Generation.** Preserve the Employee app’s [static Expo config](../apps/mobile/employee/app.json). Use `app.config.ts` for dynamic values and reviewed config plugins for native changes. Generate disposable native projects with Expo Prebuild. Never depend on hand edits inside generated iOS or Android directories. Check resolved configuration for typed routes, unique identifiers, schemes and minimal permissions. Keep Router aligned with SDK 58. A Router v4 downgrade conflicts with the reviewed pins.

Use Expo Go only for compatible visual previews. Default to an installed `expo-dev-client` development build for end-to-end work with Razorpay, NFC, Wallet, VisionCamera, Firebase device features, maps or push. Rebuild after native changes. Verify each new dependency against the reviewed package and plugin list. Development builds and generated projects still require separate release testing.

### 16.3 Agent workflow and hardware acceptance

Use [Expo's AI coding agent tooling](https://docs.expo.dev/agents/) for version-matched guidance, dependency checks, build diagnostics and simulator inspection. Assign each agent an app or package, an example journey and a test. Run `expo-doctor` and dependency compatibility checks on every affected build. Use synthetic fixtures and sanitised logs. Human review, RMZ's critical-change approvals and release controls still apply.

Start the physical-device evaluation in M1. Preserve the device, OS, SDK, reader or provider version, outcome and any workaround. Repeat on release candidates.

| Physical-device check | Required result |
|---|---|
| Pass, Wallet, NFC and sustained QR scanning | Verify provisioning, reader compatibility, revocation and duplicate scans on installed equipment. A displayed pass alone proves only rendering. |
| Razorpay and UPI | Return from the payment app, interrupt the connection and replay the callback. Record one verified result. |
| Indoor maps | Walk an accessible multi-floor route, deny location permission and select a landmark manually. |
| Push and background behaviour | Test foreground, background and terminated states, delayed notifications, sign-out and shared-device handover on iOS and Android. |
| Employee home | Exercise current orders, passes, visitor status, accessibility and animation on representative lower-end phones under slow connectivity. |
| Operations | Rotate shared iPads and Android tablets, deny camera permission, change roles mid-task and prove the old session cannot act. |

A vendor gap triggers adapter work or an approved operational fallback. Keep React Native and Expo as the chosen framework. Record unresolved live checks beside the relevant milestone.

**Physical evidence.** Run `node tools/ci/device-evidence.mjs --fingerprint` on the reviewed checkout. Follow the [device evidence format](CI.md#physical-test-evidence). Require matching iOS and Android development results for operational apps and native integrations. Test Employee and Delivery Runner on phones and other operational clients on tablets under the current device policy. Include actual use environments such as handheld entry and valet work in field trials.

For release, retain a reviewed iOS Instruments trace and Android frame trace with their corresponding binary hashes. On each platform verify the same release binary at 60 Hz (≤16.67 ms) and 120 Hz (≤8.33 ms). Record the observed refresh mode, frame distribution, dropped frames and device settings during scrolling, rapid navigation changes and the selected design’s most demanding interactions. Include pass rotation and slow networks on Employee. Check expected feedback, including absence of haptics where intended, screen-reader focus, large text, reduced motion and reduced transparency. If an interaction is replaced, update its device scenario and evidence rules with an equivalent check before release. Run Maestro on the installed build. Also test handover, camera denial, stale pushes and lost acknowledgements on operational apps. Follow the [validator](../tools/ci/device-evidence.mjs) for exact per-app requirements. Keep sanitised reports outside the checkout and reject stale or unmatched evidence.

### 16.4 Live status and client tooling

**Foreground updates.** Do not keep mobile WebSockets on `api-edge-bff`. [Cloud Run supports WebSockets](https://docs.cloud.google.com/run/docs/triggering/websockets), but long-lived requests require reconnect and cross-instance coordination. Use FCM/APNs or an authorised browser signal as a hint. [Push acceptance is not delivery](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan). Keep personal data out of previews. Open only after a current scope check.

Use the shared TanStack Query hook for the action and the scoped key from section 16.1. On active screens fetch current server state with an ETag and version cursor. Start with two-second refresh during active SOS or handover and five seconds for orders, runner progress and arrivals. Back off with jitter and respect rate limits. Stop on backgrounding, sign-out, loss of scope and terminal states. On reconnect or resume, check authority before returning even a 304, detect sequence gaps and refresh from an authoritative snapshot. Treat these intervals as test inputs. An SOS uses the server dispatch and escalation process immediately, independently of screen polling. Consider a dedicated authenticated, bounded SSE route only if measurement justifies it. Include reconnect load and any added traffic in the cost review.

**Candidate dependencies.** The Employee demo does not yet require NativeWind, FlashList or the scanner. The first two have candidate pins in the stack policy. The scanner and other new SDKs need review before integration. Validate the selected visual treatment and accessibility fallbacks throughout adoption. Require a clean SDK 58 build and tests on both platforms.

| Area | Candidate and adoption check |
|---|---|
| Presentation | [NativeWind v4](https://www.nativewind.dev/docs/getting-started/installation) 4.2.7 with a compatible Tailwind 3.4 mobile toolchain. Generate web and native outputs from `packages/design-tokens`. Test Metro, Babel, Reanimated, themed states and Next.js `web-ui` parity before rollout. |
| Large lists | [FlashList](https://shopify.github.io/flash-list/docs/) `@shopify/flash-list` 2.3.3. Test long lists, recycling after scope changes, accessibility and memory on lower-end phones. |
| QR and passes | [VisionCamera](https://visioncamera.margelo.com/docs/barcode-scanner) through a common scanner interface. Validate `react-native-vision-camera` and barcode scanner 5.2.5 with their native dependencies in development builds. Only scanning apps include the native feature and request permission. Displaying a pass requires no camera access. |
| Headless tests | [Vitest](https://vitest.dev/guide/coverage.html) with matching coverage provider. [Jest with jest-expo](https://docs.expo.dev/develop/unit-testing/) and [React Native Testing Library](https://oss.callstack.com/react-native-testing-library/docs/start/quick-start) in native projects. Keep the independent device and browser lanes from section 10.1. |

Reject a candidate version if it fails the pinned runtime, native build, hardware or regression checks. Record the compatible version and rerun the affected suite before integration.

---

## 17. Google Cloud resources, sizing and traffic

**Deployment model.** Serve all normal production requests in Mumbai, including reads. Keep Delhi warm for controlled promotion. Normal Delhi application traffic is 0%. The replicas, recovery copies and readiness probes remain active. Each database has one authoritative writer.

The project `rmz-headrun-pilot` is an isolated, billed browser evaluation in Mumbai. Track its operating costs separately from the production model in §23. See [its deployed footprint](HEADRUN_PILOT.md#deployed-footprint) for database retention, scale and recovery limits.

### 17.1 Ownership and isolation

| Environment | Responsibility and release boundary |
|---|---|
| `rmz-campus-dev` | Synthetic development only. The [development record](../outputs/RMZ-Google-Cloud-Services.md) documents 58 enabled APIs, 16 Firebase registrations and the temporary synthetic sign-in check. Keep development bundle IDs, signing and configuration separate. Review the default network, global log buckets and broad default service-account permissions before running workloads. |
| `rmz-campus-nonprod` | RMZ-owned integration, load, staging and recovery rehearsals. Isolate simulator endpoints, test credentials, data and billing from production. |
| `rmz-campus-prod` | RMZ-owned production, restricted deployment identities, private service access, separate keys, budgets and audit trail. |
| Proposed security project | RMZ Security owns central audit destinations, read permissions, retention locks and alerts. Application administrators cannot edit or erase the evidence. |
| Proposed backup project | RMZ recovery administrators control protected copies and restore access separately from application and security administrators. Test key recovery independently. |

Define projects, networks, service identities and resource policies in Terraform with separate state, approval and cost attribution. Set India locations for default logging before creating environments. Inspect actual locations after provisioning. Review global edge processing, telemetry, backup placement and partner data flows before allowing real identities.

### 17.2 Resource plan

| Layer | Allocation and capacity rule |
|---|---|
| Edge and web | External Application Load Balancer, Certificate Manager, Cloud Armor and separate regional backends. Route exclusively to Mumbai in normal operation. Cache only approved public static assets in Cloud CDN. Disable shared caching for tenant, identity, payment, pass and visitor data. |
| Application compute | Independent revisions for the gateway, 13 services and four web apps. Keep critical Mumbai capacity warm. Pre-stage matching images and minimum recovery instances for the gateway, identity and access/SOS in Delhi. Other Delhi revisions scale from zero. No standby background work, serving SQL pools or external dispatch. |
| SQL | Two Cloud SQL Enterprise PostgreSQL 16 primaries in Mumbai. Each has 4 vCPUs, 16 GiB RAM and 256 GiB SSD, a matching synchronous zonal HA standby and a matching asynchronous Delhi replica. The two primaries provide 8 vCPUs, 32 GiB RAM and 512 GiB SSD in total. HA standbys take over on failure and serve no routine queries. |
| Connections and cache | Private connectivity with the pool limits in section 4.2. One 2 GiB Standard Tier Mumbai Redis for rebuildable state. In Delhi start in tested cache-bypass mode. Provision and warm local Redis from approved infrastructure code if the recovery duration warrants it. |
| Background work | Durable domain outboxes, Pub/Sub, Cloud Tasks, Scheduler and Cloud Run Jobs. A regional lease with a monotonic fencing token protects each writer, consumer and job. Only the active generation may issue effects. Use entity versions for replay and a business key for each job. |
| Data and analytics | India-region storage for approved assets and exports. Publish versioned pseudonymous events from M1. Use the native BigQuery subscription and a separate RMZ destination consumer under the controls in section 17.4. |
| Operations and delivery | Use Cloud Build and Artifact Registry with short-lived CI credentials. Scan each new image with Artifact Analysis and enforce approval with Binary Authorization on Cloud Run. Keep the last approved image available in both regions. Retain isolated service accounts, Secret Manager, regional KMS, OpenTelemetry, Logging, Monitoring, Trace and Error Reporting. Add one Mumbai synthetic monitor before the pilot. |

**Proposed database placement.** Put Identity, Notifications, Access and Safety, Mobility, and Visitors and Parcels on the first primary. Put Food, Delivery, Payments, Content, Workplace, Bookings, Events and Reporting on the second. Reserve payment capacity and limit reporting queries. Run simultaneous entry, messaging, payment and lunch peaks before retaining this placement. Every service keeps its own database, role and migrations.

### 17.3 Routing and capacity evidence

- Use [separate serverless backends](https://docs.cloud.google.com/load-balancing/docs/negs/serverless-neg-concepts). The normal load balancer route names only Mumbai. A combined backend can select a nearby region. Do not rely on a capacity scaler as a traffic switch. [Restrict direct Cloud Run ingress](https://docs.cloud.google.com/run/docs/securing/ingress) and guard internal requests, jobs and subscriptions independently.
- If global edge processing is outside the approved boundary, provision separate regional endpoints and rehearse controlled DNS or equivalent routing changes, including propagation time. Fail closed on non-active endpoints. Promotion requires section 21.4. No automatic read spillover to Delhi is permitted.
- Test Bengaluru-to-Mumbai gate decisions against the 300 ms p95 target on campus and cellular connections. Measure client, network, policy, SQL and provider time separately. Capacity tests include a cache outage, polling bursts and simultaneous entry and lunch peaks. A routing choice alone cannot prove latency.
- Rehearse Mumbai zonal failover and Delhi regional promotion separately, including cold services, cache bypass, database limits and scheduled backups. Prove from request and SQL logs that Delhi serves no routine application traffic, then verify the promoted region sustains the critical load. Record recovery times and any protection gap.

### 17.4 Analytics delivery and reporting

1. Catalogue every approved screen and key action in all ten clients. Bind each to a schema, release, owner, privacy purpose, stable event ID, occurrence time, source, schema version and authorised scope. Emit minimal fields at the source. Keep business events distinct from client interaction events. The gateway validates client events and the service outbox publishes committed business changes.
2. Configure regional Pub/Sub storage and approved endpoints. Send compatible records to an India-region raw table through a [native BigQuery subscription](https://docs.cloud.google.com/pubsub/docs/bigquery). Use partitioning, least-privilege writes and an explicit schema compatibility test. Delivery is at least once. Curated views select one record per event ID and use entity versions for order. Quarantine conflicting payloads for the same ID.
3. Give RMZ’s analytics destination an independent subscription, acknowledgement, retry, idempotency and reconciliation path. Failure of one sink must not block the other. RMZ owns its dashboards. Run expensive reporting queries and exports under scoped BigQuery identities with tenant, outlet or organiser controls, approved views, scan limits and audited temporary exports. Keep enforcement and current entitlements on the operational writer.
4. Configure dead-letter topics and triage subscriptions with the necessary publish and consume permissions. Monitor subscription state, oldest unacknowledged age, throughput, failure counts and per-destination lag. [Table, schema or IAM errors](https://docs.cloud.google.com/pubsub/docs/bigquery-troubleshooting) can leave a backlog outside the dead-letter path. Page before the seven-day source replay window expires. Repair and replay only the affected destination through a controlled route with the same event IDs. Reconcile the backlog before closing the incident.
5. Compare expected unique events against both sinks, including duplicates, out-of-order retries, outages, schema changes and loss of table access. Propose a measured p95 under 60 seconds for normal end-to-end delivery, subject to RMZ agreement. Expose freshness for reports and verify cross-scope denials. Revisit Dataflow only if measured transformation or delivery requirements justify an approved cost change.

---

## 18. PII classification and data lifecycle

**Keep personal identity in one place.** The India-hosted `identity-and-tenancy` service owns the protected identity records for employees, guests and operators, including contact details, identity links and consent history. This is a dedicated responsibility within the existing 13 services. A food order carries an opaque customer ID. Notifications resolve the permitted contact destination for that delivery and avoid copying the address into order history.

### 18.1 Data handling rules

| Data class | Examples | Storage, access and disclosure |
|---|---|---|
| Direct identifiers | Name, phone, email, employee number, visitor contact | Isolate in the identity database. Encrypt protected fields with envelope encryption and regional KMS keys. Mask portal views by default. Support the non-PII onboarding code without collecting contact data. |
| Physical access and mobility | Visitor roster, passage history, plate, bay, valet handover | The originating service holds the minimum operational record. Limit lookups by tenant, campus, duty, time and purpose. Audit reveals and exports. |
| Restricted safety and documents | SOS location, incident details, identity documents, claim photos | Restrict to assigned responders or authorised reviewers. Encrypt sensitive fields, isolate object access, use short-lived signed links and record exceptional access. |
| Financial | Amounts, payer reference, payment attempts, refunds, transfers | Store gateway references and ledger evidence. Keep raw card credentials, payment secrets and bank authentication data out of the platform. Separate settlement and visitor contact access. |
| Authentication | Password verifiers, OTP challenges, session secrets, MFA seeds | Hash passwords and one-time challenge verifiers appropriately, encrypt recoverable MFA secrets and rotate credentials. Keep secrets out of diagnostics and analytics. |
| Analytics and diagnostics | Screen, action, timing, outcome, scoped subject key | Use pseudonymous identifiers and approved dimensions. Treat linkable IDs as protected data. Exclude free text, contact data, precise locations, pass images and full request bodies. |

### 18.2 Lifecycle and partner accountability

1. **Collect.** Maintain a field and data-flow register covering owner, purpose, processing basis, notice version, region, recipients, retention trigger and deletion evidence. Record consent by purpose and version where required. A refusal must leave unrelated eligible services available.
2. **Use.** Check role, application, tenant, campus, shift, verification level and resource before revealing data. Require a reason, approval, automatic expiry and audit for temporary support access. Never use production PII in development, agent prompts, screenshots or sample fixtures.
3. **Share.** For every integration and subprocessor, record fields sent, destination, retention, deletion route, contractual owner and incident contact. Include push tokens, mobile crash tools, analytics, maps, Wallet providers, hosted builds and support tooling. Transmit the least data needed over encrypted channels.
4. **Correct or withdraw.** Verify the requester, provide access and correction workflows, record withdrawal, stop affected optional processing and propagate revocations through versioned events. Track downstream acknowledgements and failed requests to closure.
5. **Expire or erase.** Apply the approved schedule to primary records, caches, indexes, files, analytics and partner copies. Restrict records retained for a documented legal obligation. Preserve a minimal protected record of completed erasures so restores cannot republish deleted data. Age backups out under section 21 and reapply erasures before reopening a restored system.

**M1 proof.** Use a labelled synthetic contract fixture for invitation, checkout, consent withdrawal and erasure. Check cross-tenant denial, masked views, expired support grants, deletion records and all four log streams. Repeat after restoration, then against the implemented visitor service in M2 and the full guest journey in M4. The privacy owner signs off the data inventory and partner register before the first real cohort.

### 18.3 Sensitive Data Protection deferred beyond Phase 1

**Decision · 16 December 2026.** Exclude [Google Cloud Sensitive Data Protection (Cloud DLP)](https://docs.cloud.google.com/sensitive-data-protection/docs/sensitive-data-protection-overview) from Phase 1. The release has no dependency on its APIs, discovery jobs, scanner permissions or budget. Keep the controls in sections 18.1–18.2 and 20, including field encryption, tenant isolation, masked views, minimised analytics, log redaction and erasure tests.

After Phase 1, Privacy and Security can revisit discovery if new data sources, unexpected identifiers in exports or audit evidence needs justify it. Pilot with labelled synthetic data in BigQuery and Cloud Storage. Measure missed identifiers, false positives and cost per scan before expanding. Use [Indian regional endpoints](https://docs.cloud.google.com/sensitive-data-protection/docs/locations) and restrict who can see findings. For [Cloud SQL profiling](https://docs.cloud.google.com/sensitive-data-protection/docs/manage-connections), validate private connectivity and which rows the scanner can actually read. Preserve tenant policies and key separation. Encrypted fields and inaccessible rows limit what a clean result can establish.

---

## 19. SOC 2 Type II and ISO/IEC 27001 control evidence

Prepare for a SOC 2 Type II examination of Security, Availability and Confidentiality. RMZ and its auditor determine the final system boundary, examination period and applicability of Processing Integrity and Privacy. Map the same evidence to RMZ's ISO/IEC 27001 information security management system, risk treatment plan and Statement of Applicability.

Maintain an evidence register from M1 with a control ID, accountable owner, scope, frequency, dated evidence location, sample or test result, reviewer, exception owner and remediation deadline. Protect evidence in RMZ-controlled storage. Retain failed checks and retests alongside successful results.

| Control and scope | Owner | Evidence and cadence |
|---|---|---|
| Access and tenant isolation · Security, Confidentiality | Identity and RMZ administrators | MFA enrolment, access approvals, denied cross-tenant tests, offboarding timestamps, privileged grant expiry and quarterly access reviews. |
| Secure delivery · Security, Processing Integrity | Engineering lead | For every change, retain review, dependency and secret scans, test reports, source revision, release digest, deployment history and rollback record. Record human review of agent contributions and RMZ approval for critical changes. |
| Monitoring and response · Security, Availability | Security Operations | Alert delivery tests, incident timelines, assessment of reporting duties, escalation, communications and closure evidence for each incident. Review alert coverage monthly. |
| Vulnerability management · Security | Security and service owners | Continuous scanning, independent penetration testing before launch and each major release, named remediation owners and verified closure of critical and high findings before release. |
| Recovery · Availability | Platform and database owners | Daily backup reports, monthly restores, quarterly regional and tenant drills, measured recovery times and data loss, and six-monthly infrastructure rebuild results. |
| Partner assurance · Security, Confidentiality | RMZ procurement and integration owners | Before onboarding, at material change and annually, review data flows, processing terms, access, incident contacts, continuity and deletion commitments. |
| Data lifecycle · Confidentiality, Privacy | RMZ privacy owner | Consent samples, approved retention rules, access and deletion requests, support access reviews, execution logs and periodic erasure tests. |
| Financial integrity · Processing Integrity | Finance and Payments | Daily settlement matching, duplicate prevention, reconciled carry-forwards, approvals for manual adjustments and proof that only disputed funds remain on hold. |

**Assurance milestones.** M1 establishes owners, evidence collection and an initial risk register. M2 samples operational access and incident handling. M3 samples financial recovery and exception handling. M4 delivers a control index, evidence samples, outstanding risks and a remediation report. RMZ's management reviews residual risk and commissions the independent assessments. Readiness evidence does not confer a SOC 2 report or ISO certification.

Use the [AICPA Trust Services Criteria](https://www.aicpa-cima.com/resources/download/2017-trust-services-criteria-with-revised-points-of-focus-2022) and [ISO/IEC 27001:2022](https://www.iso.org/standard/27001) as the reference frameworks. Confirm the audit scope and operating period before treating any evidence package as sufficient.

---

## 20. Compliance logging, retention and breach response

### 20.1 Four log streams

| Stream | Record | Restricted audience |
|---|---|---|
| Application | Error category, service version, latency, retry count and correlation ID | Engineering and operations |
| Security | Sign-in outcome, MFA, denied access, role changes and abnormal activity | Security Operations |
| Audit | Administrator actions, sensitive reads, permission changes, exports, overrides and support access | Authorised auditors and security reviewers |
| Business transactions | Order, booking, pass, payment, refund, transfer and reconciliation state changes | Scoped operations and Finance |

A critical audit event records the event ID, UTC time, actor reference, role, app, tenant, campus, action, resource reference, permitted before and after state, outcome, reason and request ID. For example, an offboarding event records `ACTIVE → REVOKED` against an opaque subject ID. It excludes the employee's contact details.

Commit the audit record and outbox entry with the business change. Record denied actions independently of rolled-back transactions. Deliver to restricted, append-only storage in the security project. Check event sequence gaps, sink errors and delivery lag. Alert on unusual access, mass exports, privilege escalation, logging gaps and attempted policy changes.

Use [India-region log buckets](https://docs.cloud.google.com/logging/docs/regionalized-logs), explicit access controls and approved retention locks. Configure relevant [Cloud Audit Logs Data Access categories](https://docs.cloud.google.com/logging/docs/audit) explicitly. Use [pgAudit](https://docs.cloud.google.com/sql/docs/postgres/pg-audit) for privileged database operations. Test filters and redaction before locking retention. Keep query values, tokens, pass links, raw payloads and secrets out of every stream, including traces, dead-letter queues and crash reports.

### 20.2 Retention register

| Record | Planning baseline | Required decision or evidence |
|---|---|---|
| Covered ICT and security logs | At least 180 rolling days in India under applicable CERT-In directions | Identify covered systems and prove retrieval for the required period. The cost model also assumes 180 days for operational logs. |
| Administrative audit evidence | Proposed 365 days searchable, with protected retention | Agree the evidence period with RMZ and its auditor. SOC 2 does not set this duration for the project. |
| Personal data and associated processing logs | Prepare for the one-year requirement in DPDP Rule 8(3) when applicable and in force | Map covered processing and statutory purposes. Verify commencement, exemptions, erasure and any longer legal hold with RMZ counsel. Avoid a blanket retention period for every data class. |
| Ledger, tax, settlement and dispute evidence | Approved financial and statutory schedule | Finance and legal owners specify the period, treatment of open cases and final disposal. |
| Backups, working files and temporary exports | Section 21 for recovery copies. Give working exports a purpose-specific lifetime. | Test expiry, privileged retrieval and restore-time erasure. |

The privacy and security owners must approve the schedule before launch. Record each rule's legal source, effective date, purpose, hold conditions and deletion owner. Recheck the phased commencement of the [DPDP Rules 2025, rules 1, 6–8](https://www.meity.gov.in/static/uploads/2025/11/53450e6e5dc0bfa85ebd78686cadad39.pdf) before each release.

### 20.3 Incident response

On detection, preserve the discovery time and evidence, assign an incident lead, contain the issue and alert RMZ Security and Privacy. Run operational recovery and regulatory assessment in parallel. For reportable incidents, plan for the six-hour window from notice under the [CERT-In directions](https://www.cert-in.org.in/PDF/CERT-In_Directions_70B_28.04.2022.pdf).

For applicable personal-data breaches under Rule 7 when in force, prepare notifications to affected individuals and the Board without delay, with further information to the Board within 72 hours unless an extension applies. RMZ's designated owner manages notifications and records the rationale, recipients, times and follow-up. Test the process with synthetic incidents, including a failure in audit delivery itself.

---

## 21. Backup, restoration and regional disaster recovery

**Recovery depends on two independent mechanisms.** Mumbai HA and Delhi replicas support service continuity. Isolated recovery copies protect against deletion, corruption and changes that propagate through replication. The platform team owns the jobs and drills. Service owners verify the recovered business state.

### 21.1 Backup schedule

| Asset | Schedule | Retention and controls |
|---|---|---|
| PostgreSQL transaction logs | Continuous point-in-time recovery (PITR) on both primaries | Keep seven days in Mumbai. Monitor gaps and the latest restorable time. Test recovery to a new instance in the source region. |
| Cloud SQL enhanced backups | Back up each Mumbai primary daily. Both jobs together cover all 13 logical databases. | Retain daily recovery points for 35 days in a protected Delhi vault in the separate backup project. Enforce retention, monitor the oldest usable point and restrict deletion and restoration privileges. |
| Files, documents and map bundles | Version on change and copy to the second Indian region | Retain prior versions for 30 days, subject to the approved privacy schedule. Test retrieval and object access policies. |
| Major releases and migrations | Capture an on-demand recovery point before the change | Retain for at least 14 days or the enforced vault minimum, whichever is longer. Link to the release and migration version. |
| Infrastructure and configuration | Record every approved change | Version Terraform, policies, release manifests and key references. Keep protected copies of state with separate access. Exclude raw secrets from source control. |

**Backup ownership.** In the separate recovery project, create the backup plan in Mumbai and select the Delhi vault in that same project. Associate the plan with each primary. Keep a manifest of the two recovery points, all 13 database names and schema versions, object versions and event checkpoints. The jobs can complete at different times. Reconcile cross-service operations before reopening writes.

**Single-service recovery.** Restore the affected instance into an isolated recovery environment. Extract just the required database, validate its schema, permissions, tenant boundaries and related transactions, then apply the reviewed changes. Keep outbound integrations disabled and remove temporary data after verification. Use logical exports only when a recovery or migration needs one. Routine backups require two scheduled jobs each day.

**Export decision.** The two [instance-level backups](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/backups) cover all 13 databases. Keep scheduled offloaded exports and scheduled `pg_dump` jobs disabled. For an authorised selective migration or recovery, use a short-lived private Cloud Run Job against the isolated restore with a compatible `pg_dump -Fc`, scoped read access, an encrypted Delhi bucket, a regional KMS key, checksums and automatic expiry. Test restore and charge the exceptional operation separately. A logical export cannot replace PITR or a full recovery drill.

**Regional limits.** [Cloud SQL enhanced backups](https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/backup-options) support cross-region vaults. PITR from this vault creates a new instance in Mumbai. If the source uses a customer-managed encryption key, a Mumbai outage can prevent a vault restore. Use the ordinary Delhi read replicas for regional continuity. Google excludes designated Advanced DR replicas from enhanced backups and prevents demotion of a protected primary. Before launch, rehearse manual promotion, attach protection to the new writer, rebuild replication for failback and test access to recovery keys. Record any protection gap.

### 21.2 Restoration and rehearsal

| Frequency | Exercise and pass criteria |
|---|---|
| Daily | Check backup age, job success, object integrity, encryption, region, retention and replica lag. Alert on any missing database or gap. |
| Monthly | Restore both instances in isolation in Delhi and verify recovery of all 13 service databases. Confirm unrelated databases remain unchanged. Keep live messages, payments and integrations disabled. Test PITR in Mumbai separately and track cross-region restore volume. |
| Quarterly | Restore one tenant's records into isolation, compare related service records and merge only reviewed changes. Verify a second tenant remains unchanged. |
| Quarterly | Run full regional failover and failback under load. Measure service interruption, missing writes, recovery order, reconciliation and restored redundancy. |
| Every six months | Rebuild infrastructure from versioned definitions and approved keys, restore the minimum working platform and prove critical journeys. |

Before reconnecting any restored system, replay current offboarding, revocation, consent withdrawal and erasure records from protected sources. Invalidate stale sessions and caches. Verify tenant isolation, reservation counts, customer balances and the order, notification and settlement deduplication records. Match external captures, refunds and payouts against provider records before any retry.

For every drill, retain the backup ID, recovery point, start and finish times, data differences, affected scope, tester, approvals, unresolved issues and retest evidence. An unverified restore stays isolated.

### 21.3 Recovery objectives

These are **proposed regional recovery targets** for testing and RMZ agreement. Recovery time objective (RTO) measures time until the journey is usable again. Recovery point objective (RPO) limits how far recovered data can lag the disruption. Measure both from evidence in each exercise.

| Journey | RTO | RPO |
|---|---:|---:|
| Authentication and campus access | 15 minutes | ≤1 minute |
| SOS and emergency services | 15 minutes | ≤1 minute |
| Parking and visitors | 30 minutes | ≤5 minutes |
| Payments and financial transactions | 30 minutes | ≤1 minute |
| Food ordering and bookings | 60 minutes | ≤5 minutes |
| Administrative portals | 2 hours | ≤15 minutes |
| Analytics and reporting | 8 hours | ≤24 hours |

Shared dependencies inherit the tightest target of the journeys they support. Measure the lag of both primary instances, each regional replica, the audit stream and required queues. Apply stricter recovery priorities to the operational controls needed by critical roles. A missed target triggers a capacity or architecture review. No confirmed payment may disappear from reconciliation.

### 21.4 Failure and return to service

1. On a zonal incident, test local HA takeover, connection retry and duplicate-safe recovery. Keep the regional replicas available.
2. During a regional outage, stop admitting application traffic and pause writes, event publishers, consumers and jobs. Keep Delhi out of live rotation. Fence old writers and side-effecting tasks using an independently enforced control. Revoke obsolete application access and verify it cannot be used when the region returns. Record the last known commits, replication status, receive and replay lag on both instances. If fencing or data ownership is uncertain, use section 22.
3. Under incident-lead authority, [promote the ordinary cross-region replicas](https://docs.cloud.google.com/sql/docs/postgres/replication/cross-region-replicas) and rebind the writer endpoints. Never run dependent transactions across mismatched regional generations. Restore keys, rotate the active generation, attach the pre-staged Delhi backup plan after promotion and verify protection. Reconcile independent recovery points, restore current revocations and erasures, and confirm pending payments and access state. Keep jobs, outgoing messages and collections fenced.
4. Run private probes for identity, entry, SOS, reconciliation and idempotency without Redis. Once safe, switch the production route to Delhi, activate one generation of jobs, drain replay queues and restore the remaining workloads in order. Validate each user journey, observed RTO, RPO and backlog. Record capacity costs and the time until fresh backup protection is verified.
5. Rebuild Mumbai replicas and HA from the authoritative Delhi generation. Quarantine the former primary. Rehearse the reverse procedure, fence Delhi writes, catch up and validate before restoring the Mumbai route. Reinstate Delhi standby protection and zero routine traffic. Record the reason for each decision and all observed losses.

The four-hour P1 restoration or workaround commitment remains separate from the service recovery objectives. A 30-day month at 99.9% allows 43 minutes and 12 seconds of counted downtime. Track accumulated disruption during drills and live operation.

---

## 22. Campus connectivity and business continuity

A campus can lose connectivity while both Google Cloud regions remain healthy. Campus Operations owns the local response. Platform Operations distinguishes a site outage from a provider failure or regional outage. Before pilot launch, name a local incident lead, an alternate and the responsible partner for each campus. Rehearse approved procedures with the actual equipment and operating teams.

| Disruption | Immediate action | Evidence before normal operation resumes |
|---|---|---|
| Campus internet unavailable | Switch to a tested independent connection. Show the age of cached information and an offline indicator. Direct people to the site's approved continuity procedure. | Verify both routes, current time, permissions, event backlog and recovery of the affected clients. |
| Reader or visitor service unavailable | Follow RMZ’s approved staffed procedure. Keep gate observations separate from confirmation. Never weaken the visit policy during an outage. | Revalidate pending records. In the pilot only a successful reception check-in produces an alert. Verify one arrival per guest and no duplicate notices. |
| SOS, app or push delivery interrupted | Preserve independent emergency communications and the site's staffed response. Show a verified alternative contact when delivery cannot be confirmed. Maintain coverage across pilot and legacy tenants. | Confirm acknowledgement and response records, hand over open incidents and account for delayed messages. |
| Parking, valet or EV provider unavailable | Authorised staff may record a pending-payment exit. Retain session and payer references, valet custody and return PIN checks. Stop new reservations against uncertain capacity. | Verify authority, bill, bay and meter records before collecting. Issue one recovery request only for confirmed nonpayment. Escalate unresolved cases to Finance. |
| Payments or outlet POS unavailable | Stop new transactions that cannot be verified. Preserve existing order references and show pending status. Follow section 6.3 for paid orders. | Check provider status before replay. Confirm one order, charge, refund or delivery as applicable. |
| Booking, ticket or parcel authority unavailable | Leave exclusive actions unconfirmed. Do not issue a second reservation, admission or collection on the strength of a stale local record. | Recheck role, resource version and idempotency key against the authoritative owner. Flag conflicting history for review. |

**Reconnection.** Use the protected references and original attribution in section 7.4. Resolve server status before resubmission. Recheck current scope and record version. Resolve rejected, expired or conflicting items in an assigned case. Clear local references after acknowledgement or documented transfer. Preserve explicitly saved server work and require fresh acceptance for sensitive custody.

**Campus readiness test.** In M2, interrupt connectivity between gate entry and reception confirmation, rotate the operator and replay the scan. Repeat with a pending payment, a lost POS response and a contested booking by M4. Verify one effect per operation, an auditable exception list and functioning emergency communication throughout. A failed critical journey pauses expansion and triggers the agreed pilot recovery process.

---

## 23. Infrastructure cost model and budget monitoring

The [Mumbai-active calculator](../outputs/01a27a6e-0764-7151-a16d-c10705eecae4/RMZ-Google-Cloud-Reconciled.xlsx) includes the Phase 1 managed services agreed on 16 December 2026. It reconciles to the [15 December two-instance calculator](../outputs/01a27a75-3284-7ef1-b868-c910ae2f63ab/RMZ-Google-Cloud-Budget-4vCPU-Per-Primary.xlsx), which already replaced 390 managed exports with two daily instance backups. Preserve that workbook as the comparison. The original ₹4,97,043 export estimate is superseded. All amounts are estimates, subject to measured usage, region and RMZ’s billing terms.

### 23.1 Monthly baseline

| Component | INR per month before GST | Model coverage |
|---|---:|---|
| Core production at Mumbai rates | ₹1,83,349 | SQL, Cloud Run, networking, base messaging, storage, analytics and operations. Includes Cloud Armor at ₹15,903 for requests, policy and rules. |
| Mumbai redundancy | ₹59,430 | Zoned SQL standbys and warm application capacity |
| Delhi disaster recovery | ₹71,202 | Two ordinary async replicas, standby application capacity, replication, recovery copies and exercises |
| Instance backups and restoration | ₹13,982 | Protected Delhi vault, management, transfer, prior file versions and isolated drills |
| Compliance logging | ₹24,079 | Security and audit logs, extended retention and evidence processing |
| Mumbai HA Redis | ₹14,936 | One 2 GiB Standard Tier cache. Delhi bypasses Redis at recovery startup. |
| Cloud CDN, net | −₹1,946 | ₹11,542 gross less ₹13,488 of avoided direct delivery and load balancing |
| Analytics delivery and replay, incremental | ₹1,055 | Native export subscription, dead-letter traffic and seven-day source retention |
| Phase 1 managed services | ₹3,405 | Image scanning, synthetic monitoring and Cloud Run execution. Access and reporting controls have no separate fee assumed. |
| **Production** | **₹3,69,493** | No continuous Dataflow workers or normal Delhi application traffic |
| Development and staging | ₹33,791 | Separate non-production environments |
| **Expected recurring spend** | **₹4,03,284** | **₹48.39 lakh per year** |
| Reserve for peaks | ₹60,493 | 15% of unrounded recurring spend |
| **Planning budget before GST** | **₹4,63,776** | **₹55.65 lakh per year before rounding the monthly allowance** |

**Reconciliation.** The 15 December comparison starts at ₹4,46,662 per month. Removing Delhi Redis (₹14,936), continuous Dataflow (₹28,722) and the net Delhi traffic premium (₹4,181), then adding native analytics delivery and replay (₹1,055), brought the estimate to ₹3,99,879. The new services add **₹3,405 per month** or **₹40,864 per year**. The revised estimate remains ₹43,378 per month below the comparison. Both models include the same backup, redundancy and recovery provision.

The calculator adds unrounded charges before rounding the totals. Independently rounded rows can differ by ₹1. With illustrative 18% GST, recurring consumption comes to **₹4,75,875** before credits. This excludes the reserve and the **₹2,232** one-time backup transfer. See `Budget!D6` for recurring spend, `D8` for the budget with reserve, `D11` for the initial transfer and `D28` for the monthly addition. The rounded ₹4.65 lakh allowance includes contingency.

**Demand assumptions.** The estimate uses 200,000 registered users, 80,000 daily active users, 26 equivalent busy days, 100 external calls per active user-day, 208 million external calls and 312 million total Cloud Run requests per month. It assumes roughly 3 TiB internet egress, 500 GiB application files, 200 GiB application logs, 400 GiB audit and security logs and ₹93 per US dollar. Validate actual peaks, CPU time and log volume during testing.

**Instance backup costs.** Both primaries together hold an estimated 300 GiB. With 15 GiB of daily changes, 35 daily recovery points use an estimated 810 GiB at steady state. At [Backup and DR rates](https://cloud.google.com/backup-disaster-recovery/pricing), vault storage and management cost ₹8,588. Sending 450 GiB of changes over 30 days costs ₹3,348. Earlier file versions and temporary restore capacity add ₹2,046. The first full transfer costs **₹2,232 once**. The monthly baseline assumes local Delhi restores. Enter measured cross-region restoration volume in `Drivers!C39`. Check billed backup space, extra release copies and transfer volume after a full retention cycle.

**Service and traffic assumptions**

| Driver | Starting assumption and what to verify |
|---|---|
| [Memorystore for Redis](https://cloud.google.com/memorystore/redis/pricing) | 2 GiB in Mumbai at US$0.11 per GiB-hour for 730 hours. Test hit rate, eviction and DB headroom during cache bypass. |
| [Pub/Sub export](https://cloud.google.com/pubsub/pricing) | The existing 500 GiB/month ordinary throughput allowance includes 100 GiB for the RMZ consumer in place of the former Dataflow read. The remaining 400 GiB covers 100 GiB of source publishing and 300 GiB of other ordinary traffic. Model 100 GiB of unique analytics events plus 1 GiB of corrected replay to BigQuery at US$50/TiB, with no free export tier. BigQuery storage and queries remain in core. |
| Dead-letter and retention | Add 3 GiB of basic handling for 1 GiB each of forwarding, triage read and corrected publish at US$40/TiB after the existing shared free allowance. Keep 100 GiB/month of unique source events for seven days, averaging 23.33 GiB at US$0.27/GiB-month. Model triage within 24 hours, measure longer backlogs separately and keep replay scoped to the affected sink. |
| [Cloud CDN](https://cloud.google.com/cdn/pricing) | Serve only approved public assets from a Cloud Storage origin. Model 40% of outbound bytes (1,219 GiB), 90% hits by bytes and 80 KiB per lookup. These lookups are separate from application API calls. Reprice remaining direct delivery by tier and retain origin processing on misses. With zero hits this line would cost ₹1,114. |
| Regional traffic | Normal Delhi application traffic is zero. Keep SQL replication, backup transfers, tests and standby infrastructure in their own lines. Measure the temporary cost of failover compute, cache, replay and failback separately. |

**Exclusions.** The estimate excludes paid mobile build and diagnostic services, external identity and messaging providers, transaction fees, map licences, site equipment, independent assessments, engineering support and optional Google support. RMZ pays approved infrastructure and provider charges directly. An estimate grants no spending authority. Incremental analytics destination fees, egress or consumer capacity above the modelled allowance, load from adaptive polling beyond forecast, prolonged retention and exceptional recovery jobs require validation. Verify the 100 GiB assumption against a screen and action sample before procurement.

**Phase 1 managed services.** The following charges are included once in production. See [section 25.1](#251-managed-service-recommendations) for responsibilities and acceptance checks.

| Service | Monthly increase before GST | Calculation |
|---|---:|---|
| [Organization Policy](https://cloud.google.com/products/organization-policy/pricing), IAM Policy Simulator and Privileged Access Manager | ₹0 estimated | Assume no separate licence for basic [IAM](https://cloud.google.com/iam/pricing) use. Confirm account terms and track audit volume within the logging allowance. |
| [BigQuery row policies and dynamic masking](https://docs.cloud.google.com/bigquery/docs/editions-intro) | ₹0 estimated | Use on-demand pricing. Query and storage charges remain in core. Validate actual bytes billed. |
| [Binary Authorization for Cloud Run](https://cloud.google.com/binary-authorization/pricing) | ₹0 | No separate enforcement fee. |
| [Artifact Analysis](https://cloud.google.com/artifact-analysis/pricing) | ₹2,418 | 100 distinct image digests at US$0.26 per initial automatic scan. Count the same digest once across regions. |
| [Synthetic monitoring](https://cloud.google.com/stackdriver/pricing) | ₹966 | One check every five minutes for 730 hours gives 8,760 executions. Assume all 100 free account executions are available. Price 8,660 at US$1.20 per 1,000. |
| [Cloud Run for the monitor](https://cloud.google.com/run/pricing) | ₹21 | All 8,760 calls run for one billed second each at 1 vCPU and 0.5 GiB in Mumbai. Include requests, CPU and memory before shared credits. |

The model keeps the existing US$50 monthly allowance for metrics, tracing and uptime checks. It adds the full synthetic test cost separately until the first bill establishes any overlap. In `Drivers`, update the new image count in C66, monitored journeys in C69, interval in C70, remaining free executions in C71 and runtime in C73. `Bridge` rows 49–58 show the monthly charges and annual total. Reconcile actual scans and checks after the first billing cycle.

### 23.2 Monitoring and decisions

- **Platform and Finance** label and report spend by project, environment, region, service and owner. Reconcile the billing export to the calculator monthly. Track cost per active user, gate decision, order, GiB of protected backup data and GiB of logs.
- **Proposed thresholds** for the alerts-only budgets are 50%, 75%, 90% and 100% of the approved monthly allocation, plus a forecast alert at 100%. Send the forecast and variance to the named budget owners. [Budget alerts](https://docs.cloud.google.com/billing/docs/how-to/budgets) do not automatically cap spending.
- **Respond to overruns** by isolating the driver. Review non-production schedules, backup changes, cache misses, query scans, Pub/Sub volume and network demand. Preserve required logs, critical capacity and recovery coverage. Record changes and rerun affected tests.
- **After 60–90 days** of measured use, compare on-demand pricing and commitments against the sustained baseline. Validate the full critical workload in either region before reducing capacity. Obtain separate approval for any financial commitment.

---

## 24. Requirements and acceptance register

Source page keys use **P** for the approved Campus App PRD v3, **W** for Experience Walkthrough v8 and **Q** for the [delivery proposal](../outputs/RMZ-Campus-App-Proposal.pdf). Use section 4 for service ownership, section 7 for clients, section 8 for providers and section 15.1 for the 13 production conditions. Q15 identifies additional permitted role and application combinations. Allocate the cases below to test suites with stable IDs such as `PRD-03` and `W-08`. Store actor, campus, tenant, permission, client, owner, provider version, expected and actual outcome, release, environment, reviewer and evidence link. Initial result for every case is **unverified**.

### 24.1 Forty capabilities by primary milestone

Every relevant case includes one expected success, one denied or invalid action, a control in an unaffected scope and a retry or interruption where applicable. Treat an approved simulation as a separate evidence type. Retest shared functions as later milestones make them usable.

| PRD | Stage | Capability | Pages | Required result |
|---:|---|---|---|---|
| 1 | M1 | Identity | P4, W1, Q3 | Sign in by OTP and unique code. Resolve invited, bulk and domain records to one person without merging unrelated people or collecting contact data for the code-only path. |
| 2 | M1 | Tenant setup | P3–4, Q3 | Register a tenant, appoint its first admin and verify the admin cannot manage another tenant. |
| 3 | M1 | Employee onboarding | P4, W4, Q3, Q17 | Exercise code, individual, bulk and company-domain enrolment, with three verification levels. Correct or skip invalid rows, retry without duplicates, handle site-admin exceptions and verify one-step exit in both systems. |
| 4 | M1 | Consent | P4, P12, Q3 | Employee and visitor can view, change and withdraw purpose-specific choices. Verify access, deletion, downstream acknowledgements and restored-state protection. |
| 37 | M1 | Notifications | P9–11, Q10 | Verify all four channels, including sender and domain, retry and suppression after sign-out. Deliver a stale notification after reassignment and check there is no former-user preview or access. |
| 42 | M1 | Permissions | P9, P12, W4, Q3 | Configure one tenant with different campus verification rules and role scopes. Revoke one duty during an active shift, retain unrelated duties and confirm no stale cache or notification access. Require MFA for every administrator. |
| 5 | M2 | Campus pass | P4, P10, W1–3, Q3 | Use one campus pass at parking, gate and turnstile. Exercise rotating QR, NFC and both Wallet types with compatible readers. Verify one entry event appears in the app and a revoked pass fails. |
| 6 | M2 | Self-parking | P5, P10, W2–3, Q3 | Test FASTag, plate and same-pass fallback. Check automatic fee, no separate ticket, visitor link or host billing, pending release, later confirmation, recovery and escalation without double debit. |
| 7 | M2 | Valet | P5, W6, Q3 | Test employee and guest drop-off, recorded bay, advance request, rejected wrong PIN, return and a single automatic fee. |
| 8 | M2 | Parking allocation | P5, W4, W7, Q3 | Race fixed and flexible assignments at one tenant’s quota. Show availability per level, deny excess and return a freed bay to the correct pool. |
| 9 | M2 | EV charging | P5, P11, Q3 | Complete availability, booking, charge, payment and reconciliation at an equipped site. Exercise interruption and last-slot contention. |
| 10 | M2 | Visitor passes | P5, W2–5, Q3 | Test individual and mixed group arrivals. Count one reception-confirmed arrival and host alert per person despite retries. After checkout deny entry but permit only outstanding operations. |
| 11 | M2 | Cabs and deliveries | P5, P10, W5, Q3 | Employee pre-approves a cab or courier. Security matches the scoped pass and rejects expired, revoked or unrelated arrivals. |
| 12 | M2 | Parcels | P5, W5, Q3 | At the gate and desk, require the intended employee’s explicit approval. Verify one code-based collection across shifts, deny an unrelated employee and audit lost or expired codes. |
| 30 | M2 | SOS and patrols | P8, W5–6, Q17 | Employee and web visitor each initiate help in one tap. Trace acknowledgement, location or fallback, response and closure to supervisor. Verify checkpoint evidence and role limits. |
| 31 | M2 | Emergency alerts | P8, Q3 | Send a controlled campus-wide drill including active visitors and both pilot and legacy cohorts. Verify intended reach, failed-delivery handling and no other campus recipients. |
| 13 | M3 | Food ordering | P6, P10, W3, Q4 | Invited guest opens an outlet QR without installation or registration. Test same-page live menu, UPI, card and other supported methods, POS status and SMS or WhatsApp pickup code. Collect once, never pay at the counter. Test pickup for employees too. |
| 14 | M3 | Desk delivery | P6, W7, Q4 | Ready desk order creates one job. Verify pickup, destination, live progress, custody transfer, failed handover and one Delivered action with no recipient proof requirement. |
| 15 | M3 | Outlet management | P6, P10, W8, Q4 | Verify every outlet POS supplies prices, stock and menu, takes its own orders and returns status. Owner sees only its sales, orders and payouts and can publish offers. |
| 16 | M3 | Retail and pop-ups | P6, Q4 | Non-food and pop-up listings include hours and active offers. Exercise closed premises and expired offers. |
| 17 | M3 | Deals and ads | P6, Q4 | Verify outlet and brand offers and paid placements for intended audiences. Check tenant and content permissions. |
| 32 | M3 | Payments and payouts | P8, P10, W8, Q4 | Exercise automatic outlet and organiser splits, adjustments and refunds. Verify idempotent callbacks and partial dispute treatment against provider evidence. |
| 33 | M3 | Vouchers | P8, W4, Q4 | Tenant issues discount and free-use vouchers for food, parking and amenities. Test zero and residual balance, expiry, concurrent redemption and recovery. Retest amenities in M4. |
| 34 | M3 | Meal cards | P8, P12, Q4 | Accept an eligible meal card, display a decline and retry without duplicate charge. Prove a new provider fits the existing contract. Keep the stored-value wallet deferred. |
| 35 | M3 | Rewards | P8, Q4 | Earn points through use, spend at an eligible outlet and verify balances after retry, cancellation and refund. |
| 36 | M3 | Reconciliation | P8, W8, Q4 | Match orders, refunds, transfers, RMZ share and settlements to daily Finance totals. Documented balances carry forward. Unexplained gaps block closure. Only disputed amounts stay held. |
| 18 | M4 | Smart home | P7, W2–3, Q5 | Change time of day, permissions and live activity. Confirm the most relevant action updates without a full refresh and access stays prominent. |
| 19 | M4 | Wayfinding | P7, P11, W3, Q10 | Recommend a provider after employee and visitor web trials across buildings and floors to rooms, outlets and amenities. Test restricted routes and denied location. |
| 20 | M4 | Amenities | P7, W3, Q5 | Verify courts, rooms and gyms, paid and voucher paths, exclusive inventory and legacy ownership. Expired holds always reverse late payment once, even if inventory becomes available again. |
| 21 | M4 | Wellness | P7, Q5 | Book and cancel a class, shower and locker. Check capacity and release, including concurrent requests. |
| 22 | M4 | Service requests | P7, W5, W7, Q17 | Employee and tenant admin raise problems. Lobby assigns work, Facilities records progress and evidence, requester tracks closure and can rate it. |
| 23 | M4 | Lost and found | P7, Q5 | Employee and guest report and claim items. Reception or Security verifies ownership, denies invalid claims and records one return. |
| 24 | M4 | Help desk | P7, Q5 | Employee and tenant admin request help. Lobby resolves the conversation or ticket with permission checks and history. |
| 25 | M4 | Shuttles | P7, Q5 | Site admin edits a timetable. Only employees of the relevant campus see the updated shuttle schedule. |
| 26 | M4 | Events | P7, W1, W8, Q5 | Create, register and check in for free and paid events using the campus entitlement. Race two doors for one admission. Deny unregistered, cancelled, wrong-event and refunded tickets. |
| 27 | M4 | Organiser management | P7–8, W8, Q5 | Organisers see their own sales, bookings, agreed terms, refunds and payout dates. Check one settlement under those terms and no cross-organiser access. |
| 28 | M4 | Community | P7, W8, Q5 | Publish targeted news, announcements, polls, surveys and event galleries. Capture permitted responses and verify visibility. |
| 29 | M4 | Ratings | P8, W5, Q5 | Rate outlets, events and services. Validate permitted recipients, including Facilities and lobby staff, and deny unrelated partners. |
| 40 | M4 | Reports and insights | P9, P12, P14, Q5 | Reconcile tenant, outlet and organiser reports and exports. Match every agreed screen and key action to both RMZ destinations, with missing, delayed and duplicate event checks. RMZ owns its dashboards. |
| 41 | M4 | Content controls | P9, W8, Q5 | Preview, target, schedule, revise and withdraw home content, offers, banners and news. Verify invalidation on stale replicas and exclude unrelated tenants. |

### 24.2 Twenty-four experience journeys

These rows follow the walkthrough’s page 9 summary. Persona numbers correspond to PRD pages 1–2. The security role includes guards and supervisors. For each task capture step count, taps, elapsed time, interruptions, accessibility outcome and device. Compare with the example and approved design. The walkthrough’s names, volumes, timings and layouts are illustrations. They become acceptance thresholds only when agreed with RMZ.

| Task | Persona and task | W page | Surface | Usability and behaviour |
|---:|---|---:|---|---|
| W-01 | 1 · Employee sign-in | 1 | Employee | Invite, code, consent and ready pass with Wallet option. Avoid redundant forms. |
| W-02 | 1 · Park and walk in | 2 | Employee | Same pass if no FASTag, visible parking and gate status, automatic exit receipt. |
| W-03 | 1 · Invite one | 2 | Employee | Enter contact or select an eligible recent guest, choose time and send. Observe one reception alert. |
| W-04 | 1 · Invite a group | 2 | Employee | Paste or upload roster once, correct errors, choose common time and place, see individual delivery and safe re-invite. |
| W-05 | 1 · Lunch and court | 3 | Employee | Show live meal-card order and paid court booking together. Track taps to both actions. |
| W-06 | 2 · Arrive by link | 3 | Visitor Web | No signup. Reuse pass for parking, reception and directions to meeting location. |
| W-07 | 2 · Order at outlet | 3 | Visitor Web | Menu and prices agree with the app. Pay and collect from one guest session. |
| W-08 | 3 · Bulk onboarding | 4 | Tenant Portal | Rehearse the sample with 4,000 rows, 12 issues and 3,988 valid invitations. Correct or skip errors, test no-PII alternative. |
| W-09 | 3 · Company settings | 4 | Tenant Portal | Review fixed and flexible allocation, regular visitors and recurring vouchers. Check immediate changes and team usage reports. |
| W-10 | 3 · Offboard | 4 | Tenant Portal | Review one leaver and a list. Display separate pending and verified outcomes for revocation, cancellations and restored inventory. |
| W-11 | 4 · Verify employees | 4 | RMZ Portal | Review exceptions by tenant, approve or reject and limit operator assignment to its actual resource. |
| W-12 | 5 · Lobby oversight | 5 | Front Office and RMZ Portal | Tower-specific combined open requests and bookings, overdue flags, assignment and closure feedback. |
| W-13 | 6 · Reception | 5 | Front Office and RMZ Portal | Expected guests, group progress, one alert after successful check-in, parcel approval and single collection. |
| W-14 | 7 · Gate and patrol | 5 | Security | Surface exceptions without a feed of routine entries. Verify any scoped pass, pre-approved arrivals and checkpoint evidence. |
| W-15 | 7 · SOS | 6 | Security and RMZ Portal | Guard accepts, sees location or fallback, supervisor follows response and reviews automatic incident history. |
| W-16 | 7 · Supervisor | 6 | RMZ Portal | One view of gates, on-duty guards, rounds, incidents and response times. Verify access separation and daily reporting. |
| W-17 | 8 · Valet | 6 | Parking & Valet | Plate and campus identity, bay, customer PIN, advance retrieval and automatic charge. |
| W-18 | 9 · Parking staff | 7 | Parking & Valet | Live free bays by level, tenant usage and unreadable-plate recovery using the same pass. |
| W-19 | 10 · Runner | 7 | Delivery Runner | One active pickup and destination at a time, clear desk details and one-tap delivery evidence. |
| W-20 | 11 · Facility team | 7 | Facilities | Prioritised jobs, location, progress, proof, closure notification and rating. |
| W-21 | 12 · Content | 8 | RMZ Portal | Tenant targeting, schedule and same-day views, taps and redemptions. |
| W-22 | 13 · Finance | 8 | RMZ Portal | Daily report from traceable collections, payouts and retained share. Include the approved exception rules. |
| W-23 | 14 · Outlet staff and owner | 8 | Partner Portal and own POS | Prepare in existing POS, publish an offer and see own sales, ratings and payouts on a phone. |
| W-24 | 15 · Event organiser | 8 | Partner Portal | Create, track live bookings and sales, scan the same campus entitlement and confirm payout timing under effective terms. |

Use the examples as repeatable exercises. Try first sign-in in three steps within a minute, one invitation in 20 seconds, 25 invitations in about two minutes, lunch in three taps and a court in two. Compare app-free ordering against about a minute and the 4,000-row bulk upload against about ten minutes. Capture time per valet handoff with the under-a-minute example. Record delays caused by network, partner, permission or design separately.

## 25. Architecture review decisions

| Recommendation | Disposition | Design decision and evidence |
|---|---|---|
| 1 · Regional routing | Adopt | Serve normal traffic in Mumbai only. Use separate backend routing and controlled promotion for warm Delhi. Measure the ≤300 ms gate target from site networks. Sections 3, 17 and 21. |
| 2 · Streaming and backups | Adopt with changes | Use native BigQuery delivery with replay and an independent RMZ analytics path. Retain both daily instance backups and PITR. No scheduled logical dumps. The old managed exports were already removed. Sections 17, 21 and 23. |
| 3 · SQL, isolation and revocation | Adopt with changes | Bind RLS inside a transaction. Move large reports to BigQuery. Redis can reject stale versions but cannot positively authorise against a potentially outdated cache. Sections 4 and 5. |
| 4 · Mobile updates | Adopt | Use push plus scoped conditional polling and cursor recovery. Avoid persistent gateway WebSockets. Consider a dedicated stream only with measured need. Section 16.4. |
| 5 · UI and testing | Adopt with checks | Standardise NativeWind v4, FlashList, a shared scanner adapter, headless component tests and Maestro. Limit camera access to scanning features and verify the pinned Expo build. Sections 10 and 16. |
| 6 · Arrival modes | Preserve the pilot rule | Only reception confirmation can alert the host during the initial rollout. Design an explicitly approved, default-off direct-entry option. Section 6.1. |
| 7 · Runtime, ownership and SLA | Adopt with changes | One reviewed Node runtime (24.10.0 today, coordinated 22 migration pending), a tested identity migration and exclusive ownership for 13 services and ten clients. Keep availability measurement from the pilot. A contractual delay requires written RMZ agreement. Sections 2, 3, 11–13. |

### 25.1 Managed service recommendations

**Phase 1 decision, 16 December 2026.** Include the controls below in the delivery plan and [cost model](#23-infrastructure-cost-model-and-budget-monitoring). Platform and Security own the cloud controls. Reporting owns access to analytics. Operations owns the synthetic check. Record test evidence and applicable RMZ approvals before live use.

| Phase 1 checkpoint | Managed service or feature | Required evidence |
|---|---|---|
| M1 project setup | [Organization Policy](https://docs.cloud.google.com/organization-policy/reference/org-policy-constraints) and [IAM Policy Simulator](https://docs.cloud.google.com/iam/docs/service-account-types) | Restrict new public Cloud SQL addresses, user-managed service account keys and automatic Editor grants. Recheck the [development project’s recorded Editor grant](../outputs/RMZ-Google-Cloud-Services.md). If still present, simulate narrower permissions and verify builds and service access before removing it. |
| M1 restore exercise | [Privileged Access Manager](https://docs.cloud.google.com/iam/docs/pam-overview) | Use approved, time-limited Google Cloud access for the first isolated database restore. Require a reason, separate approver, audit record and verified expiry. Keep decryption permissions separate. In-app support still needs the scoped reveal controls in section 18. |
| Before sharing reports | BigQuery [row access policies](https://docs.cloud.google.com/bigquery/docs/row-level-security-intro) and [dynamic masking](https://docs.cloud.google.com/bigquery/docs/column-data-masking-intro) | Test two tenants on the same campus and one tenant across campuses. Confirm that queries and exports expose only authorised rows and columns. Where a service account is shared, enforce the caller’s scope in the reporting service and restrict raw table access. |
| Before production releases | [Binary Authorization for Cloud Run](https://docs.cloud.google.com/run/docs/securing/binary-authorization) and [Artifact Analysis](https://cloud.google.com/artifact-analysis/pricing) | Tie image approval to the scan and independent review of that digest. Demonstrate rejection of an unapproved image and successful rollback to a previously approved digest in both regions. [Cloud Run enforcement is free](https://cloud.google.com/binary-authorization/pricing). Record the digest, scan result and approver. |
| Before the pilot | [Cloud Monitoring synthetic monitors](https://docs.cloud.google.com/monitoring/uptime-checks/introduction) | Use a synthetic tenant every five minutes to check the [entry history API](../packages/contracts/access-and-safety/index.ts) in Mumbai. Expect an empty result and verify that a failed check alerts Operations. Keep real credentials and records out of test logs. Confirm [execution and runtime costs](https://cloud.google.com/monitoring) and test on-campus latency separately. |

#### Outside Phase 1

Keep [Sensitive Data Protection](#183-sensitive-data-protection-deferred-beyond-phase-1), VPC Service Controls and Security Command Center out of Phase 1 scope and costs. Revisit them after Phase 1 under the stated conditions.

| Review point | Managed service | Evaluation |
|---|---|---|
| After integration paths are known | [VPC Service Controls](https://docs.cloud.google.com/vpc-service-controls/docs/dry-run-mode) | Start in dry run around BigQuery and protected Storage buckets. Confirm an unapproved export is flagged and approved analytics, backup and recovery flows still work. [Cloud SQL coverage](https://docs.cloud.google.com/vpc-service-controls/docs/supported-products) is limited to the Admin API. Retain private database connectivity and PostgreSQL controls. |
| After a residency review | [Security Command Center](https://docs.cloud.google.com/security-command-center/docs/data-residency-support) | Consider central visibility into cloud risks across RMZ projects. Google’s published residency choices for findings omit India. Review the metadata and permitted processing locations with RMZ Security before considering activation. |

## Planning status

| Item | Status |
|---|---|
| Source review | 40 capabilities, 15 personas, 24 walkthrough tasks, ten integration categories and 13 production conditions mapped. |
| Architecture | Six review gaps addressed in the plan. All 13 services have [PostgreSQL storage and recovery tests](architecture/POSTGRES.md). Populated database upgrades, live deployment bindings and operational controls require separate evidence. |
| Technology | React Native with Expo SDK 58, Next.js and Fastify using shared strict TypeScript. Use the active pins and coordinated migration plan in section 3.1. |
| Budget | Phase 1 controls and their usage assumptions are included in the reconciled calculator. Confirm billed usage, rates and remaining free allowances after launch. |
| Existing work | The [Employee study](assurance/EMPLOYEE_DESIGN.md) informs the ten browser experiences and installed app designs. The standalone Employee preview uses fictional data. The visual direction remains open. Verify the selected design, hardware, branch protection and hosted CI separately. |
| Delivery | Wave 0 records and the 22 Wave 1 workstreams are available locally. Wave 2 includes application builds and database journeys for access, reception, bookings, commerce, [guest services after checkout](architecture/POSTGRES.md#guest-access-after-checkout), migration and analytics. [Open items and results](STATUS.md) separate engineering checks from RMZ acceptance. |

Continue from the [implementation status](STATUS.md) and [acceptance register](assurance/README.md). Preserve the reviewed runtime and design boundaries. A pilot requires independent evidence and approval under sections 11 and 15.
