# Private database installation

[provision.ts](src/provision.ts) generates a fresh PostgreSQL 16 installation bundle from the [platform matrix](../../specs/platform/platform.json) and the reviewed SQL in this checkout. It runs offline, takes no credentials and opens no connections. The service transaction API remains in [index.ts](src/index.ts).

## Generate a review bundle

Run from the repository root. This example prints JSON for a synthetic project. An authorised migration owner can review the generated SQL, the source SHA-256 values and the installation fingerprints together with the exact source revision.

```sh
node_modules/.bin/tsx -e "import { freshInstall } from './packages/db-core/src/provision.ts'; console.log(JSON.stringify(freshInstall({ mode: 'iam', project: 'synthetic-project' }), null, 2))"
```

Call `freshInstall({ mode: 'iam', project })` with the approved workload project ID to match the [Terraform IAM mapping](../../infra/terraform/databases.tf). Each `app_<database>` role stays `NOLOGIN`. Register the actual session login `run-mum-<service>@<project>.iam` against its exact service. The installer rejects PostgreSQL identifier truncation. A standalone PostgreSQL environment can use `freshInstall({ mode: 'direct' })` for direct `app_<database>` sessions with separately managed authentication. Neither mode embeds a password.

Each primary has a `bootstrap` script, a `databases` list with one `install` script per database, and an `activate` script. The first writer holds five services and the second holds eight. The gateway, web apps and standby receive no login or SQL grants.

## Review and execution order

This is a fresh-install procedure. Existing databases with application objects, shared runtime roles or previous install markers require a separately reviewed upgrade. Keep application traffic disabled throughout. Use an exclusive maintenance window, a direct controlled migration session on the verified writer, one connection per script and stop on the first error. Each script supplies its own transaction. Independently verify the writer identity, project, recovery protection and exact bundle hash before an authorised run.

1. Terraform initially leaves `provisioned_database_roles` empty. Provide the private, empty UTF-8 databases in the matrix. Each must be owned by the migration identity, have no database comment and have no grants to additional principals. If Terraform has already created them, omit the optional `createDatabase` statements. In an isolated fresh cluster each of those statements runs separately outside a transaction.
2. A database administrator must first secure the maintenance databases. Preserve controlled administrator access and remove PUBLIC database privileges on every other connectable database, including `postgres` and `template1`. The generator checks these prerequisites and leaves unrelated databases untouched. The dedicated migration identity needs access to `postgres`, `CREATEDB`, `CREATEROLE` and permission to transfer ownership, set the service owner roles and install the trusted `btree_gist` extension for Bookings. Keep this administrative identity out of application pools.
3. On each primary run `bootstrap` in `postgres`. It removes PUBLIC access to the service databases, creates the disabled runtime roles and transfers ownership to separate `NOLOGIN owner_<database>` roles. The controlled installer inherits those owner roles for migrations. It must remain separately protected.
4. Connect as that installer to each named database and run its complete `install`. The transaction assumes the matching owner role and applies common 000, domain 001 and repository 002. It registers the login, grants the shared table and outbox column rights, then applies domain 003 where present. Access and Safety and Visitors and Parcels currently have no 003. Role mapping only rewrites the exact runtime grantee in reviewed 003 statements, including dynamic policy SQL and the finance deletion revocation. The source files stay unchanged. Forced row security and ownership checks precede a database comment containing the completion fingerprint. The comment identifies a committed install and cannot attest to later schema changes.
5. In IAM mode, independently verify each restricted app role and the PUBLIC revocations before attaching the named IAM login through Terraform. Keep workloads stopped. The login must inherit only its matching role, without admin rights. Unexpected managed memberships require review. In direct mode arrange separately approved authentication for each disabled app role.
6. Run `activate` in `postgres` on the matching primary. It checks every completion fingerprint, owner, login, membership and effective database privilege before granting access to any service on that writer. It enables direct logins only in direct mode. Each writer commits separately. If a phase fails, stop, retain the failed SQL and identify already committed phases before recovery. Never automatically replay bootstrap, drop databases or bypass a failed check.
7. Independently test the actual login and grant scope, same-writer and other-writer denial, audit, connection ceilings and recovery before any traffic approval. The local rehearsal cannot establish managed IAM membership, endpoint routing, restore readiness or production acceptance.

## Synthetic checks

```sh
node_modules/.bin/vitest run packages/db-core --maxWorkers=1
node_modules/.bin/tsx packages/db-core/tests/postgres.integration.ts
node_modules/.bin/tsx packages/db-core/tests/provision.integration.ts
```

The provisioning rehearsal requires a non-root user and PostgreSQL 16 binaries. Set `PG16_BIN` to a local binary directory if needed. It creates two disposable socket-only clusters and uses a non-superuser installer. It tests direct roles on the first writer and simulated IAM role inheritance on the second, verifies a cold encrypted read per service, tests cross-tenant isolation and rejects all foreign database and maintenance login attempts. No managed service is contacted.
