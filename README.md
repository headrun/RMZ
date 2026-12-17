# RMZ Campus Platform

[Implementation status](docs/STATUS.md) · [Master plan](docs/MASTER_PLAN.md) · [Acceptance register](docs/assurance/README.md) · [Web preview gallery](outputs/RMZ-Wave-2-Previews/index.html)

This checkout contains six Expo apps, four Next.js portals, a Fastify gateway and thirteen TypeScript domain services. Each domain service has a [PostgreSQL implementation](docs/architecture/POSTGRES.md) and a [private runtime](packages/platform-runtime/README.md). Local examples use synthetic records. The operational apps start locked and authenticated routes require trusted bindings. No production credentials are necessary to run the examples.

## Headrun evaluation

[Register as an employee](https://rmz.headrun.ai/customer) with an authorised Headrun address. Unlisted employees need site approval and a fresh email code. The [portal guide](docs/HEADRUN_PILOT.md) lists all ten addresses, sign-in requirements, available journeys and limits. All six Expo apps work in a browser. The [Employee screen checklist](docs/assurance/EMPLOYEE_DESIGN.md) compares the browser experience and the standalone web preview with the 27 design boards. Use synthetic operational data only.

## Explore the portals

Use Node 24.10.0 and pnpm 11.25.0. From the repository root, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm preview:web tenant-portal
```

Open [the tenant preview](http://127.0.0.1:3101/preview). Each command starts a single development server on loopback in a temporary copy. Stop it with Ctrl+C. Reload to reset the sample. Changes to the app source require restarting its preview. No browser login or connection to a live campus is required.

| Command | Address | Try this |
|---|---|---|
| `pnpm preview:web rmz-portal` | [Operations](http://127.0.0.1:3100/preview) | Approve a sign-up, switch to Finance and check that the prior duty clears. |
| `pnpm preview:web tenant-portal` | [Tenant](http://127.0.0.1:3101/preview) | Review a synthetic import with 4,000 rows and 12 issues. |
| `pnpm preview:web partner-portal` | [Partner](http://127.0.0.1:3102/preview) | Review outlet sales, then switch to an event assignment. |
| `pnpm preview:web visitor` | [Visitor](http://127.0.0.1:3103/preview) | Open the invitation and pass, then check what remains after checkout. |

The web previews use local client fixtures. The [earlier browser results](outputs/RMZ-Wave-2-Previews/results.json) identify tested versions and image digests. Run the previews for the newer RMZ and Partner controls. For the separate Employee design exploration, see [the app notes](apps/mobile/employee/PLAN.md) and `pnpm employee:web`.

## Check persistence

Run as a non-root user with Node 24.10.0, pnpm 11.25.0 and PostgreSQL 16.14 server and client tools. See [the CI runbook](docs/CI.md) for prerequisites.

```sh
pnpm install --frozen-lockfile
pnpm test:durability
pnpm test:postgres
```

The first matrix checks each service independently. The second also runs the two-primary installation rehearsal, cross-service scenarios, the 4,000-row import and both restore suites. All clusters use private local sockets. Use `pnpm --silent database:plan direct` to inspect the [fresh-install manifest](packages/db-core/README.md) without connecting to a database.

## Follow a transaction

- Start with the [API schemas](packages/contracts/index.ts) and [the typed client](packages/api-clients/src/index.ts). Run `pnpm contracts:check` after changing a schema. The lead regenerates and reviews the [OpenAPI](specs/generated/openapi.json), [AsyncAPI](specs/generated/asyncapi.json) and hook changes together.
- [Visitor arrival](tests/journeys/visitor-arrival.spec.ts) follows the typed client through the gateway. The [durable journey](tests/journeys/visitor-durable.integration.ts) connects those calls to reception, event publication and the notification inbox across private PostgreSQL databases. Run `pnpm test:postgres` to include [lost acknowledgements and recovery](services/notifications/tests/postgres.integration.ts). A committed intent still needs an authorised delivery worker.
- [Guest claim after checkout](tests/integration/guest-claim.integration.ts) exercises Identity, Visitors, Workplace and Access. [Browser recovery](packages/api-clients/README.md) uses an encrypted operation reference and an authorised status lookup. Run `pnpm test:browser-journal` for the local Chromium check.
- [Employee booking](tests/integration/employee-booking.integration.ts) follows Identity grants into the [Employee controller](packages/employee-journeys/README.md), SDK, gateway and PostgreSQL. A [late capture](tests/integration/booking-restart.integration.ts) exercises benefit restoration and recovery of an uncertain refund.
- [Commerce integration](tests/integration/commerce.spec.ts) exercises meal funding, counter pickup or delivery, and financial recovery with synthetic payment and POS adapters.
- [Migration](docs/migration/README.md) and [restoration](tests/recovery/README.md) describe isolated rehearsals. The [Google Cloud code](infra/terraform/README.md) has local, provider-mocked tests.

## Check a change

Read [AGENTS.md](AGENTS.md), [the engineering checks](docs/CI.md) and [directory assignments](tools/ownership/README.md). Run `pnpm ci:software` for the device-independent checks. The normal gates are `pnpm check` and `pnpm ci:verify`. Physical device evidence must come from a trusted runner. Use the individual commands in the runbook to diagnose failures. Keep any failed or unrun gate open until it has its own evidence.
