# Private service runtime

This package composes one of the 13 private Fastify services. It selects the
matching `createPostgresService` factory from the generated contract domain.
Each process needs its own writer pool, repository key and deployment adapter.
The HTTP interface exposes only the owning domain's contract operations and
authenticated readiness. Workers, migrations and the public gateway run separately.

## Deployment module

Supply a trusted, operator-controlled ES module on a read-only local mount. Its
named export `createDeployment(service)` must return a fresh `Deployment` for
the selected service. Declare the result as `Deployment<'workplace-services'>`
or the corresponding domain type to check the exact options at build time.
Use the same ESM dependency graph as the runtime for error types. The packaged
entry additionally supplies runtime bindings and the expected writer generation
as its second argument. See [the packaging entry](../../tools/release/boot.mjs).

| Field | Deployment responsibility |
| --- | --- |
| `service`, `options` | Exact domain name and its typed factory options. Supply the [required callbacks](src/registry.ts) as own properties, with explicit denials for disabled features. |
| `pool` | Fresh PostgreSQL 16 pool with bounded connection and query timeouts, authenticated transport and an unprivileged service-specific writer login. Use the [private migrations and role binding](../../docs/architecture/POSTGRES.md). |
| `key` | Stable, secret 32-byte repository key for this service from the deployment secret manager. Keep it available across restarts. |
| `ready(signal)` | Verify that the intended writer generation is active and required dependencies are available. Checked at startup, on `GET /readyz` and before dispatch. |
| `authenticateCaller(token, service, signal)` | Verify workload issuer, signature, lifetime, configured audience and allowed caller for this service. Return the caller ID or null. |
| `verifyDelegation` | Supply an `@rmz/auth-rbac` authorizer for this service's audience backed by an active Identity writer read. |
| `authorizeResource(request, actor, signal)` | Recheck caller, duty, current session, tenant, campus, role, resource and operation ownership. The delegation credential is withheld. |
| `authorizeBootstrap(request, signal)` | Required only for Identity. Admit eligible pre-session callers for `requestOtp` and `verifySignIn` only. Reject delegated requests on those two paths. |
| `verify(actor, permission)` | Recheck the active writer, exact grant, scope and permission before acquiring a transaction, after obtaining the lock and before commit. Avoid reacquiring the same repository lock. Identity must explicitly handle its reserved bootstrap actor. |
| `timeoutMs`, `close()` | Optional request and startup readiness budget in milliseconds, default 10000, and an asynchronous closer for non-pool resources. Make all providers bounded and cancellation-aware. |

Callbacks must enforce the access and provider rules of the selected service.
The runtime checks their presence. Deployment review must verify their actual
behavior. Reporting requires a bounded BigQuery adapter and positive scan and
freshness limits. Outlet benefit snapshots need the corresponding reader.
Workplace may resolve approved maps and delivery destinations from its durable
catalogue. No in-memory service or synthetic direct-entry fallback is available.

### Employee resource entitlements

Identity deployments must provide a synchronous `options.employeeResources(scope)`
resolver. It reads a trusted, current local view using all four fields in scope,
`tenant`, `campus`, `principal` and `employmentId`. Return only matching
[Identity entitlements](../../services/identity-and-tenancy/src/resources.ts) with
their version, active window, verification level and permitted actions. Never
derive an entitlement from a client-selected resource ID or perform network I/O
inside the lookup. Return `[]` when there is no authorized match.

Tower grants cover the selected wayfinding, delivery destination, visitor and
booking actions. Outlet, payer and order grants separately cover food, finance
and delivery tracking. A booking tower need not be its payer resource.
Use explicit employment, campus, gate, desk, recipient and mobility entitlements
for the remaining eligible journeys. The [permission lists](../../services/identity-and-tenancy/src/resources.ts)
define the actions available to each type.
Identity keeps these grants separate from the employment's campus pass policy.
For a deployment with resource access disabled, explicitly set
`employeeResources: () => []`. Startup rejects a missing resolver, a non-function
or an async or generator function. It never calls a resolver with a fabricated
employee identity as a health check.

