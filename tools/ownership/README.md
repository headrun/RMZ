# Directory ownership

The [manifest](manifest.json) records the [§13](../../docs/MASTER_PLAN.md#13-parallel-agent-execution-plan)
path reservations and one contract version inherited by every row. W01–W22
are specification owners. S01 owns both identity directories. Design holds
the A01 Employee slot, Tokens and MobileDesign until a reviewed handover.
Use each row's ID for its own baseline and Design for writes to these three roots.

## Headrun evaluation and Employee design

The `headrun` pass records the pre-change snapshot, 22 evaluation assignments and Lead extensions. The requested redesign activated work under the existing Design reservation for Employee, Tokens and MobileDesign. It did not transfer these roots or replace their original digest. Design coordinated shared controls and photography. The application owners consumed those controls, and Lead serialized integration, dependency changes and the evaluation deployment. See the [screen checklist](../../docs/assurance/EMPLOYEE_DESIGN.md).

## Durable platform assignments

The `durable` record in `assignmentPasses` identifies the saved pre-change
snapshot by filename and SHA-256. All eight added paths were absent in that
snapshot. The four new owners use the bases in `assignments`. Lead's three
additional paths have a separate baseline in `extensions` so the original
Lead and Design baselines remain intact.

| Owner | Additional exclusive paths |
| --- | --- |
| Lead | `tests/postgres`, `tools/platform`, `vitest.pg.config.mts` |
| Platform | `packages/platform-runtime`, `tests/platform` |
| Reliability | `tests/durable-recovery` |
| Release | `tools/release` |
| MobileFlows | `packages/employee-journeys` |

The checker enforces the current `assignments` list. The following record
documents when ownership changed for review. Review its snapshot separately
and capture a fresh snapshot after a manifest change. MobileFlows has no
assignment in the Employee app. Release owns tooling only.

```ts
type AssignmentPass = {
  type: 'directory-assignment';
  id: string;
  snapshot: string;
  snapshotSha256: string;
  newOwners: string[];
  extensions: { owner: string; base: 'absent' | `sha256:${string}`; paths: string[] }[];
};
```

## Before assigning work

Run from the repository root.

```sh
node tools/ownership/check.mjs
node --test tools/ownership/check.test.mjs
node tools/ownership/check.mjs --owner S01 --base
node tools/ownership/check.mjs --owner S01 -- services/identity/index.mjs services/identity-and-tenancy/src/index.ts
```

The first command rejects duplicate, nested and overlapping claims. The last
checks the exact supplied paths, including new or deleted files. Supply both
sides of a rename. Neither command needs Git. For example, changing the last
command's owner to S02 must fail with `owned by S01`.

A planned entry supports checking scope before dispatch. The lead assigns work
and records the current base before a worker starts. Assigned and reserved
paths stay exclusive through testing and review. Released owners cannot claim
changes. Update a reservation in place after handover. Keep the decision and
test evidence with the review. A successful path check grants no integration
or release authority. The lead alone integrates dependencies, contracts,
native configuration, CI policy and releases.

## Checking an isolated worker

Use a trusted copy of the checker and keep the snapshot outside the checkout.
These commands use the Git index and non-ignored untracked files, even before
the first commit. They cover actual working files, including deletions and
changes to executable bits.

```sh
before="$(mktemp)"
node tools/ownership/check.mjs --snapshot > "$before"
# Run one assignment in this checkout.
node tools/ownership/check.mjs --owner S01 --since "$before"
```

A policy change invalidates the comparison. Review it separately. In a shared
checkout the comparison includes every contributor's edits. Use independent
worker diffs or an explicit reviewed list of paths for each owner. Ignored
untracked files and empty directories are outside the snapshot. Explicit
lists check only what was supplied. Neither mode attributes edits to a person
or establishes branch protection.

For each assignment, `base` records the initial SHA-256 of the compact JSON
array of sorted `[path, fingerprint]` pairs under its roots. The fingerprint
is `x:` for executable files or `f:` otherwise, followed by the file's
SHA-256. An empty set is `absent`. The Wave 0 values precede implementation.
After edits, `--base` fails and prints both digests. Review the changes and
refresh the recorded digest only when establishing a new assignment.
