# Content and community

S09 serves PRD-16–18, PRD-28, PRD-29 and PRD-41. See the [scope and acceptance cases](../../specs/services/content-and-community/README.md) and [canonical contract](../../packages/contracts/content-and-community/index.ts). W-21 uses the RMZ Portal for publishing. W-23 restricts the Partner Portal to the assigned outlet. Employee home keeps pass and SOS independent of content availability.

## Durable service

Use `createPostgresService(options, persistence)` for the server. Supply the service's own runtime pool, a stable externally managed 32-byte key and an active-writer verifier for each actor and permission. Never expose the trusted worker API to client routes. `createService(options)` is an explicit in-memory test path. No API path falls back to synthetic data.

Install [000](../../packages/db-core/migrations/000.sql), [001](../../specs/services/content-and-community/001.sql), [002](../../packages/db-core/migrations/002.sql) and [003](migrations/003.sql) in order under a separate migration owner. Register the dedicated non-owner, non-bypass runtime login and grant the common table privileges per the [PostgreSQL agreement](../../docs/architecture/POSTGRES.md). Migration 003 targets a fresh database and the harness login `rmz_runtime`. A pre-existing catalogue requires verified publisher, duty and command attribution before the required columns can be introduced. Never infer those values from the current editor.

- Publications are individual rows. The active tenant and campus define the audience. RLS and the handler independently enforce owner resource, role and visibility. Retail hours, approved media and offer eligibility are checked at read time. A signed cursor binds scope, session, operation, filters and item revisions.
- Each poll response and each score occupies its own row. Database uniqueness prevents a second vote by the same actor or a second score for the same proof. Source adapters supply current customer, completion, outlet, organiser, Facilities and lobby assignment. Readers receive aggregate counts and score sums only. Optional comments stay in the encrypted service repository. A rating requires a collected or delivered meal, an admitted registration or a closed repair. The service rechecks eligibility before committing and before returning a prior rating receipt.
- The runtime serialises each service, tenant and campus in a scoped transaction. Versioned updates, encrypted command receipts, the encrypted status index, audit and withdrawal outbox commit together. A failed final grant check rolls back all these writes. After an uncertain reply, use `getContentOperation` with the original operation and key under fresh authority.
- Run `service.run(worker, schedulePermission, instance => instance.runDue(site))` with the scoped `content-scheduler` role once per publisher resource. A job checks the original grant and approval on activation and again before commit. Investigate returned blocked publication IDs. Expiry can still remove a post after the author departs. Reader RLS hides an expired post immediately even when the worker is delayed. Manual and timed withdrawal each emit one `content.withdrawn` per publication through the shared outbox.

The implementation needs current server adapters for `publisherActive`, `referencesAllowed`, `activities`, `evidence` and `target`. The rating adapters may await verified owner records using the current authority. Missing rights or evidence withhold the affected content or operation. Production worker scheduling, active Identity and owner integration, the downstream invalidation and reporting consumers, and load testing remain separate work. Measure catalogue and response hydration, receipt growth and lock contention before sizing the rollout.

## Local evidence

Run from the repository root. The last command provisions a fresh private PostgreSQL 16 cluster with synthetic fixtures and tests cold reads after closing the runtime pools. It leaves existing databases untouched.

```sh
node_modules/.bin/tsc -p services/content-and-community --noEmit
node_modules/.bin/vitest run services/content-and-community --maxWorkers=1 --coverage --coverage.include='services/content-and-community/src/**/*.ts' --coverage.reporter=text
node_modules/.bin/tsx tests/postgres/run.ts content-and-community
```
