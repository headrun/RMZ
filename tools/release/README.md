# Local service packages

Build from the repository root with the frozen workspace already installed. The builder checks Node 24.10.0, pnpm 11.25.0, esbuild 0.28.2 and TypeScript 6.0.3 against the reviewed pins. It uses local modules and asks pnpm only for its version with network resolution disabled.

```sh
node --test 'tools/release/*.test.mjs'
node_modules/.bin/eslint tools/release --max-warnings=0
work="$(mktemp -d)"
node tools/release/build.mjs all "$work/packages"
node tools/release/build.mjs --verify all "$work/packages"
```

Replace `all` with a domain name such as `runner-delivery` or with `api-edge-bff` to build a single workload. Use a **new output directory** for each build. The [platform inventory](../../specs/platform/platform.json) defines the 13 private services and the gateway. Each build context is one workload's subdirectory with just these files.

| File | Purpose |
| --- | --- |
| `server.mjs` | Standalone Node program with a fixed workload, application dependencies and shared schemas. Private images select only their PostgreSQL factory. |
| `Dockerfile` | Non-root runtime recipe that copies only the read-only program. Supply an approved, locally available Node 24.10.0 slim image by immutable digest as `RMZ_NODE_IMAGE`. |
| `manifest.json` | Workload, tool versions, frozen lockfile digest and SHA-256 of the program and recipe. |

Verification rejects other files, mismatched pins and changed hashes, then rebuilds the program from current sources in memory and compares bytes by SHA-256. The build checks first-party inputs, excludes other service implementations and simulators, and strips operation examples from compilation in memory. The POS schema comes directly from the commerce contract. No adapter, install tree, source map, test suite or database contents are copied into the context. Use only the individual workload subdirectory as a container build context.

## Startup contract

Run `node /app/server.mjs` in the packaged environment. The recipe sets `NODE_ENV=production`, `HOST=0.0.0.0` and `PORT=8080`. Explicit loopback binding is available for isolated checks. A supplied `RMZ_SERVICE` must equal the built target. Startup requires `RMZ_DEPLOYMENT_MODE=active`, a positive integer `RMZ_EXPECTED_GENERATION` and `RMZ_ADAPTER` pointing to an absolute local regular file. Provision the trusted module and any dependencies separately on a read-only path. The adapter runs with the workload's authority. Never select it through a request or writable upload path.

The module exports `async createDeployment(service, bindings)`. The frozen bindings provide `expectedGeneration`, `AuthError`, `ServiceError` and, for private services only, `Pool`. Use those constructors so errors retain their identity across the module boundary. The pool uses the bundled JavaScript PostgreSQL driver. Native pg extensions are unsupported.

- Private services return the [Deployment](../../packages/platform-runtime/src/runtime.ts) for the requested service, with the [required capabilities](../../packages/platform-runtime/src/registry.ts). Supply a dedicated pool with the restricted service login, a protected per-service key, current caller and delegation checks, actor verification and resource authorization. Only identity can authorize bootstrap. Bind the exact migrated database and writer, and enforce the configured pool ceiling in [compute.tf](../../infra/terraform/compute.tf).
- The gateway returns `{ service, options, ready, close? }` with [DeploymentGatewayOptions](../../services/api-edge-bff/src/deployment.ts). Configure every private HTTPS endpoint and audience, current verification and ownership checks, workload credentials, delegated actor exchange and authenticated single-attempt transport. Browser use also needs a trusted session provider per origin. The gateway has no database pool.
- Both require `ready(signal)` to verify the expected generation against the active writer and check live dependencies. Honor cancellation and fail closed. A positive environment value alone cannot establish authority. Keep transactional fencing and status lookup for unknown outcomes. Startup errors are redacted. Startup has a 30-second deadline. SIGTERM and SIGINT drain Fastify and invoke optional adapter cleanup within nine seconds. The private runtime owns pool shutdown.

## Evidence and remaining gates

The tests rebuild every workload, compare public schemas and examples with their runtime equivalents, deny missing adapters, reject changed contexts and exercise each listener over loopback with temporary synthetic capabilities. They verify stale readiness rejection and graceful shutdown. They do not contact PostgreSQL, a provider or a registry.

This workflow is active-only. Standby startup is denied until a separately reviewed warm standby process can honor zero database access, no egress and explicit promotion. Terraform still needs trusted adapter provisioning. Validate real writer fencing, restricted roles, provider behavior, workload identity, ingress and regional recovery before release. Container base provenance, image build and scan, dependency notices, signing, publishing, deployment, independent review and RMZ approval remain separate gates. Local hashes provide a reproducibility check only.
