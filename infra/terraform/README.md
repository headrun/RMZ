# RMZ Google Cloud environment

This Terraform root consumes the [W22 matrix](../../specs/platform/platform.json). It describes one production or isolated non-production environment in normal operation. The [acceptance gates](../../specs/platform/readiness.md) and [recovery procedure](../../specs/platform/recovery.md) remain in force. No backend, provider credentials, live variable files or deployment command are included.

## Local verification

From this directory use the provider lock and a clean environment without cloud credentials. Initialization downloads the public provider. Tests replace **all three** Google provider configurations with mocks. Every run uses `command = plan`.

```sh
export CHECKPOINT_DISABLE=1
terraform fmt -recursive -check
terraform init -backend=false -lockfile=readonly
terraform validate
terraform test
```

The [test suite](tests/topology.tftest.hcl) uses synthetic project IDs, hosts, digests and pool ceilings. Its two positive plans cover bootstrap and the post-migration configuration. Rejection cases exercise shared custody, mixing environment projects, unpinned images, overlapping rollout saturation, gateway database access, wildcard hosts and invalid writer generation. Test values are fixtures only.

## Scope and prerequisites

| Area | Configuration | RMZ verification still required |
|---|---|---|
| Administration | `deployment` supplies three projects and project-local deployment identities. Provider aliases impersonate separate recovery and security deployers. | Verify IDs, workload number, project IAM, service agents, API enablement, quotas and least-privilege impersonation. Protect and isolate state per environment before any authorised operation. Provider state may contain generated Redis authentication data. |
| Network | Private VPC, two regional Run subnets, private services peering, Mumbai-only NAT and a Delhi deny-egress firewall. Proposed CIDRs are 10.40.0.0/20, 10.41.0.0/20 and 10.42.0.0/16. | Review address overlap, NAT cost, approved outbound destinations, private Google access, DNS, image availability during regional loss and actual traffic logs. NAT provides no destination allowlist. |
| Frontend | `edge` names an existing Armor policy and four distinct hosts. Five Mumbai-only serverless NEGs feed the URL map. API traffic goes to the BFF. No shared caching. | Configure approved HTTPS frontend, invoker identity, certificates, DNS and public asset CDN separately. IAM checks stay enabled. There is no anonymous invoker binding or live public route. |
| Runtime | `release` supplies each workload's regional Artifact Registry digest, instance limit and SQL pool size. The same digest is staged in both regions. Delhi has three warm services, no ingress backend, disabled default URLs, zero SQL pool limits, no runtime database grants and no publisher grants. | Verify immutable image provenance, private invocation and runtime handling of the environment variables in [compute.tf](compute.tf). A 100% revision weight selects the image **within** a regional service. The URL map admits only Mumbai. |
| Authority | Only Mumbai receives `authority_generation`. Separate service accounts scope every workload and region. Additional call paths require reviewed per-service invocation grants. | An independent authority must fence stale generations at every commit, consumer, job and external effect. Runtime checks, worker leases and promotion are separate work. Never use a variable change as a failover mechanism. |
| SQL | Two private Enterprise PostgreSQL 16 HA writers, ordinary asynchronous Delhi replicas and 13 databases. Each `sql_limits` ceiling covers two concurrent revisions, worker pools and reserves. | Measure actual capacity, concurrent revisions, failover and cross-service denial. Initially leave `provisioned_database_roles` empty. A separate migration identity must revoke PUBLIC access, enforce RLS and create restricted non-owner roles. Add only independently verified service keys for IAM database logins. |
| Recovery | Two enhanced associations use the Mumbai plan and protected Delhi vault. Delhi's pre-staged plan is unattached. No scheduled logical or offloaded exports. | Verify the cross-project vault agent, resource identifiers, transition from bootstrap PITR to enhanced protection, and absence of duplicate schedules or drift after association. Confirm exactly two daily points, 35-day retention, seven-day PITR and independent key access. Exercise isolated restore, fenced promotion, re-protection and failback. |
| Analytics | Regional Pub/Sub source, native raw BigQuery delivery and independent RMZ pull subscription. Each sink has its own dead-letter topic, triage subscription and delivery grants. Supply approved `analytics_retention_days`. | Prove service-agent permissions, metadata compatibility, end-to-end receipts, replay and backlog alerts. Implement governed views, deduplication and the RMZ consumer separately. Use approved regional endpoints. |
| Evidence | Security and audit log sinks target separate regional buckets in the security project. Retention starts at 180 and 365 days. | Verify default log locations, Data Access categories, pgAudit extension, event delivery, redaction and retrieval. Leave `lock_reviewed_logs` false until the schedule and irreversible lock receive approval. |

The module excludes project creation, secret distribution, encryption-key lifecycle, business queues and schedules, disaster orchestration and service-specific adapters. No test here measures live routing, cost, durability, performance, legal compliance or service acceptance.
