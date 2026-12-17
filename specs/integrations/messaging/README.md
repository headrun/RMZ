# W17 · Messaging providers · v1.0.0

[Master plan §§6.1, 7.4, 8 and 16.4](../../../docs/MASTER_PLAN.md) ·
[Notifications S02](../../services/notifications/) · [Partner prototype](../../../services/partners/messaging/)

[contract.ts](contract.ts) defines one private server interface for SMS, email, WhatsApp and FCM/APNs.
[scenarios.test.ts](scenarios.test.ts) exercises it with fixed synthetic identities, a controlled clock,
scripted responses and an in-memory receipt verifier. Only the test file constructs a simulator.
The prototype uses injected transports and a process-local ledger. Its transport tests and these scenarios
provide separate evidence. Neither proves durable delivery, callback authenticity or physical device behaviour.

## Routes and acceptance

| Channel | Server configuration and content | Synthetic cases and live checks |
|---|---|---|
| SMS | RMZ registered sender and approved template revision. Resolve OTP, pass, alert, guest pickup or order update at dispatch. | W-01 rejects expired OTP and template rejection ends the attempt. A late receipt never extends a code. Verify sender and carrier receipts. |
| Email | Verified RMZ domain and matching sender. Welcome, OTP, verification, pass and receipt. | W-01 races duplicate dispatch, retries a confirmed temporary failure and records a bounce. Verify domain, suppression and bounce semantics. |
| WhatsApp | RMZ-selected BSP, sender, approved template and language. Invitation, update, pass, guest pickup or order update. | W-03/W-04 isolate each guest. Test template rejection, lost responses before receipt and after commit, callback replay, reordering and wrong-account evidence. Verify BSP lookup and rate limits. |
| Push | One current installation per binding. Pin app identity and platform to FCM project and Android package or APNs topic. Send only an opaque hint ID. | PRD-37/42 and W-13 cover six apps on Android and iOS, expiry, unregistered target, shift change and stale links. Verify sign-out, rotation, offline lock and foreground, background and terminated states on each installed app. |

The prototype's `sendOtp` and `send` take epoch milliseconds and lower-case channels. Convert UTC at
the adapter boundary. Its `accepted` maps to `ACCEPTED`. FCM `validated` is a dry run. The prototype
uses a generic visible alert. The S02 data-only hint, mail verification and receipts, WhatsApp
invitation and general update templates, live transports and persistent reconciliation remain to build.
Do not deploy the prototype as the shared-tablet adapter or stack its internal retries with S02 retries.

## Delivery and recovery

1. S02 resolves one approved intent per recipient. Verify source grant, purpose, consent, recipient,
   tenant, campus, role, resource, shift and expiry against the active writers before each send or retry.
   Suppress withdrawn or out-of-scope work. Code-only sign-in needs no contact. For guest pickup,
   resolve only the outstanding order and its expiring code. Never send pickup for desk delivery.
2. Lock the message and commit its numbered attempt before I/O. Pin account, environment, interface
   version and template. Keep one opaque provider key per message and route across retries. Resolve
   vault references only for the intended provider. Never forward internal scope fields, log addresses,
   OTPs, passes, device identifiers or raw bodies, or expose those fields in receipts.
3. Only confirmed non-submission can trigger a bounded retry with backoff, a new attempt ID and fresh
   authority before expiry. The fixture permits one. Retire only the matching unregistered binding.
   Stop on permanent failure. Keep `ACCEPTED` separate from `DELIVERED`. Timeout, crash after claim
   or inconclusive evidence means `UNKNOWN`. Look up the original attempt. Block replay and channel
   switching while uncertain or accepted. Escalate missing lookup capability or conflicting evidence.
4. Authenticate original callback bytes, account and freshness before resolving the stored attempt.
   Derive a stable receipt ID from account and provider event. Pass only S02's receipt projection and
   current version to `recordNotificationReceipt`. Preserve late evidence without regressing state.
   Roll back the receipt and state together on failure. Reconcile after restart before resuming dispatch.
5. W-03/W-13 use one host intent per confirmed visit, member and host. In the pilot only reception
   confirmation qualifies. A new eligible operator checks `getVisitorOperationStatus` from the encrypted
   reference journal. A missing check-in needs a fresh scan. A committed one returns its scoped result.
   Expired or ambiguous references require staffed review. Never replay the old credentials or alert.
6. Lock and suppress hints immediately on handover. Clear local notifications and revoke the server
   binding, retrying offline revocation on reconnect. Require a fresh assignment, current registration
   and `resolveNotificationHint` before opening. Recheck the target domain. Use scoped polling for
   missed updates. Safety dispatch and escalation remain independent of push.

## Verification and release

Run from the repository root with the reviewed pins.

```sh
node --permission --allow-fs-read=. --test --test-isolation=none specs/integrations/messaging/scenarios.test.ts services/partners/messaging/index.test.mjs
pnpm exec tsc --noEmit --strict --allowJs --skipLibCheck --target ES2023 --types node --module preserve --moduleResolution bundler --allowImportingTsExtensions specs/integrations/messaging/*.ts
```

S02 owns recovery. The connector owner must record each campus, provider account and version,
approved senders and templates, incident contact, retry limits, lookup support, processing locations,
retention and deletion route before live use. These details and RMZ approvals are open. Restrict
simulator controls to authorised development and test operators. Reject simulation in production.
Keep scenario approval, sandbox, physical device and live evidence separate, with trigger, expected and
observed result, build, reviewer and retest owner. During rollback pause dispatch, preserve pending
attempts and receipt processing, restore the reviewed adapter and reconcile before reopening.
