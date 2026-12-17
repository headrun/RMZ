# RMZ Portal · A07

[Web acceptance catalogue](../../../specs/ui/web/journeys.md) · [Shared isolation tests](../../../specs/ui/web/README.md) · [Evidence required](../../../docs/assurance/README.md#record-a-run)

The Next.js entry at `/` stays locked until the host supplies verified access. The separate `/preview` route is available in development only. From the repository root with the reviewed workspace installed, run `node_modules/.bin/next dev apps/web/rmz-portal --hostname 127.0.0.1 --port 3107` and open [the sample](http://127.0.0.1:3107/preview). Use synthetic references only. **Reset sample** and changing workspaces both discard the current scene. No preview action reaches a provider or persists data.

## Try the preview

| Workspace | Steps and expected outcome |
|---|---|
| Site administration · W-11 | Approve a case with the keyboard. Focus moves to the next case. Register a tenant, assign a guard for a gate window, then revoke that assignment. Check local and legacy denial separately. Enter a sample approval and template, review a drill, confirm it and check the three delivery cohorts. |
| Lobby desk · W-12 | Assign the overdue repair and compare the legacy reservation. Open Help-23, reply, then send a resolution. The closed thread keeps both messages. |
| Reception · W-13 | Scan Guest-11 and check out one member of the group. Receive a parcel. Offer custody of Parcel-31, check that collection is hidden, then accept custody. Try an incorrect pickup code and the displayed sample code. |
| Security overview · W-15 and W-16 | Inspect North-round, compare calls against the daily report, offer a call to the selected duty and review its history. Guard acceptance and closure stay in Security. |
| Campus communications · W-21 | Compose a notice, offer, poll, survey, news item, home story, banner, paid placement, event gallery or retail listing. Review the approved audience, revise the headline, schedule in IST and withdraw. Image previews show approved asset references and their descriptions. |
| Daily reconciliation · W-22 | Trace an exception, enter evidence, owner and next review, then confirm closure. In Partner accounts, open a sample partner, inspect sale terms and put 50,000 paise on hold. Check ₹34,700 remains available from ₹35,200, then enter resolution evidence and release or adjust the hold. |

## Connected integration

A trusted client composition root creates a fresh `openWorkspace` binding in [binding.ts](src/binding.ts) for each verified request or browser session. Never serialise the API, credentials or grant into page props. Supply the matching shared API client, role, tenant, campus, resource, MFA and duty, IST business day and UTC visit window. Route credentials through the protected gateway adapter. Enforce origin and CSRF checks, private responses and current writer checks on all protected operations. Browser checks control presentation only.

[Live panels](src/live.tsx) use the generated hooks inside a request-local `QuerySessionProvider`. The six queues require their respective base read permissions. Additional reads and commands require direct permission. Site administration also requires verified MFA. Lobby, reception and supervision require an active shift. Bind a trusted reader to the assigned desk and operator. Without it, pass and recipient verification stay unavailable. Hiding, offline, lock or scope replacement retire the local session. The host owns idle policy, remote revocation, cross-tab notification, fresh authentication and secure cleanup.

Writes require a journal that durably reserves an opaque operation reference under [§7.4](../../../docs/MASTER_PLAN.md#74-shift-handover). Confirm uncertain outcomes under fresh authority with the owning service. Only return RESOLVED after a verified outcome or documented transfer to a staffed case. Never replay prior credentials, a pass or an unknown submission. [Receipt checks](src/audit.tsx) use the original service and reference. They do not clear a blocked journal.

Connected controls under direct grants include the following.

- Site administrators can review campus inventory, change parking quotas, check the current tower slot before changing availability, edit departures on a published shuttle line and read permitted outlet, retail and publication previews. Broadcasts require the campus resource. Campaign approvals, audiences and actual delivery remain with the service.
- Support staff can page through conversations and case history. A missing booking or request feed marks totals incomplete and can be retried separately. Reception can confirm a draft parcel and record custody transfers. The property desk uses the reviewed claim version and the held item version before recording a return.
- Supervisors see active calls alongside daily coverage. Security and Finance reports compare to their current operational records. Content engagement requires the selected publication and day. Survey totals also require the publication version. [CSV export](src/reports.tsx) requires all export grants and a current snapshot. Request, status check, claim and download are separate actions. Check the access record after interruption.
- Finance can review payments, refunds, exceptions and partner payouts, including the terms at sale, approvals for revised terms, holds and dispute resolution. The report cannot close a ledger. The service independently checks unresolved balances and statement verification.

## Headrun site administration

Use the MFA-protected **Site administration** workspace in the [Headrun host](../../../tools/headrun/portals/admin.tsx). The site grant is bound to the current browser session, tenant and campus. The review queue shows case and evidence references without contact details.

- **Unlisted employee** means the applicant verified a company email. Match the full case reference from Customer and confirm employment with the tenant. Approval creates level 1 access, after which the applicant needs a new email code. Rejection closes that application. **Employee access review** records an existing employee’s decision and leaves their pass and grants unchanged.
- In member mode, **First tenant administrator** requires a server-configured nominee and a deliberate confirmation. Compare the tenant, campus and both references. An appointment receipt requires the expected site. The administrator signs in separately with MFA. Without a nominee the panel reports that setup is unavailable. Sample exercises remain isolated to the legacy pilot.
- Where staff assignments are enabled, **Open duty roster** shows eligible employee labels and the server’s available stations. Select a station and match the employee label with Customer. Review the IST window and enter a fresh authenticator code. To end the selected duty, review the assignment and confirm revocation with a new code. This leaves other access alone. Verify custody separately.
- The [staff adapter](../../../tools/headrun/portals/admin/staff-api.ts) uses the private host endpoints and a [separate encrypted reference](../../../tools/headrun/portals/admin/staff-journal.ts). If a reply is lost, open the roster under the same verified site grant and use **Check duty status**. A missing, mismatched or expired receipt keeps the change unresolved. Give the displayed reference to site support. Never repeat an uncertain change or copy the authenticator code.

## Local checks

Run these from the repository root.

```sh
node_modules/.bin/tsc -p apps/web/rmz-portal --noEmit --incremental false
node_modules/.bin/eslint apps/web/rmz-portal/app apps/web/rmz-portal/src apps/web/rmz-portal/tests --max-warnings=0
node_modules/.bin/vitest run apps/web/rmz-portal/tests --maxWorkers=1
node_modules/.bin/vitest run --config vitest.pilot.config.mts tools/headrun/portals/admin --maxWorkers=1
node --import tsx --test specs/ui/web/validate.test.ts
```

[Vitest](tests/portal.spec.tsx) covers server rendering, jsdom interactions, synthetic gateway responses, scope changes, duplicate clicks, stale records and lost acknowledgements. Browser verification used a disposable copy of the Next app on loopback with installed Chromium. Check the locked root and try each preview journey at 320, 390, 768 and 1280 CSS pixels, including the expanded results and keyboard focus after approval.

## Integration limits

The sample and test transport are synthetic. Production authentication, physical readers, live provider delivery, asset retrieval, independent statements, secure journal persistence and actual custody transfers still require integration evidence. The contracts provide no site-admin report audience, general grant or dispute directory, or unrestricted audit log. The general portal can revoke the duty just returned. The Headrun host can also revoke the current version of a specific station assignment from its private staff roster. Dispute resolution uses the receipt returned in the active payout view. Earlier or externally opened cases require the authorised service workflow. Keep other audiences and undisclosed resources denied. Review the design with RMZ and follow the [integration and release gates](../../../docs/CI.md).
