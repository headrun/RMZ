# Durable record and SQL recovery

Run from the repository root with the installed workspace, Node 24.10.0 and the PostgreSQL **16.14** tools including `btree_gist`. Run as an unprivileged OS user. Set `PG16_BIN` to an absolute binary directory outside the default Homebrew or Linux locations when necessary.

```sh
node_modules/.bin/tsx tests/durable-recovery/run.ts
node_modules/.bin/tsc --noEmit --strict --skipLibCheck --module preserve --moduleResolution bundler --target ES2023 --allowImportingTsExtensions --types node tests/durable-recovery/*.ts
node_modules/.bin/eslint tests/durable-recovery --max-warnings=0
```

The [original migration rehearsal](../recovery/README.md) covers the baseline. This exercise uses the [shared harness](../postgres/harness.ts) for each of 13 private source clusters. It applies `000.sql`, the domain's `001.sql`, [repository migration 002](../../packages/db-core/migrations/002.sql), runtime grants and each available `services/<domain>/migrations/003.sql`. The run prints the extension inventory and rejects a changed migration or harness digest at completion.

## Local result on 16 December 2026

The first command above passed for migration and harness SHA-256 `d2c6df0768490fea84033e5f8a36b599e6c26f6467a16b73fc84e15716be616f`. Eleven services included `003.sql`. Access and Safety and Visitors and Parcels ended at `002.sql`.

All 13 restores matched across **178 forced-RLS tables and 646 policies**. The 29 populated tables held 61 synthetic rows. The other 149 tables were empty. Without scope, table privileges denied 57 reads, 108 reads returned no rows and the 13 login tables each returned only the runtime's own binding. All 39 keyed reads, the Runner replay and cleanup passed. These totals count one copy of each service database. Repeat the run after any migration or runtime change.

## Evidence and limits

- Each restore starts with an empty database in a separate socket-only PostgreSQL cluster. Recreate the administrator, non-owner runtime, migration owner and database access separately. Restore the owner's schema, grants and data from an in-memory custom archive in one transaction. Do not preinstall the migrations on the target.
- Compare [catalog definitions](catalog.sql) and sorted rows before and after restore. PostgreSQL reparses policies and table check constraints in temporary views so equivalent grouping from dump expansion compares consistently. Verify owners, forced RLS, column and table grants, triggers, functions, indexes, constraints, domain types, enum values and extension versions. Recheck the source after the rehearsal.
- With [real encrypted repository writes](probe.ts), use the same item key at two tenants and two campuses. Require all 39 restored reads under fresh sessions and correct process-held keys. Reject wrong keys, unbound services, absent scope and attempts to move rows across scope. The runtime can see only its own repository login binding without business scope. Distinguish table privilege denial from an empty RLS-filtered result.
- For [Runner Delivery](runner.ts), consume a synthetic funded desk order and claim the resulting job through the PostgreSQL service. Replay both the original event and command on the restored service. Verify the same receipt and one assigned job at version 2. The order source and authority checks use synthetic fixtures. No delivery is dispatched.
- Read `populated` and `unseeded` separately in the final summary. Every database has a login binding and encrypted probes. Empty domain tables receive structural and access checks only. The [service integration suites](../postgres/run.ts) exercise individual service behaviour.
- Each run generates its own test keys, clears the archive buffer and checks that both private directories are gone. On failure, inspect the reported service and stage. Keep failures with the [assurance record](../../docs/assurance/README.md#record-a-run). A forced process kill or machine loss can interrupt cleanup.

This local exercise leaves recovery of real keys, cross-service cut consistency, protected backups, PITR, regional promotion, erasure replay and recovery timings open. Follow the [platform recovery procedure](../../specs/platform/recovery.md) for those checks.
