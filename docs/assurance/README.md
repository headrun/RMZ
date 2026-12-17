# RMZ acceptance register

**Wave 0 · 16 December 2026** · [Cases](TRACEABILITY.md) · [Test plans](EVIDENCE.md) · [Record a run](#record-a-run) · [Master plan](../MASTER_PLAN.md#24-requirements-and-acceptance-register)

The register opens with **102 unverified cases**. It assigns delivery and review responsibilities by role. Named people, acceptance targets, dates, evidence locations and RMZ decisions remain open. Existing [prototype checks](../MASTER_PLAN.md#14-existing-work-and-implementation-risks) cover only their tested revisions. No signed results or live approvals accompany this baseline.

| Find a case | Count | Source and use |
|---|---:|---|
| [Capabilities](TRACEABILITY.md#capabilities) | 40 | PRD v3 r3_3, pp. 3–9 and [§24.1](../MASTER_PLAN.md#241-forty-capabilities-by-primary-milestone). M1–M4 contain 6, 10, 10 and 14 primary cases. |
| [Journeys](TRACEABILITY.md#journeys) | 24 | Experience Walkthrough v8 Final 3, pp. 1–9 and [§24.2](../MASTER_PLAN.md#242-twenty-four-experience-journeys). Time and tap counts illustrate the intended experience. |
| [Actors](TRACEABILITY.md#actors) | 15 | PRD pp. 1–2 and [proposal p. 15](../../outputs/RMZ-Campus-App-Proposal.pdf#page=15). Test each permitted client and duty separately. |
| [Providers](TRACEABILITY.md#providers) | 10 | PRD pp. 9–11 and [§8](../MASTER_PLAN.md#8-third-party-integration-plan). Each category can have several accounts, versions, sites and devices. |
| [Production conditions](TRACEABILITY.md#production-conditions) | 13 | PRD pp. 13–14, [proposal p. 18](../../outputs/RMZ-Campus-App-Proposal.pdf#page=18) and [§15.1](../MASTER_PLAN.md#151-production-acceptance-record). All require evidence. |

The approved requirements and documented decisions govern the cases. The proposal supplies additional checks for review. PRD 38–39, stored-value voucher credit and wallet top-ups belong to phase two. Meal cards, free and discount vouchers, Apple Wallet and Google Wallet **passes** remain in scope.

## Local implementation evidence

The [16 December browser UAT report](BROWSER_E2E_UAT_REPORT.md) links the ten applications, capabilities, personas and walkthroughs to their Playwright cases. It records fixes, response timings and the checks that still need evidence. The browser results leave physical devices, live providers and RMZ approval open.

For Wave 3A and 3B, use the [Headrun release record](../architecture/HEADRUN-CHECKS.json) with the [journey checklist](../CI.md#headrun-browser-evaluation) and [Employee screen review](EMPLOYEE_DESIGN.md). These cover local software and an isolated evaluation deployment. The 102 acceptance cases remain open. Preserve the distinctions between public reachability, signed-in synthetic journeys, nominated users, live providers, physical devices and RMZ sign-off.

Use the [local test crosswalk](LOCAL_TESTS.md) to locate specific assertions for each case and the [implementation status](../STATUS.md#verification-record) for aggregate results and open gates. Start with [database checks by service](LOCAL_TESTS.md#durable-services), [restart journeys](LOCAL_TESTS.md#restart-journeys), [exports, migration and recovery](LOCAL_TESTS.md#exports-and-recovery), [Employee controllers](LOCAL_TESTS.md#employee-controllers) or [client flows](LOCAL_TESTS.md#journeys-and-actors). Track [open implementation work](LOCAL_TESTS.md#open-implementation-work) separately from release evidence. A test link identifies source. Attach a dated run on the reviewed release before updating any result.

## Read a case

1. Start with a stable ID. Use the master-plan row for the complete expected outcome and its source pages. The register adds a specific failure or interruption to exercise. Expand every applicable variant, including later milestones that complete an earlier flow.
2. Match the capability number to the actor table for client and duty coverage, then to the journey and provider tables. A journey exercises a subset of the product. Run capability checks even where the walkthrough has no example.
3. Use the [scope controls](EVIDENCE.md#scope-controls) for every run. Select the relevant evidence plan from the row. The evidence reference is the case ID plus the linked evidence type, for example `W-13 / Reception trace`. These links specify the proof to collect. They contain no results.
4. Add the reviewed run link to the case when evidence exists. A shared run can cover several cases only if it records a result for each ID, scope and variant. For example, connect a reception retry to W-13, ACT-06, PRD-10, PRD-37 and the messaging connector used. Count committed arrival, queued notice and receipt separately. Keep parcel approval and collection as a separate PRD-12 result.

## Decisions before build

[Wave 0 close](../MASTER_PLAN.md#wave-0--shared-foundation) requires review with named owners and agreement with RMZ on the page 14 targets. These role assignments are proposed. Record each person's name, authority, decision, version, date and restricted record link. Every decision below is **open**.

| Decision | Delivery owner | Proposed RMZ reviewer | Record before relying on it |
|---|---|---|---|
| Acceptance and design | Engineering lead | Product | For each SAT row, agree target, critical paths, actors, design revisions, datasets, environments, evidence boundary, exception process, reviewer and independent sign-off. |
| [Workload](EVIDENCE.md#workload) | Performance lead | Technology | Version the per-journey mix, concurrency, rates, durations, error limits, latency and uptime rules, reporting windows and site networks. |
| [Providers](EVIDENCE.md#providers) | Integrations lead | Partner operations | Confirm inventory, access and trial dates, incident contacts, retry limits, outage triggers, written simulation permissions and live retest owners. |
| [Devices](EVIDENCE.md#devices-and-design) | Client platform lead | Product | Agree supported devices, readers, native integrations, design states, accessibility checks and release traces. |
| [Migration](EVIDENCE.md#migration-and-pilot) | Migration lead | Operations | Identify cohorts, sole writers, legacy revocation path, inventory split, acceptance tolerances, rollback triggers, Finance reconciliation and cutover authority. |
| [Merge and release](EVIDENCE.md#merge-and-release) | Engineering lead | Technology | Record critical-change classification, reviewers, protected checks, approval path, release authority and proof that branch protections block a failing change. |
| [Privacy and operations](EVIDENCE.md#operating-controls) | Security lead | Security | Agree data flows, retention and security review owners, assessment dates, cost authority, continuity exercises, incident contacts and recovery objectives. |

## Record a run

Maintain a dated result in RMZ-controlled restricted storage. Use one record per case, run and variant. Preserve failures, exceptions and retests with the original result. Keep credentials, personal data, pass contents, raw provider payloads and device identifiers out of this checkout. Keep device reports outside the checkout per [CI](../CI.md#physical-test-evidence).

| Record group | Required entries |
|---|---|
| Identity | Case ID, variant, run ID, UTC time, milestone or production gate, test suite and test name, source revision or fingerprint, build/release digest, contract and design revision |
| Context | Environment, evidence type (fixture, simulator, sandbox, device, live), synthetic seed or authorised cohort reference, client, device and OS, provider account alias, interface or reader version |
| Authority | Opaque principal, ACT ID and duty, verification level, permission, tenant, campus, shift, resource and operation, plus denied and unaffected scopes |
| Observation | Expected result, actual result, outcome counts, control and retry observations, relevant timing and accessibility measures, sanitised report or trace link and digest |
| Review | Delivery owner, independent reviewer, RMZ reviewer, dated decisions and links, exception severity, owner, due date, live checks outstanding and original or superseding run link |

Record why a field is inapplicable. An unknown result stays open. Use `unverified` for absent or stale evidence, `blocked` for a named unmet dependency, `failed` for an observed failure and `verified` only for reviewed proof across the declared scope. Track each environment independently. A passing simulated run leaves its live requirement open. If scope, build or criteria change, keep the history and reopen affected checks.

## Acceptance decisions

| Decision | Evidence required | Boundary |
|---|---|---|
| Architecture complete | Reviewed contracts, data ownership and migrations, events, UI specifications and infrastructure plan | A documented choice still needs implementation proof. |
| Implementation complete | Working clients and services, independent review, reproducible builds, automated tests and component coverage | Capture [CI and release evidence](EVIDENCE.md#merge-and-release) on the reviewed revision. |
| M1–M4 accepted | Per [§9](../MASTER_PLAN.md#9-milestone-implementation-schedule), attach cases, UAT, agreed peak results, separate stress report, devices, design decisions, defects, simulation approvals and outstanding live work | Record RMZ's decision under agreed terms for each milestone. Keep proposed commercial dates and review terms separate. |
| Pilot authorised | Readiness, provider checks for affected services, migration rehearsal, security clearance, support, rollback and RMZ cutover decision | Start monitoring at first authorised live traffic. Store publication alone grants no pilot access. |
| Production accepted | Reviewed live evidence for all 13 conditions including production end-to-end tests, actual partner versions, migration, both stores, web clients and handover | Require the dated RMZ decision. Resolve every simulation against its corresponding live check. |
| Expansion authorised | [Five consecutive stable business days](../MASTER_PLAN.md#112-pilot-success-criteria) and recorded RMZ sign-off | Retest readiness at each additional campus. |

No evidence entry grants authority to spend, use real data, access providers, deploy or publish.
