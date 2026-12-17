# Payments and Finance

[Service rules and acceptance cases](../../specs/services/payments-and-finance/README.md) · [Public contract](../../packages/contracts/payments-and-finance/index.ts) · [Shared persistence](../../docs/architecture/POSTGRES.md)

## Runtime

Use `createPostgresService(options, { pool, key, verify })` for persisted operations. Supply a private service database pool, a stable externally managed 32-byte key and a verifier that checks the active Identity writer without taking the Payments lock. Bind browser sessions and validate worker identities before dispatch. The verifier must reject stale grants, expired duties and wrong resources even during replay. The local `createService(options)` factory has no restart guarantee.

Apply [000.sql](../../packages/db-core/migrations/000.sql), [001.sql](../../specs/services/payments-and-finance/001.sql), [002.sql](../../packages/db-core/migrations/002.sql) and [003.sql](migrations/003.sql) in order using a separate migration owner. Register the restricted `rmz_runtime` login for this private service and grant the common runtime privileges defined by db-core. Preserve FORCE RLS. Use the [isolated harness](../../tests/postgres/harness.ts) for synthetic tests.

Each transaction holds the shared service, tenant and campus lock. The service restores the latest attempt and terms by ID from independently encrypted records. It writes changed records, relational projections, audit, command receipt and CloudEvent outbox on one connection. Projection errors roll back the transaction. Paired positive debit and credit lines are immutable. Scope, source and provider indexes exclude duplicate collections, reimbursements and settlements. A provider reference identifies one movement in one account. Use a unique provider movement ID for each transfer, even for a shared settlement batch. Keep the account namespace stable across provider changes. Bank settlement evidence updates the original instruction. Never replace a dispatched instruction on a timeout.

## Trusted ports

Only `dispatch(call)` serves public operations. The source callback resolves trusted price, actor, resource, method, current eligibility and account routing. Mobility supplies its original obligation ID for parking and EV sessions. Other service sources use the locally allocated ID. Approval, evidence, schedule, refund and checkout functions are side-effect-free server lookups. The checkout handle represents the reserved attempt. A handle or browser return cannot confirm payment.

For metered EV charging, Mobility keeps the reservation unpriced until the final reading and invoice agree. Finance stores the final meter, provider session, tariff, reading time and energy values in the encrypted obligation. The pilot checks that evidence again on payment and recovery. The original hold deadline applies only to prepaid checkout. A completed zero-usage session issues a receipt without a payment attempt. Running estimates cannot create a receipt.

The optional `employeeCheckout` adapter resolves an authenticated owner snapshot for a new bill, purchase benefits or payment method. The service pins it to that request and checks it again before committing a new attempt. Historical receipts remain bound to the original payer, role, campus and resource under a current assignment. `listMyPaymentActivity` includes eligible vouchers for that resource, the beneficiary’s available points and earned, spent, restored and reversed points per payment. The activity timestamp is when the bill opened. `capturedAt` and `refundedAt` record verified ledger movements. Earlier records can omit these timestamps and the refund reason.

Visitor requests require `Source.visit` with the original member, visit, entitlement and tower IDs. The private `visitorPayment(actor, request)` adapter must resolve the active Identity writer grant, the Visitors entitlement and the current Food or Mobility owner proof. The service checks all three on each request, including replay, and again before PostgreSQL commit. It pins the verified source for the invocation. The grant, entitlement and owner projections never enter the public schema. A missing adapter or stale proof denies access.

- An active `VISIT` grant can fund the member's pickup order at an eligible outlet with both Food and Food payment enabled. Pass the requested purpose to `lookupGuestOrder`. Starting checkout requires a current hold. Status reads still verify the original order. A post-checkout order grant cannot access Finance.
- Mobility opens the obligation on the original ticket. A `VISIT_PARKING_PAYMENT` child grant and a subsequent `PARKING_PAYMENT` grant both use that parking ticket ID as the immutable payer resource. The authentication session ID remains separate. After checkout the existing ticket and obligation must predate or coincide with checkout, and `parkingExit` must have requested payment. Only `UNPAID` and `REQUESTED` permit an attempt. A pending or escalated ticket permits status checks only.
- Visitors can select available UPI or hosted card methods. Operation recovery checks the original command, obligation and current owner. Voucher, points, meal card, automatic rails, refund and account-history operations are unavailable to visitors.

Payments can read Food ownership while the Payments transaction holds its campus lock. In the other direction, fetch an authoritative versioned funding snapshot before entering a Food transaction. A reverse nested lookup can deadlock. Keep provider calls outside either transaction.

For private work use `run(actor, 'payments-and-finance.' + method, s => s[method](scope, ...args))` with a verified `payments-worker` identity scoped to its campus. A source service can use `lookup` only on its source ID. Events can also use `eventEvidence` on that registration. Returned objects are detached. Never retain an instance, send a webhook body into the engine or call a provider during the transaction.

- `pending` returns persisted checkout, refund and transfer references plus event and recovery history. The relay must use the committed transaction outbox for publication. Claims need provider status lookup and downstream deduplication by immutable attempt, refund or transfer instruction ID before any retry.
- `paymentInstruction` reads one private, committed source, pending timestamp, attempt and any reserved refunds. Only the payments worker can invoke it. The [Headrun simulator](../../tools/headrun/options/commerce/settlement.ts) checks its dedicated test account and stable reference before verifying a result. A meal card declines, a card completes on status lookup and UPI stays pending until a lookup at least five seconds after submission. The pilot does no background polling or external payment processing. The gateway serialises related owner requests to prevent nested lock inversion.
- `verifyAttempt`, `confirmRefund` and `settleTransfer` accept independently verified provider or bank evidence. Confirm the signed callback, merchant, account, original instruction, currency and amount at the connector. A duplicate cannot reapply the movement. Check the authoritative result after an unknown commit.
- `posReview` opens a single pending case when an order has confirmed funding but the outlet response is unresolved. The authenticated final order decision clears the case. Opening a case never changes funding or instructs a refund.
- `parkingExit` records physical release separately from collection. The worker uses `escalateParking` after recovery fails. `deliveryCompleted`, `bookingConfirmed` and `employeeOffboarded` accept authenticated source facts. `runPayouts` reserves only currently due, unheld balances, optionally for a single payout ID. `reportDifference` and `matchException` control unresolved gaps.
- Totals use the IST business date. A close requires fresh matching evidence, no unexplained or undocumented balances and an ended day. Corrections post to an open day. Integer split rounding and the order of retained, fee and tax adjustments need Finance approval.

## Local verification and limits

From the workspace root run the following.

```sh
node_modules/.bin/tsc -p services/payments-and-finance --noEmit
node_modules/.bin/eslint services/payments-and-finance/{src,tests} --max-warnings=0
node_modules/.bin/vitest run services/payments-and-finance --maxWorkers=1
node_modules/.bin/tsx tests/postgres/run.ts payments-and-finance
```

The PostgreSQL suite uses private Unix sockets and a restricted login. It replaces pools and factories, checks replay and expired authority, races competing captures and settlement workers, checks SQL and encrypted record counts, rejects cross-scope reuse and tests interruption before commit. It does not establish database failover, backup recovery or production throughput. Whole-scope hydration and serialisation need load testing. Independent review, live provider credentials and routing, signed callback transport, worker scheduling, notification delivery, physical device checks and RMZ approval remain open.
