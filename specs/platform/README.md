# W22 · GCP platform specification

Wave 1, version 1.0.0. [Deployment matrix](platform.json) · [Recovery and continuity](recovery.md) · [Readiness gates](readiness.md) · [Master plan](../../docs/MASTER_PLAN.md#17-google-cloud-resources-sizing-and-traffic)

The matrix specifies normal production topology and proposed test targets. It contains no deployment credentials or live observations. From the repository root, check it offline with the pinned Node runtime.

```sh
node --permission --allow-fs-read=. --test --test-isolation=none specs/platform/platform.test.mjs
```

These checks validate the design and reject synthetic policy violations. All infrastructure, load, provider, migration, compliance, physical-device and RMZ acceptance evidence remains open.

## Deployment matrix and Terraform boundaries

Use the JSON names as stable workload keys for the future Terraform modules. Keep each environment's state, network, service accounts, billing labels, signing material, secrets, regional KMS keys and approval path separate. Protect versioned state outside application access. Never put secret values in source or plan output.

| Boundary | Inputs and resources | Proof required before use |
|---|---|---|
| Projects | `rmz-campus-dev` for synthetic development, `rmz-campus-nonprod` for isolated rehearsal, load and staging, `rmz-campus-prod` for authorised live workloads | Compare IDs, network routes, default identities, deployment grants, keys, log locations, budgets and deny cross-environment access. Keep synthetic Firebase sign-in in dev. |
| Security and recovery | Two separate proposed RMZ projects. Security controls immutable evidence and alerts. Recovery administrators control backup plans, vaults and restoration. | Set India default logging before provisioning. Verify actual placement, deletion denial to application administrators and independent recovery of keys. RMZ supplies project IDs and owners. |
| Network and edge | Certificate Manager, Application Load Balancer, Cloud Armor and separate serverless regional backends. Route web hosts to their Next.js apps and API requests to Fastify `api-edge-bff`. | Only Mumbai in the normal route. Deny direct public Cloud Run ingress. Authenticate internal callers and callbacks separately. Require approved regional endpoints and tested DNS cutover if global edge processing lacks clearance. |
| Compute | Cloud Run Gen2 with independent digests for the gateway, four web apps and all 13 Fastify services. Scope runtime identities by environment, region and workload. | Stage the same digest in Delhi. Keep minimum instances only for its gateway, Identity and Access/SOS. Other Delhi revisions start at zero. Permit private readiness probes without opening application SQL pools or dispatching work. |
| SQL | Each service row maps to one private database. Only its non-owner runtime role `app_<database>` and separate controlled migration role receive the required rights. No gateway or web SQL grants. | Deny public and foreign access. For each runtime role try reading and writing every other database. Confirm private endpoints and match each writer, zonal standby and ordinary Delhi replica to the same per-node shape. |
| Storage and cache | India buckets for assets, restricted objects, map bundles and temporary exports. Cloud CDN only for approved public static assets. One Mumbai HA Redis, 2 GiB. | Exclude authenticated responses, links, passes and visitor data from shared caches. Test expiry and revoked access. Lose Redis entirely during a combined peak and after regional promotion. |
| Messaging | Regional Pub/Sub storage, controlled endpoints, Cloud Tasks, Scheduler and Cloud Run Jobs. Bind outbox publishers, consumers, retries and jobs to one fenced generation. | Prove denial on a stale generation, including after reconnection. Inspect load balancer, service, SQL and queue evidence for zero normal Delhi work. Replication, protected backups and readiness probes remain active. |

The initial five/eight service placement and Mumbai warm set are candidates for combined load testing. Set per-primary connection ceilings from measurements. Sum each revision's maximum instances × pool size, including overlapping revisions, jobs and workers. Add reserves for failover, administration, grant checks and payments. Reject a rollout above either limit. Shed reporting work first and direct large queries to scoped BigQuery views.

## Isolation on every path

1. The gateway authenticates clients. The owner independently verifies principal, grant version, session, app, tenant, campus, role, duty, resource and operation against trusted records. Require admin MFA. Redis can deny old versions. Confirm every protected allow with Identity on the active writer, even on a cache hit or a 304. On timeout, deny and expose staffed alternatives and emergency contacts.
2. Use one transaction and connection for the verified `set_config(..., true)` scope and all SQL, including reads, jobs and replay. Force RLS for reads and writes without owner or bypass privileges. Check outlet, organiser, tower or custody restrictions as applicable. Test absent scope, a foreign insert, a tenant-changing update and reuse after commit, rollback, cancellation and error.
3. Commit the change, scoped idempotency digest and outcome, audit and outbox together. Recheck the originating grant and active generation immediately before irreversible work. Deduplicate effects by business key across actors. Resolve uncertain commits by status under fresh authority. Use a narrow service identity for mandatory reversals. Test stale grants with dropped invalidations, a changed payload on the original key and two competing claimants.
4. Publish minimal versioned business events separately from gateway-validated client actions. Use an India raw table via a native BigQuery subscription and an independent RMZ analytics subscription. Deduplicate by event ID, order by entity version and quarantine conflicts. Recheck current rights for reports and audited expiring exports, constrain scans and show freshness. Break each sink's schema or permissions separately. Alert on lag, backlog age and delivery gaps even without a dead letter. Replay only the affected sink within seven days and reconcile unique IDs in both.

## Change control

Follow [the existing CI gates](../../docs/CI.md) with Node 24.10.0, pnpm 11.25.0 and frozen installs. Keep verification identities short-lived and read-only for reviewed evidence. Separate build, approval, deployment and rollback authority.

- **Develop** with `pnpm check`. Review changed paths against registered owners. For future Terraform run formatting checks, validation and reviewed environment plans. Compare planned resource identities, locations, backends, schedules, grants and counts to the matrix before any authorised apply.
- **Integrate** with `pnpm ci:verify` and preserve restricted tests, session isolation and device requirements. Require clean regeneration, previous-client compatibility, dependency, source and secret scans, ≥80% line coverage per component including unexecuted source and 100% critical journeys. Verify hosted branch protection using an intentionally failing isolated change. Obtain independent human review and recorded RMZ approval for critical changes.
- **Promote** only after `pnpm ci:release`, reviewed physical reports, provider and migration clearance and explicit release authority. Record revision, Artifact Registry digest, backward-compatible migration, prior compatible digest and rollback owner. Revert one workload under load and verify other revisions, revocations and pending effects. Keep six separate Expo identities, native runtimes, signing paths and store releases. Rebuild on native changes.

Hosted enforcement, Terraform implementation and release are separate work. The lead owns shared policy changes.
