# Engineering handover and one-campus pilot

**Pilot authority remains open.** Use this guide to hand a reviewed release to the next engineer and the campus duty lead. The repository contains local checks and rehearsals. Named decision-makers, live results and signed approvals must come from RMZ. Keep restricted contacts and evidence outside the checkout.

## 1. Reproduce the candidate

The receiving engineer records the revision, lockfile digest, component versions, prior compatible builds and outstanding defects. Follow [CI setup](../CI.md#run-locally) for the frozen install and Chromium. From the repository root use Node 24.10.0, pnpm 11.25.0 and [local PostgreSQL 16.14](../../tests/recovery/README.md). Use synthetic data only.

```sh
pnpm check
pnpm test:postgres
pnpm exec vitest run tests/migration tests/integration tests/journeys tests/performance --maxWorkers=1
NODE_ENV=test node_modules/.bin/tsx tests/performance/run.ts
node tools/ci/device-evidence.mjs --fingerprint
pnpm ci:verify
```

- Keep each result and failure separately. [Database recovery](../../tests/recovery/README.md), [migration](../migration/README.md), [visitor arrival](../../tests/journeys/visitor-arrival.spec.ts), [commerce](../../tests/integration/commerce.spec.ts) and [local timing](../../tests/performance/README.md) have different evidence limits. In-process requests cannot establish campus throughput. Follow the [Terraform mock checks](../../infra/terraform/README.md#local-verification) separately.
- Check the [current scripts](../../package.json) and retain component coverage, generated contract drift, restricted tests and build results. A blocked aggregate command leaves subsequent stages unverified. Obtain [matching physical evidence](../CI.md#physical-test-evidence) from the trusted runner. The release owner runs `pnpm ci:release` before promotion. Never substitute browser or simulator reports.

## 2. Decide whether to open the pilot

Record a named owner, alternate, contact route and decision time for each row. Use the [run record](../assurance/README.md#record-a-run) for each case and variant. Stop at any unmet prerequisite.

| Accountable owner | Evidence to hand over |
|---|---|
| Engineering and Release | Independent review, protected merge demonstration, prior RMZ approval for critical changes, reproducible build and rollback by image digest or compatible mobile runtime. Verify successor access to source, pipelines, licences, signing custody and reviewed reports. |
| Product, QA and Integrations | [M1–M4 decisions](../MASTER_PLAN.md#9-milestone-implementation-schedule), approved designs, all ten clients, live partner results by account, reader and outlet version, critical journeys and device checks. Record signed peak results separately from 1.5× stress. Track [provider retests](../assurance/EVIDENCE.md#providers) through live verification. |
| Security, Privacy and Platform | Independent security clearance with high and critical findings closed, approved data flows, alert receipt, recovery and site drills. Verify [actual project boundaries](../../infra/terraform/README.md#scope-and-prerequisites), Mumbai-only operation, Delhi protection and Finance-approved cost alerts. The mock plans leave these open. |
| Migration, Finance and Campus Operations | Name one campus, selected tenants, employee and visitor scope, staff roles, shifts and resources. Check existing sign-in, both systems' revocation, protected inventory, final deltas, sole writers, backup IDs, financial totals and reversal evidence using the [pilot checklist](../assurance/EVIDENCE.md#migration-and-pilot). |

Obtain a recorded RMZ cutover decision for that release and cohort. Preserve staffed emergency coverage for pilot and legacy users and active visitors. At first authorised access start support and availability measurement. Confirm pass access, one-tap SOS and staffed fallback, scoped denials and an unaffected control. Only reception confirmation may trigger the pilot host alert. Verify actual receipt separately.

## 3. Operate each shift

The duty lead records the last verified checkpoint, current backlog, oldest unresolved item, owner and next review. Use opaque references, UTC timestamps and the IST business date. Keep contacts, pass contents, PINs, secrets and raw messages out of the record.

| When and who | Compare and act |
|---|---|
| Each batch · Migration and Operations | Match source watermark, distinct accepted, rejected and duplicate rows, scoped totals and history digest. Stop on a gap or changed replay. Preserve the checkpoint and assign exceptions before continuing. |
| During traffic · Platform and service owners | Check user wait, errors, stale authorisations, SQL saturation, replica lag, audit gaps and oldest unpublished [outbox](../../packages/events/src/publisher.ts) item. Compare unique events at both analytics destinations. Investigate lag even with an empty dead-letter queue. Recover only the affected destination under the [replay procedure](../../specs/platform/README.md#isolation-on-every-path). |
| Each uncertain transaction · Operations | Trace the original business key from committed state through provider status, receipt and ledger. Keep unknown outcomes pending. A lost POS acknowledgement requires original-order lookup before any retry. Apply the [commerce decision table](../assurance/EVIDENCE.md#commerce). |
| Exit and daily close · Parking and Finance | Separate authorised vehicle release from settlement. Preserve payer, session and attempt references. Reconcile FASTag, gateway and host billing against one obligation. Issue one recovery request only after confirmed nonpayment. Escalate unresolved cases to Finance. Balance ledger, provider, bank and RMZ share in paise. Hold only disputed funds, release verified amounts when due, age documented carry-forwards and block unexplained differences. See [Finance controls](../MASTER_PLAN.md#65-financial-reconciliation). |

**At handover**, lock immediately and await local erasure. Keep the device locked on failure. Reconcile server and push revocation before resuming. Transfer server saves with original attribution and explicitly accept sensitive custody. Under fresh duty and resource checks, use the encrypted journal's opaque reference to distinguish a lost request from a lost reply. Show a committed result once. Revalidate or rescan only after confirmed absence. Route uncertain or expired items to a staffed case. Verify [both interruption points](../assurance/EVIDENCE.md#handover) after restart.

## 4. Escalate, reverse or expand

1. **Incident lead** records discovery, affected scope, owner and partner. Preserve emergency channels immediately. Follow [site, zone or regional recovery](../../specs/platform/recovery.md) as appropriate. Escalate suspected exposure or audit loss to RMZ Security and Privacy for parallel assessment. Track acknowledgement, workaround, permanent correction and retest. Proposed P1 targets are 15 minutes to respond and four elapsed hours to restore or work around, 24/7. Keep [support clocks](../MASTER_PLAN.md#103-availability-and-support) separate from monthly availability.
2. **Release lead** pauses the affected cohort for a failed critical path, revocation, ownership or finance check. Revert a compatible component only after verifying schema and client compatibility. For cohort reversal, Migration fences writes, records the checkpoint and reconciles intervening effects with Finance. Reapply revocations and erasures before returning the prior sole writer. Preserve verified payments and existing booking ownership. Require retest and fresh RMZ authority to resume.
3. **Campus Operations** signs each day's [stability record](../MASTER_PLAN.md#112-pilot-success-criteria). Keep failed days and raw downtime. Restart the five-business-day streak after verified correction of a material failure. Expansion requires separate RMZ sign-off. Track [all 13 production conditions](../assurance/TRACEABILITY.md#production-conditions) to a distinct dated acceptance decision.
