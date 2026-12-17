# Isolated PostgreSQL recovery rehearsal

Run from the repository root as an unprivileged local user.

```sh
node tests/recovery/validate.mjs
```

Use PostgreSQL **16.14** with its `btree_gist` extension available. The script checks all six binary versions before starting. It discovers common Homebrew and Linux locations. For another installation set `RMZ_PG_BIN` to its absolute binary directory. No package installation, existing database, service URL, cloud access or credentials are needed.

## What the test proves

1. Create two new clusters beneath one private, random `/tmp/rmz-recovery-*` directory. Reject TCP, bind only the cluster's private Unix socket and verify the server version and socket. Pass an explicit client connection and a clean environment without inherited PostgreSQL settings. Local trust is confined to this disposable OS-user directory.
2. For every [service](../../specs/platform/platform.json), create a private database and separate non-superuser owner and runtime login in each cluster. Revoke public connection privileges. In the source, apply [the shared migration](../../packages/db-core/migrations/000.sql) then that service's `001.sql` as its owner in one transaction. Test-only grants give the runtime SELECT on all tables, INSERT on audit, temporary objects for probes and the Workplace policy helper where needed. Production roles require their own narrower review.
3. Seed seven synthetic rows per service across the four shared tables and one representative domain table. The [runtime probe](probe.sql) verifies lack of foreign service database access, ownership separation, active RLS and zero unscoped rows on every table. It checks allowed reads, foreign-tenant and foreign-campus isolation, audit writes denied by RLS, an authorised write rolled back, and no residual scope after commit or rollback on one connection. Other domain tables are empty and receive structural and unscoped checks only.
4. Stream one custom-format logical archive per database through process memory into the second cluster. Restore in one transaction with owners and grants preserved. Re-run the probes, compare SHA-256 fingerprints of all rows, table ownership, RLS flags and policies, and recheck every source. PostgreSQL reparses both sets of policy expressions in temporary views to account for tuple equality expansion during restore. Timestamps make the printed fingerprints specific to each run.
5. On success or a handled error, stop the scratch servers, check their process files are absent, remove the private directory and verify cleanup. The command exits nonzero on a failed check. Machine loss or an uncatchable kill can interrupt cleanup.

The local rehearsal covers 13 databases and 145 forced-RLS tables at this revision, including 93 domain tables and 52 common copies. All 500 policies matched between the source and restored databases. These counts refer to one complete set. No recovery archive is retained.

This exercise does not demonstrate live Cloud SQL backups, point-in-time recovery, regional fencing, restore-time erasure, external reconciliation, infrastructure availability or measured RTO/RPO. Follow [the recovery runbook](../../specs/platform/recovery.md) for those checks. No production data, live dispatch or scheduled logical exports belong in this rehearsal.