### Guest access and owner evidence

Bind every lookup below, including when a service is disabled. Synchronous
lookups read current, server-verified projections. Resolve the relevant visit,
guest, entitlement, tenant, campus and tower before exposing a projection.
After checkout, use only the explicitly outstanding service and original
resource, with verified opening, checkout and expiry times. Never use an ID
from a browser as evidence of ownership.

| Service | Required decision | Explicit denial |
| --- | --- | --- |
| Identity | Synchronous `visitorActive` supplies the current invitation's visit or outstanding resource evidence and any separately eligible services. | `() => false` |
| Mobility | Synchronous `visitorAccess` verifies the visitor grant, membership and active visit or outstanding parking payment or return. Vehicle identification must also bind non-employee sessions to a trusted visit. | `() => undefined` |
| Visitors | `resolveOutstanding` checks the original guest, visit and requested resource against its owning service. | `() => undefined` |
| Food | `visit` supplies a current Identity visitor grant with the exact permitted outlets, or the matching outstanding order. | `() => null` |
| Finance | Synchronous `source` supplies the owner's amount and payer binding. `visitorPayment` independently checks current grant, visit and order or parking evidence for payment or status. | `() => undefined` for each |
| Workplace | `visitorAccess` checks current guest membership or the outstanding claim at the assigned tower. | `() => undefined` |

Startup validates these callback shapes without querying a fabricated guest.
The service checks evidence again for the actual scoped request. A denial
prevents the guest action. Granting deployment credentials or accepting a
workload token alone cannot authorize a payment or restore a closed visit.

## Lifecycle

`createServiceApp(deployment)` validates the pool's PostgreSQL version, writer
status, service binding, login privileges and forced row-level security before
returning a ready, unbound server. The runtime owns a valid pool once claimed.
It rejects concurrent reuse, closes it on failed startup and releases it during
`await app.close()` after Fastify drains. The adapter retains responsibility for
secrets and resources it created before handing off the deployment.

`startService(deployment, { host, port })` explicitly starts a listener.
`runService(service, adapter, address)` also checks deployment selection. The
source entry below requires `RMZ_SERVICE`, `RMZ_ADAPTER` (absolute file path),
`HOST` (IP address) and `PORT` (1–65535) from the trusted operator environment.
It drains on SIGTERM or SIGINT. Use a private, authenticated ingress and the
release entry for pinned images. Never pass secrets in command arguments.

```sh
node --import tsx packages/platform-runtime/src/main.ts
```

## Local verification

```sh
node_modules/.bin/tsc --noEmit -p packages/platform-runtime
node_modules/.bin/eslint packages/platform-runtime tests/platform --max-warnings=0
node_modules/.bin/vitest run packages/platform-runtime
NODE_ENV=test node_modules/.bin/tsx tests/platform/boot.integration.ts
node --test tools/release/*.test.mjs
```

The Vitest suite checks ownership of all 226 operations, including both outlet
reads, and reaches each real service's transaction verifier with a deliberate
denial. It tests startup, readiness, isolation, explicit loopback binding and
shutdown. The integration suite uses the [isolated PostgreSQL 16 harness](../../tests/postgres/harness.ts)
to check 13 correct and 156 incorrect service and login combinations. It also
exercises guest denials in Identity, Mobility, Food and Finance with synthetic
owner decisions. A wrong campus must be rejected before any owner lookup. A synthetic
tenant administrator submits and reads a Workplace request through the SDK,
deployment gateway and private server. It verifies rollback, replay after restart,
conflicting input, wrong campus, wrong audience and inactive generation. HTTP
uses in-process injection. Live credentials, networks, provider behavior and
operational cutover require separate deployment evidence.
