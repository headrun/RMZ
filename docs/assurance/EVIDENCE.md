# Acceptance test plans

[Register](TRACEABILITY.md) · [Run record and decisions](README.md#record-a-run)

Use these protocols with the full master-plan criteria. They describe work to perform. No run, result, sign-off or operating permission is asserted. Use synthetic fixtures for development and rehearsals. Live tests require separate authority, scoped accounts and approved data handling.

## Scope controls

For each applicable [case](TRACEABILITY.md), keep the intended success, denial, unaffected control and interruption observations together.

| Variant | Change one dimension at a time | Preserve as evidence |
|---|---|---|
| Allowed | Start with a synthetic actor assigned to tenant T1 at campus C1, with verified role, duty, shift, resource and operation. | Approved permission, client, record version, expected result and authoritative committed outcome. |
| Tenant denial | Keep C1, try a T2 record or substitute T2 in the request without authority. | Denial or zero unauthorised rows. Verify no disclosure, mutation, downstream effect or cached result. |
| Campus denial | Keep T1, use C2 with different verification or duty rules. Include missing or inconsistent scope. | Same denial checks and a recorded reason. Ensure a deliberately campus-wide operation reaches every intended T1 and T2 recipient at C1 and nobody at C2. |
| Other boundaries | Vary principal, verification, role, shift, tower, outlet, organiser, resource or operation. Try a stale token, notification, export, deep link and queued action. | Audit permitted and denied actions. Check actual UI, API, storage and event recipients. Preserve staffed safety alternatives on failure. |
| Unaffected control | Re-run a valid duty or authorised operation at T2/C1 and T1/C2 with their own actors. | Confirm their expected results and compare before/after counts. A universal denial fails the case. |
| Retry and recovery | Disconnect before receipt and after commit before reply. Retry under fresh authority, race duplicate operations and vary the original payload. | Count effects by business key. Require one outcome or visible resolution work, no silent replay and no second effect. Reject key reuse with changed input. |

For a platform control without a user session, substitute its actual boundary, such as project, service identity, deployment target, branch or evidence store. Record why tenant or campus variants do not apply. Never infer broad access from a client or persona name.

Verify scope on the active writer even with stale or unavailable cache. Exercise non-owner database connection reuse after commit, rollback, cancellation and statement error. Deny foreign writes and tenant changes. Test all six client key dimensions, request-local server clients, late responses, reconnect, restart and permission recheck on conditional reads. Follow [§4.2](../MASTER_PLAN.md#42-connection-pooling-and-access-control), [§5.3](../MASTER_PLAN.md#53-identity-revocation-and-legacy-access) and [§16.1](../MASTER_PLAN.md#161-one-source-for-each-schema-and-shared-hook).

## Identity

- M1 starts with a site admin, first tenant admin, second tenant and second campus. Compare OTP, no-contact code, individual invitation, corrected bulk rows and verified company-domain registration. Record identity resolution, ambiguous matches sent to site review, three verification levels, admin MFA and role-specific denial after revocation.
- For W-08, use the illustrated synthetic import. Count valid invitations, issues, corrections, skips and duplicates by row reference. Retest the same input and the no-PII path.
- Test purpose-specific employee and guest consent, withdrawal, downstream acknowledgement, failed delivery, deletion and restore-time suppression. Verify masks, expired support access and the four log streams. Repeat the M1 fixture on M2 visitor services and the full M4 journey.
- Test single-duty revocation separately from [employment termination](#migration-and-pilot). A delayed event or stale cache cannot extend a revoked grant.

## Handover

Use [§7.4](../MASTER_PLAN.md#74-shift-handover) for all five operational apps. Test idle lock, expired duty, sign-out and reassignment. Record the time protected views disappear and old actions stop. Confirm cancellation, polling shutdown, discarded late replies and removal of query state, forms, navigation, operator storage, secrets and delivered notifications. Force cleanup failure and confirm the device stays locked. Reconcile pending server and push revocation after offline recovery before resuming work.

Repeat both disconnect points in the scope matrix. Switch staff, restart and reconnect. Exercise one arrival, parcel, server-saved draft, pending save and unsaved form with eligible and ineligible incoming staff. Inspect only permitted metadata from the separately encrypted device journal. It carries opaque references and no credentials, pass images or form bodies. Preserve server-confirmed work and original attribution. Clear unsaved input. Require explicit acceptance for custody and sensitive work.

Under fresh authority look up the original operation. For committed work show the scoped outcome once. For a missing result require fresh validation or rescan. For ambiguous or expired references or unavailable journal storage, verify a staffed exception. Prove at most one arrival alert, no cross-operator disclosure and no action by the former session. Preserve a reference until acknowledged or transferred to a durable audited case.

## Arrival and safety

- Record site, reader type and version, pass representation, entitlement state, scan times, authorised decision and app-visible passage. Compare rotating QR, NFC and Apple and Google Wallet on compatible installed equipment. Include guest, cab and courier passes.
- In the pilot only a successful reception check-in confirms arrival. Test gate and desk races, desk-first, separate group members, denial, outage, checkout race and replay. Count one arrival and one queued host alert per guest visit. Measure actual receipt independently. Keep the alternative first-scan policy disabled in production and test only in a separate fixture. After checkout, challenge the link from a second browser and check remaining service rights expire.
- At the gate and desk log intended recipient approval separately from atomic parcel collection. Test lost or expired codes, reassignment and competing claims. Apply [handover](#handover).
- For employee and guest SOS, capture one-tap initiation, location age/source or landmark fallback, dispatch, acknowledgement, escalation, response, supervisor record and closure. Rehearse unavailable location, network or push and a verified staffed alternative. Check guard checkpoints, exception-only view and supervisor report. For an authorised drill reconcile the intended and actual audiences including legacy and active guests, failures and exclusions.

## Mobility

Link vehicle, bay or charger, entitlement, provider session and one financial obligation using opaque references. Compare automatic fees and receipts across FASTag, plate, same-pass fallback, visitor link and host billing. No separate parking ticket is needed. Separate authorised release from settlement. Reconcile the original pending attempt before any retry. For confirmed unpaid exits test automatic recovery request and Finance escalation. Verify a zero-due receipt where applicable.

Compare fixed and flexible pools before a quota race and after release. For valet record the assigned operator, bay, repeated advance requests, rejected PIN, accepted transfer and one return fee. Exclude the PIN itself. For EV verify the equipped location, exclusive slot, meter and receipt after interruption. Reconcile M2 activity against M3 [funding rules](#funding-and-finance).

## Commerce

Compare the app and invited guest's same-page outlet QR journey against the live POS menu, prices and stock. Verify registration-free session transfer, UPI, card and other supported methods, server-confirmed payment, live status and SMS or WhatsApp pickup delivery. Deny payment at the counter. After visitor checkout retain access to the outstanding pickup only.

| POS or delivery state | Compare against the order, funding and fulfilment records |
|---|---|
| Response lost | Look up the original reference. Retry with the same ID only under proven duplicate protection and agreed limits. Otherwise keep pending, notify and assign review. A timeout alone cannot cause another charge, refund or code. |
| Confirmed rejection | Reverse captured cash and eligible benefits once, exclude payout and keep closed after late success. Track an uncertain refund by its original reference, then escalate at the agreed deadline. |
| Pickup ready | Validate one outlet-bound expiring code under competing redemption and prove no runner job exists. |
| Desk order ready | Verify one funded job, no pickup code, one active destination per runner, visible progress, explicit transfer after pickup and an open reason on failed handover. One Delivered tap records the order, runner and time once without recipient proof. |

Retain the outlet POS workflow for fulfilment and compare each authorised portal report to its outlet's sales, offers, ratings, orders and payouts. Exercise [each version](#providers).

## Funding and finance

Match gross amount, effective terms, discounts, benefit funding, cash, fees, taxes, RMZ share, partner payable, adjustments, refunds and settlement in integer paise. Verify balanced debits and credits and stable payer, gateway, outlet or organiser and bank references. Race benefit use. Test zero cash without a gateway charge, partial funding on the residual only, decline, late capture, cancellation and restoration of eligible benefits and points once. Record an adjustment when an expired entitlement cannot be restored.

Check disputes with the [M3 example](../MASTER_PLAN.md#m3--commerce-delivery-payments-and-finance) of ₹35,200 due, ₹500 held and ₹34,700 released. Verify actual provider support. Trace delayed settlements, duplicate callbacks, failed payouts and partial refunds after payout. Carry only documented balances with age, owner, next action and evidence. Block daily closure for unexplained gaps. Retest restored orders against external records before permitting any additional financial effect.

## Reservations and admission

Race the last slot across roles, quotas, paid, free and voucher paths. Compare capacity, legacy ownership, hold expiry, authority at commit, funding and final reservation. Repeat a late capture with the slot free, reallocated or inaccessible. Reverse once, with no recreated reservation or extra benefit use. Race simultaneous doors against one entitlement. Verify event, person, door, time, cancellation and refund checks. Offline clients cannot confirm exclusive outcomes. Trace a paid ticket through admission, organiser terms, refunds and settlement.

## Workplace and content

Compare scoped lists and detail records across phone, tablet and portal. Trace assignment, progress, repair proof, closure, notifications, claims, help history and ratings to the eligible recipients. Recheck membership after duty and tower changes. Compare schedules, listing hours, offers, banners, targeted news, polls, surveys and galleries across allowed and excluded audiences. Repeat after revision, expiry, withdrawal, reconnect and stale-cache delivery. Reconcile responses and same-day views, taps and redemptions with [both data destinations](#operating-controls).

## Providers

The integrations lead maintains a versioned inventory per [§8](../MASTER_PLAN.md#8-third-party-integration-plan). For all [ten categories](TRACEABILITY.md#providers), link the case to its capability, actor, client, exact account alias, interface or hardware version, site, data-flow approval, access date, escalation contact, retry and lookup rules, reconciliation, test result and live retest owner. Keep simulator, sandbox and live outcomes separate.

1. Run deterministic contract fixtures with controlled time against the same business interface, including delays, duplication, reordering and the category failures. Restrict simulator administration and test that production cannot select a simulator.
2. For a delayed dependency, record written RMZ approval of the precise scenario, trigger, expected outcome and permitted milestone use. Record outstanding live checks, due dates and owners. Verify the actual transport, installed equipment, failure recovery and reconciliation before the affected service launches. Complete authorised production checks after cutover.
3. Reconcile the POS inventory by location, outlet, vendor and version with lookup, cancellation, commercial scope, sandbox, live and retest results. Include every distinct system identified before commercial sign-off. Escalate new interfaces for written resolution and keep missing outlets open.
4. Check actual sender/domain, provider and template approval, dispatch, acknowledgement, receipt, suppression and deduplication separately. Verify delayed, rejected, ambiguous and replayed messages. Confirm access and parking providers, route trial dates and equipment with RMZ. Retain employee and web guest route trials, accessibility, failures and recommendation.
5. For SAT-03 time a configuration-only layout or flow change in hours, staged validation and rollback. Configure a tenant and campus, add a capability and check backward compatibility. Compare release digests before and after a gateway swap and new meal-card provider. Only adapter and configuration may change for the swap. Test signed callbacks, refunds, reconciliation, replay and rollback with the same app binaries, web build and unrelated service images. A required new native SDK fails the swap test.

## Workload

The performance lead versions the [§10.2 workload](../MASTER_PLAN.md#102-performance-testing) with RMZ before build. Use a 200,000-record synthetic population for the 150,000–200,000 user scale. Specify per-journey peak concurrency and requests per second separately. Agree mix, burst and soak durations, error and latency limits, test data, measurement boundaries, regional topology, site and cellular networks, device mix and acceptance environment. Include polling, reconnects, contention and analytics.

| Stage | Agreed peak to demonstrate | Capture in a separate 1.5× run at the same mix |
|---|---|---|
| M1 | Morning sign-in, bulk onboarding, grants and notification bursts | Backlog age, denial integrity and drain time |
| M2 | Entry, simultaneous gate and reception scans, parking, group arrivals | Missed or duplicate entries, recovery and payment outcomes |
| M3 | Entry and lunch together with POS and payment callbacks | Order delays, retry safety, settlement totals and continued gate access |
| M4 | Combined earlier flows, last-slot bookings, multi-door admission and reporting | Contention, unique allocation and admission, impacts on entry and orders |

Use planning p95 values of ≤300 ms for gate decisions, ≤500 ms for routine reads and ≤1,000 ms each for orders and bookings pending target agreement. Record total customer wait, internal latency and verified external waits. Count overlapping provider waits once and retain internal queues, retries, errors and recovery. Report peak and sustained results separately from stress capacity.

Exercise all 13 databases on the starting hardware. Record throughput, errors, CPU, memory, pool saturation, plans, disk latency, replica lag, maximum queue age, actual loss, downtime and recovery. Repeat under cache bypass, backup, heavy export, Mumbai zonal failover and isolated Delhi promotion and failback. Verify zero normal Delhi traffic, effective fencing of old writers and jobs, current grants and no repeated charges or allocations. Compare measured recovery to [§21.3](../MASTER_PLAN.md#213-recovery-objectives), keeping incident and availability measures separate.

## Devices and design

Start in M1 and repeat against the selected release. Use the [exact CI evidence format](../CI.md#physical-test-evidence) and [hardware matrix](../MASTER_PLAN.md#163-agent-workflow-and-hardware-acceptance). Record app, build, fingerprint, binary and report hashes, OS, hardware model, SDK, reader/provider version, test time, actual refresh mode, settings, trace, outcome and workaround. Independent review must verify provenance. Browser, Expo Go, simulator and export checks cannot certify installed hardware.

- Per W task record steps, taps, elapsed time, interruptions, design revision, device, accessibility observations and causes of delay. Compare to the illustrated workflow and approved design. Test default, loading, empty, success, error, denied and offline states on appropriate phone, tablet and desktop layouts. Check contrast against active tokens, text scaling, keyboard and focus restoration, accessible names, screen readers, reduced effects, touch targets and disabled actions. Preserve one-tap pass and SOS access and verify intended feedback with motion and haptics unavailable.
- Use installed custom development builds on physical iOS and Android for operational and native checks. Exercise Employee and Delivery Runner on phones, the other operational clients on tablets, both tablet orientations, lower-end phones, handheld field work and slow connections. Test pass rotation, sustained scanning, Wallet, NFC, camera denial, interrupted UPI return, indoor navigation, foreground/background/terminated push and [handover](#handover). Displaying a pass requires no camera permission.
- For each release capture iOS Instruments and Android frame traces. Exercise the same binary per platform at 60 Hz (≤16.67 ms) and 120 Hz (≤8.33 ms). Record distributions, dropped frames, rapid navigation, scrolling, demanding interactions, expected haptics or intentional silence and installed Maestro outcomes. Match the exact reviewed source and binary. Repeat after relevant changes. RMZ retains final design approval.

## Migration and pilot

The migration lead and Finance compare [§11](../MASTER_PLAN.md#11-legacy-migration-and-production-rollout) checkpoints by cohort, tenant and campus. Record approved source mapping, stable IDs, sole writer, change watermark, totals, sampled histories, exceptions, owners and dates.

1. **Inventory and rehearse.** Map users, tenants, outlets, permissions, credentials and histories. Verify sign-in without re-enrolment. Rehearse initial load, deltas, duplicates, missed updates and reversal. Match counts, active entitlements, balances and payment totals. Preserve legacy ownership of existing bookings through cancellation, fulfilment, refunds and benefit adjustments. Segregate unsynchronised inventory in both systems.
2. **Challenge departure.** Revoke an employee with two sessions, Wallet pass, bay, future group invitations, voucher, paid legacy booking and new hold. Delay events, disable booking sync and replay. Prove denial in both systems before cohort admission. Reclaim, invalidate and route obligations once. Keep uncertain inventory blocked until confirmed, with an acknowledged legacy case where needed. Preserve unrelated duties and history.
3. **Exercise rollback.** On failed critical journey, ownership, revocation or finance comparison pause the cohort. Fence the writer, account for intervening payments, replay revocations and erasures, reconcile both inventories, restore the prior route and sole writer. Verify no double fulfilment, restored access or reversal of a verified payment. Record correction and RMZ authority before resuming.
4. **Prove continuity.** Rehearse [§22](../MASTER_PLAN.md#22-campus-connectivity-and-business-continuity) with assigned local leads and alternatives. Interrupt between gate and reception, change shifts and reconnect. Repeat with payment, POS and booking ambiguity. Keep pilot, legacy and guest emergency coverage throughout. Confirm fallback and backlog recovery.
5. **Observe the authorised pilot.** Start monitoring and support at first live traffic. Agree uptime denominator, sampling, exclusions, partial outages and month-one calculation before build. Retain raw and eligible downtime. The proposed 99.9% monthly target and any contractual start change require written agreement. Keep pilot data.
6. **Decide expansion.** For five consecutive business days record no duplicate charges, bookings or unauthorised access, no open critical or high defects, agreed performance, daily close without unexplained gaps, successful handover, audit delivery, backup integrity, current fallback, staffed support and rollback readiness. A documented balance alone need not break the run. Restart after material failure is corrected and verified under the engineering default. Obtain RMZ sign-off.

## Merge and release

Follow the [CI runbook](../CI.md) and [§10.1](../MASTER_PLAN.md#101-automated-quality-gates). Keep local, hosted and release records separate.

| Boundary | Proof the reviewer must inspect |
|---|---|
| Development | Capture the reviewed revision, pins and `pnpm check` result. Inspect indirect dependencies, duplicate logic and generated output. |
| Integration | Run `pnpm ci:verify`. Preserve restricted service tests, scope isolation, handover, Expo compatibility and Doctor, disposable native generation, exports, browser journeys and applicable development-device evidence. Track any planned check absent from the current pipeline. |
| Quality | Require type checks, lint, schema and generated-client reproducibility, compatibility, tests, component coverage, dependency, secret and source scans and reviewed infrastructure checks where applicable. Include unexecuted production source and justify generated exclusions. Report ≥80% line coverage per component and 100% of critical journeys as engineering gates. Confirm acceptance targets with RMZ. Expose skipped, empty, absent and failed suites independently. |
| Merge | Verify the protected branch, mandatory hosted status and independent human review on the exact change, including agent work. Record criticality and prior RMZ approval for critical changes. In an isolated test repository demonstrate blocked merge for a failing test and missing critical approval. Retain policy, status, change digest, approvers, timestamps and blocking decision. Local success cannot establish hosted enforcement. |
| Promotion | Run `pnpm ci:release` on the candidate. Inspect matching physical evidence for both platforms and separate independent security clearance, reviewed digest, rollback and release authority. Missing, stale or mismatched reports block release. |
| Publication | Match app identities, signing ownership, builds and live listings for six apps on both RMZ store accounts, four live web clients and campus configuration. Test restricted staff sign-in and pilot access independently. |
| Transfer | Rebuild from a clean RMZ checkout. Rehearse deployment and rollback with authorised successor access. Verify continuous repository custody, infrastructure, contracts, ADRs, pipelines, migration tools, licences, continuing rights, runbooks, cost forecast and evidence references. |

## Operating controls

- **Security and privacy** — Trace PRD §6 and [§§18–20](../MASTER_PLAN.md#18-pii-classification-and-data-lifecycle) to identity, data flow, regional storage and processing, encryption, secrets, isolation, audit, retention and deletion controls. Use sample results with control, owner, frequency, date, reviewer and remediation. Retest critical and high findings to independent clearance before launch and every major release. Keep audit readiness separate from certification.
- **Environments and recovery** — Review deployment identities, policies, actual regions, keys, billing, state and spend separately by project. Verify alert routing and non-production isolation. Restore both instances and each logical database in isolation with outbound effects disabled. Exercise tenant-only recovery and PITR. Validate backup integrity, current privacy and access decisions, deduplication and reconciliation before reopening. Record [recovery results](../MASTER_PLAN.md#212-restoration-and-rehearsal).
- **Detection** — Verify sanitisation in application, security, audit and business streams. Exercise audit delivery failure, escalation, approved crash destination, controlled crash, alert, response and recovery with synthetic evidence. Record owner receipt and timestamps separately from provider acknowledgement.
- **Analytics** — Catalogue every approved screen and key action across ten clients. Match expected unique IDs, schema versions, consent, scope, timing and actual counts independently in the data store and analytics tool. Test loss, duplicates, delay, disorder, conflicting payloads, failed sink and targeted replay. Agree the delivery window. Compare scoped reports and expiring exports with [§17.4](../MASTER_PLAN.md#174-analytics-delivery-and-reporting). RMZ owns its dashboards.
