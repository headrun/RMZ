# Headrun evaluation databases

The fresh installer targets the empty PostgreSQL 16 writer mounted at
`/cloudsql/rmz-headrun-pilot:asia-south1:rmz-eval-pg`. It leaves the two-writer
RMZ architecture, IAM mapping and reviewed migrations unchanged. The pilot uses
13 private service databases plus `pilot_auth`, each with its own disabled owner
and restricted runtime login. The pilot process can access all 14 credentials.
Keep its service account, deployment and data separate from RMZ environments.

## Upgrade an existing pilot

Use the separate [account upgrade job](upgrade-job.ts) for the existing pilot.
Never invoke the fresh installer during an upgrade or recovery. The upgrade
connects only to `pilot_auth` and assumes `owner_pilot_auth` inside one
transaction. It preserves the database's installation comment, all existing
accounts and revisions, active and revoked sessions, challenges, and rate and
pending issuance buckets. Limits already have a per-subject primary key.

The new account key is `(tenant,campus,subject)`. Partial unique indexes keep
one original invitation and one separately provisioned Tenant administrator
per campus. The restrictive insert policy binds the latter to the Tenant
portal. An owner changing access must identify the exact tenant, campus
**and subject**. Changing a disabled flag still advances that account's
revision. The [schema](../auth/schema.sql) also adds append-only staff
assignment revisions, one-time guest proof state and encrypted repair photos.
All seven tables use forced row-level security.

1. Review the [upgrade](upgrade.ts) and the delimited additions in the schema.
   Test from the repository root with the pinned Node runtime and disposable
   PostgreSQL 16. The [prior schema](fixtures/accounts-v1.sql) is a frozen
   test fixture. The rehearsal covers a failure after the key change, a
   successful upgrade with populated tables, a second run, and old account
   queries on a separate runtime connection after members have registered.

   ```sh
   node_modules/.bin/vitest run --config vitest.pilot.config.mts --maxWorkers=1 tools/headrun/database
   node tools/headrun/server/pack.mjs upgrade
   ```

2. Inspect the isolated archive and record its digest. The image entry is
   `tools/headrun/database/upgrade-job.mjs`. Its only SQL asset is
   `tools/headrun/auth/schema.sql`. The reviewed file digest is checked
   before connection. Verify the project, Mumbai writer, backup and restore
   readiness, access, and change approval separately. Use the existing
   installer secret reference for `HEADRUN_DATABASE_ADMIN_PASSWORD` only.
   Keep runtime passwords out of this job. Mount the dedicated socket above,
   set `HEADRUN_DATABASE_PROJECT=rmz-headrun-pilot`, and disable retries.
3. Run a single task with `HEADRUN_DATABASE_OPERATION=inspect`. This checks
   the writer, roles, installation marker and catalog in a read-only
   transaction. A verified old schema returns `pending`. A verified fresh or
   upgraded schema returns `current`. Stop on any unexpected result. Investigate
   the actual drift before changing any reviewed fingerprint.
4. For a pending upgrade, suspend sign-ins and drain active writes. Use the
   same reviewed image with `HEADRUN_DATABASE_OPERATION=upgrade`. The job
   takes a transaction advisory lock and a bounded exclusive account lock,
   applies the DDL and verifies the complete resulting catalog before commit.
   Expect `upgraded` once. Repeat the read-only inspection and expect
   `current` before switching the application. Verify the existing invitation,
   independent member access, disabled access and pending outcomes separately.

**Recovery.** A failure before commit rolls back the transaction. If the
commit response is lost, keep traffic suspended and inspect the writer under
fresh authority. A verified `current` result requires no replay. For application
rollback, leave the expanded schema and all records in place. The original
account queries remain subject-scoped and its untargeted conflict clause
continues to work. Restoring the narrower primary key would conflict with
additional accounts. Follow the [application rollback procedure](../../../docs/HEADRUN_PILOT.md#build-verify-and-recover)
for session compatibility, separate service state, new assignment revocations
and pending work before reopening traffic.

## Review offline

Run from the checkout root without secrets or a network connection.

```sh
node_modules/.bin/tsx -e "import { pilotPlan } from './tools/headrun/database/plan.ts'; console.log(JSON.stringify(pilotPlan(), null, 2))"
node_modules/.bin/tsc -p tools/headrun/database/tsconfig.json
node_modules/.bin/vitest run --config vitest.pilot.config.mts --maxWorkers=1 tools/headrun/database/database.spec.ts
```

The plan includes the source hashes, service SQL, authentication schema and
activation checks. Only the [Bookings extension](https://docs.cloud.google.com/sql/docs/postgres/extensions)
statement switches back to the administrative login. Its adjusted installation
has a distinct fingerprint. Local tests use disposable socket-only PG16 clusters,
real SCRAM authentication and a simulated provider database. They require a
non-root user and PostgreSQL 16 binaries (`PG16_BIN` can select the directory).

## Packaging and inputs

Keep `job.ts` or its ESM bundle three levels below the image root, under
`tools/headrun/database/`. Preserve the relative paths of `specs/platform/platform.json`,
`packages/db-core/migrations/*.sql`, `specs/services/*/001.sql`,
`services/*/migrations/*.sql` and `tools/headrun/auth/schema.sql`.

Supply `HEADRUN_DATABASE_CONFIG` as a secret JSON object containing `host`, numeric
`port` 5432 and `passwords`. The keys of `passwords` must exactly match
`pilotRoles` in [config.ts](config.ts). Generate each value independently from at
least 32 cryptographically random bytes encoded as unpadded base64url or hex.
Give only the installer a separate `HEADRUN_DATABASE_ADMIN_PASSWORD` secret for
the default `postgres` login. The application uses only `pilotPools(config)`.
Each pool has zero minimum and two maximum connections, up to 28 per process.
Allow for overlapping revisions and administration before enabling traffic.

## Execution and failure

Use one task with retries disabled, no application traffic, and exclusive
administrative access. Confirm the intended project, instance, backup posture
and reviewed artifact separately. The installer checks for an empty writer,
locks out concurrent installers and removes PUBLIC access from the maintenance
databases `postgres` and connectable `template1`. It never changes the managed
`cloudsqladmin` database. When present and connectable it requires a provider
denial for the admin and each runtime account.

Database creation commits independently. All runtime logins stay disabled until
the final transaction checks every installation fingerprint, membership and
database grant. The job then verifies real logins and reports only counts on
success. A failed verification after activation may leave live logins. Keep
traffic off on any error, including a lost response. Inspect database ownership,
comments, grants and login flags against the offline plan before deciding on
recovery. The installer performs no reset, password rotation or automatic replay.
