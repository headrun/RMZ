# RMZ engineering checks

The [root agent instructions](../AGENTS.md) apply to every contributor. The
[Cloud Build configuration](../cloudbuild.yaml) runs the same checks as the
workspace. No command here signs, uploads or publishes an app.

## Run locally

Use the version in [`.node-version`](../.node-version) and the pnpm version in
[`package.json`](../package.json). The current workspace uses Node 24.10.0 and
pnpm 11.25.0. Coordinate the planned Node 22 migration in
[the master plan](MASTER_PLAN.md) with the build image, pins and restricted
service test flags. Install the PostgreSQL 16.14 server, client and restore
tools locally. Run under an unprivileged account. Set both `PG16_BIN` and
`RMZ_PG_BIN` when using a custom installation.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --only-shell chromium
pnpm ci:software
pnpm ci:verify
```

| Command | What it checks |
| --- | --- |
| `pnpm standards` | Approved versions, Expo configuration, package boundaries, query and session isolation, presentation rules, design token tests and any required development device reports |
| `pnpm check` | Standards, positive and negative policy tests, strict TypeScript, lint with zero warnings, mobile unit tests |
| `pnpm ci:software` | Device-independent engineering checks, restricted tests, contract drift, source coverage, packaging, web builds, Expo checks and the full PostgreSQL matrix. No device approval or promotion authority. |
| `pnpm ci:verify` | Requires `pnpm check`, all application checks and the PostgreSQL matrix, including trusted device evidence where applicable |
| `pnpm ci:release` | Requires physical release evidence before running the full verification suite |

### Diagnose a blocked verification

The standard gates stop at the first failure. The [software runner](../tools/ci/software.mjs)
runs the component, mobile and PostgreSQL groups concurrently after the shared
checks. It waits for every group to finish cleanup and reports all failures.
The full verification gate uses the same commands serially after checking
device evidence. Without reviewed device reports,
`pnpm check` and `pnpm ci:verify` stop after the workspace checks. Record the
failure, then run `pnpm ci:software` or collect individual stage results below. Rerun the
full gate with matching trusted evidence before integration.

| Command | Scope |
|---|---|
| `node tools/ci/standards.mjs` | Stack pins, package boundaries, active design checks and required query and shift-session contracts |
| `pnpm test:standards`, `pnpm typecheck`, `pnpm lint`, `pnpm test` | Policy regressions, strict workspace and cross-service projects, zero-warning lint and existing mobile unit checks |
| `pnpm test:services` | Permission-restricted Node suite including the original Identity, messaging, payment and POS behaviours |
| `pnpm test:ownership`, `pnpm contracts:check`, `pnpm test:specs` | [Directory claims](../tools/ownership/README.md), canonical schemas, reproducible specifications and hooks, cross-service and application examples |
| `pnpm test:coverage` | Vitest for TypeScript, web and [API compatibility](../tests/contracts/baseline.spec.ts), then Jest and React Native Testing Library for native UI. The [combined Vitest configuration](../vitest.pg.config.mts) includes the thirteen real SQL durability suites. Verify all 38 measured scopes separately, including the private runtime, Employee controllers, critical shared libraries, each app, service and connector package. Executable connector files also need 80% line coverage. |
| `pnpm test:browser-journal` | Exercise encrypted pending references in Chromium on loopback. [Type checks](../tools/contracts/journal-bindings.ts) separately enforce compatibility with all four portal hosts. |
| `pnpm test:packaging` | Verify [SQL plan output](../tools/platform/database-plan.mjs) and [14 workload packages](../tools/release/README.md), startup refusal and shutdown |
| `pnpm test:durability`, `pnpm test:database-recovery` | Run the thirteen-service persistence matrix or the full migration restore independently |
| `pnpm test:postgres` | Run the [full database suite](../tools/ci/database.mjs), including them both, the two-primary rehearsal, real gateway journeys, simulated partner decisions and isolated application restarts |
| `pnpm build:web`, `node tools/ci/mobile.mjs` | Disposable production builds of each Next.js app and Expo checks including Employee browser journeys. Open [the previews](../README.md#explore-the-portals) separately to inspect content. |

The [coverage checker](../tools/ci/coverage.mjs) compares production source
inventories against both fresh reports under `coverage/`. It fails on missing
files, empty components and results below the threshold. Re-export files with
zero executable lines contribute zero to both counts. The four messaging
channels share one implementation. Test every channel even when their code
shares a percentage. Keep legacy fixtures and generated files under their
dedicated tests and drift checks.

### Additional local rehearsals

Run `pnpm test:postgres` as a non-root user with PostgreSQL 16.14 binaries
available. Set both `PG16_BIN` and `RMZ_PG_BIN` to their absolute directory
if installed outside the default locations. The runners create temporary
socket-only clusters and clean up after themselves. See the [database guide](architecture/POSTGRES.md),
[baseline restore](../tests/recovery/README.md) and [durable restore](../tests/durable-recovery/README.md)
for populated tables and limits. Run the [performance fixture](../tests/performance/README.md),
[Firebase Auth emulator](../tests/run-local.sh) and [Terraform mock plans](../infra/terraform/README.md)
separately. These last three checks require additional tools and are outside
the Cloud Build job.

Cloud Build stages the pinned Node toolchain in the PostgreSQL 16.14 image.
The [runner](../tools/ci/cloud-build.sh) uses an ephemeral working copy, installs
dependencies from the frozen lockfile and runs verification as an unprivileged
account. The device reports remain in a separate volume. The protected trigger
accepts only `verify` or `release`. A tag forces release checks. Local shell
tests check argument handling and failure propagation. The actual hosted
images and trigger still require an authorised run.

The [mobile runner](../tools/ci/mobile.mjs) generates iOS and Android projects
from the pinned Expo template in temporary directories. It checks the generated
projects and exported assets. Native compilation, installed-device journeys and
release profiling take place on separate runners. The Firebase emulator suite
remains available through `tests/run-local.sh`. The standard CI job requires
neither Firebase credentials nor live integrations.

## Headrun browser evaluation

Use the pinned toolchain, a local PostgreSQL 16 installation under an unprivileged user and Playwright Chromium. The [guide](HEADRUN_PILOT.md) describes the isolated environment. The following commands use synthetic data and do not require a cloud login or live email. Run the export command before the browser commands. Avoid concurrent exports and Jest discovery because the builders stage temporary app copies.

```sh
pnpm pilot:typecheck
pnpm pilot:lint
pnpm pilot:helpers
pnpm pilot:specs
pnpm pilot:mobile
pnpm pilot:postgres
pnpm pilot:export
pnpm pilot:smoke
pnpm pilot:browser
pnpm pilot:journeys
```

The smoke checks serve the actual manifests and exercise denial and reload. Some UI tests intercept requests for deterministic application states. The [integrated browser test](../tools/headrun/server/browser.test.ts) runs the local gateway and disposable database cluster. It registers a synthetic employee, verifies a consent choice across reload and an alert preference change, checks the rotating pass, map, booking and food reads, creates a sample visit, starts operational sessions, verifies both MFA portals, opens the portal directory and signs out. It also checks that Admin can decide the employee’s access review and that Customer can exchange the private code issued by Tenant after fresh MFA. Use all ten slugs for the default run. Local delivery uses an in-process callback. A cloud email request needs separate proof of receipt. Do not log email codes or treat HTTP 202 as delivery.

`pnpm pilot:journeys` runs twelve scenarios in sequence against the exported portals. Each starts a fresh restricted PostgreSQL cluster. The browser can reach only the local test host. Each duty session has its own grant. Use the [test fixture](../tools/headrun/server/fixture.ts) to select an operator without bypassing sign-in. The [independent-account fixture](../tools/headrun/server/members-fixture.ts) gives each person a separate browser profile and uses synthetic mailboxes and MFA factors.

| Journey | Required observations |
|---|---|
| [Counter pickup](../tools/headrun/server/cafe.test.ts) | One simulated charge and one pickup. Customer and Partner agree on collection after reload. |
| [Delivery](../tools/headrun/server/runner.test.ts) | A failed first handoff leaves the order open. Runner B sees the destination only after accepting custody. Customer and Partner see one completion. |
| [Reception](../tools/headrun/server/guest.test.ts) | The displayed visitor QR image confirms arrival once. Checkout removes entry access. |
| [Valet](../tools/headrun/server/valet.test.ts) | An incorrect PIN preserves custody. Successful return clears the correct vehicle and its PIN without a stale request for its details. |
| [Repair](../tools/headrun/server/facilities.test.ts) | Front Office assigns the employee's request. Facilities supplies proof, closes it and receives feedback. |
| [Test SOS](../tools/headrun/server/security.test.ts) | Security acknowledges the incident without a location. Customer sees the same acknowledgement without the guard's duty identifier. |
| [Employee approval](../tools/headrun/server/members.test.ts) | An unlisted employee receives a review reference. A site decision plus a fresh code opens Customer. Another employee cannot read the incident. |
| [First administrator](../tools/headrun/server/members.test.ts) | A separate nominee needs site appointment and MFA. Ending employment denies the former employee further access. |
| [Named guard](../tools/headrun/server/staff.test.ts) | A named shift acknowledges the employee's incident. Revocation stops further reads and writes while both Customer accounts remain usable. |
| [Named partners](../tools/headrun/server/partner.test.ts) | The assigned outlet collects one order. The organiser admits the paid ticket once and can reconcile the settlement. |
| [Lost property](../tools/headrun/server/property.test.ts) | Reception pairs a found item with a lost report. The employee can claim it after custody is accepted. Another employee cannot see the match. Both desks agree on a single recorded return. |
| [Private photos](../tools/headrun/media/repair.browser.ts) | A requester and assigned technician share synthetic evidence on the same repair. The browser displays the matching work proof. |

Run `pnpm pilot:postgres` against a local, disposable cluster. It includes the [tenant and campus isolation matrix](../tools/headrun/server/isolation.test.ts), [staff decisions](../tools/headrun/staff/postgres.test.ts), [guest reauthorisation](../tools/headrun/visits/guest-links.test.ts) and [private evidence checks](../tools/headrun/media/postgres.test.ts). The [upgrade rehearsal](../tools/headrun/database/upgrade.spec.ts) is part of `pnpm pilot:specs`. Inspect and upgrade existing installations using the [separate database job](../tools/headrun/database/README.md). Never run the new installation path on a populated pilot.

Use the [Employee screen checklist](assurance/EMPLOYEE_DESIGN.md) when changing an individual detail page. Maintain the [native references](../apps/mobile/employee/README.md#visual-references), role-specific keyboard and handover checks, small-screen reflow, device preference precedence, session clearing and web accessibility states. These evaluation checks supplement the repository and release gates.

## Changing a design

All RMZ agents may change the design within their assigned scope. The
[design boundaries](MASTER_PLAN.md#73-shared-design-system) apply to mobile and
web. Keep task outcomes and engineering checks stable as the interface evolves.

| Change | How to verify it |
| --- | --- |
| Palette, geometry or motion values | Edit [shared tokens](../packages/design-tokens/src/index.ts). The [token tests](../packages/design-tokens/tests/design.contract.ts) require at least 4.5:1 contrast for body and muted text on the base and solid fallback. They exercise alternative values and invalid inputs. Check text on imagery, gradients and translucent backgrounds in the rendered design. |
| New components, materials or feedback | Implement them in the shared UI. The current [Home checks](../tests/mobile/employee/home-design.ts) compare rendered glass and motion to active tokens. When replacing an effect, replace its specific assertions in the same change. For an opaque surface, verify readable content and an opaque backing in both transparency modes. Check the intended response to a press, including silence when haptics are intentionally absent. |
| Navigation, layout or journey changes | Update [journeys](../tests/mobile/employee/flows.ts), [accessibility and interaction tests](../tests/mobile/employee/optics.ts) and affected device scenarios together. A full page may replace a modal. Keep one-tap pass access, QR rotation, safe dismissal or back navigation, focus return and session reset covered. |

Run `pnpm check` and `pnpm ci:verify`. The token, journey and interaction
suites must contain passing tests. Missing, empty, skipped, pending and failing
suites block CI. There is no redesign bypass. The reviewer checks equivalent
coverage, small-screen usability, disabled states, reduced effects, focus,
screen-reader access and the selected design against the affected tasks.
Include updated visual references where relevant. RMZ retains final design
approval. Refresh physical evidence for the selected revision before release.

## Adding a workspace or integration

1. Register the app or package in the pnpm workspace, use a unique identity,
   provide a strict TypeScript project and expose `tsc --noEmit` as `typecheck`.
   Keep internal references on `workspace:*`. Coordinate external package and
   plugin changes through [stack.json](../tools/ci/stack.json) with the lead.
   The operational apps use FlashList 2.3.3. Physical compatibility is still
   unverified. NativeWind 4.2.7 remains a candidate. The Employee demo does
   not require either library.
2. Keep schemas, generated clients, shared hooks, platform SDKs and UI in their
   [assigned packages](MASTER_PLAN.md#161-one-source-for-each-schema-and-shared-hook).
   The checks catch direct transports, duplicated named operations and schemas,
   raw query keys, misplaced SDKs, literal colors, raw mobile controls, timing in
   recognized gesture handlers and paginated FlatList usage. Review indirect
   wrappers, dynamic imports, generated-client drift and logically duplicated code.
3. When `packages/query-hooks` exists, export `scopedKey(scope, operation, ...args)`
   in `src/scopedKey.ts`. Return an array starting with `scope.principal`,
   `scope.tenant`, `scope.campus`, `scope.role`, `scope.resource` and `operation`.
   Import it directly for query, mutation and cache operations. Add
   `tests/isolation.test.ts` in that package. Change each dimension separately
   and test late replies after account, duty and campus changes.
4. Each operational app’s default Expo root layout must call the named
   `useShiftSession` export from `@rmz/mobile-auth-session` unconditionally and
   use the result. Export it from `packages/mobile-auth-session/src/index.ts`.
   Its `tests/handover.test.ts` must prove immediate lock, asynchronous erasure,
   push cleanup, offline retries, lost acknowledgements on both sides of commit,
   and safe recovery after a restart under a different operator. Follow
   [§7.4](MASTER_PLAN.md#74-shift-handover). CI runs each applicable contract file
   in a separate Node test process with tsx and rejects absent, empty, skipped,
   pending or failed suites. Reviewers check the substance of the assertions.

## Physical test evidence

Run `node tools/ci/device-evidence.mjs --fingerprint` on the exact checkout.
The output lists each app's fingerprint, SDK, platform IDs, device class and
required checks. The fingerprint includes relevant sources, effective native
settings, test journeys, transitive workspaces and the full lockfile.

- Ordinary verification permits the current Employee UI demo. Operational apps
  and additional native integrations require iOS and Android custom development
  results. Unknown runtime dependencies conservatively trigger this check.
- Release verification also requires results from physical iOS and Android
  release builds. Employee and Delivery Runner target phones. Other planned
  operational apps target tablets. Shared-device results must cover scope,
  handover, push and lost acknowledgements. Review the device assignment if a
  product changes form factor.
- The trusted device runner supplies an absolute `RMZ_DEVICE_EVIDENCE_DIR`
  outside the checkout with one regular `<app-folder>.json` per required app.
  Each file has exactly `app`, `fingerprint` and `records`. Keep personal data,
  pass content, tokens and device serial numbers out of reports.

| Record field | Required value |
| --- | --- |
| `platform`, `build` | `ios` or `android`, paired with `custom-development` or `release` |
| `appId`, `sdk`, `device` | Matching entries from the fingerprint command |
| `model`, `os`, `testedAt` | Hardware model code, numeric OS version string and UTC ISO timestamp with milliseconds |
| `binarySha256`, `reportSha256` | Lowercase SHA-256 of the tested binary and reviewed report |
| `checks` | All and only the applicable printed check names mapped to `true` |
| Release-only `trace`, `frameMs` | `instruments` on iOS or `android-frame-trace` on Android. Record numeric milliseconds under `"60"` and `"120"`. Both rates must be covered for the same binary per platform, within 16.67 ms and 8.33 ms respectively. |

The [validator](../tools/ci/device-evidence.mjs) checks record structure and
source binding. A trusted runner and an independent reviewer must verify the
binary, trace, measured results and provenance behind the hashes. A browser frame
sample, a simulated vibration call or an Expo Go preview cannot certify hardware.

## Connect hosted checks

Configure a protected Cloud Build pull request trigger for every change with
`cloudbuild.yaml` and require its successful status on the merge branch. Tags
automatically run the release gate. A protected runner can also set `_TARGET`
to `release`. Keep the trigger, service account, protected review rules and
device reports under RMZ control. Require independent review for policy and
pipeline changes and recorded RMZ approval for critical changes.

When evidence is required, set `_EVIDENCE_BUCKET` in the protected trigger to
the approved bucket name. A separate device runner writes reviewed JSON under
`gs://<bucket>/<commit-sha>/<app-folder>.json`. Grant the verification runner
only the required read and logging permissions. Keep credentials, production
access and write access to that bucket out of contributor builds. Leave the
bucket unset for the UI demo. Missing reports block native and release checks.

Verify branch protection using a deliberately failing change in an isolated
repository before treating it as active. The configuration alone cannot create
hosted triggers, require human review or demonstrate production acceptance.
