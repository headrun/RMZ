# Outlet POS integration

PRD 13 and 15 cover prepaid app and visitor orders at the outlet’s existing POS. PRD 32 and 36 cover payment, refund and reconciliation. This local adapter consumes trusted, normalized evidence and returns commands. It makes no network calls, charges, transfers, refunds or notifications.

Run `node --test services/partners/pos/*.test.mjs` from the repository root with Node 24.

## Example

Use a separate instance per authorized campus, tenant and outlet. The dates, capabilities and policy in this example are synthetic test settings.

```js
import { createPosAdapter } from './services/partners/pos/index.mjs';

const scope = { campusId: 'north', tenantId: 'tenant-a', outletId: 'cafe' };
const pos = createPosAdapter({
  scope,
  policy: {
    reviewAfterMs: 60_000, refundReviewAfterMs: 120_000,
    supportsLookup: true, preventsDuplicates: true, retryLimit: 1, refundOnRejection: true,
  },
});
pos.syncMenu({ ...scope, revision: 1, items: [{ sku: 'tea', name: 'Tea', pricePaise: 1250, stock: 3 }] });
const cart = { ...scope, revision: 1, channel: 'visitor_web', lines: [{ sku: 'tea', quantity: 2 }] };
const { amountPaise, currency } = pos.quote(cart);
const ref = { ...scope, orderId: 'lunch' };
const razorpayOrderId = 'order_demo';
pos.startOrder({ ...cart, ...ref, razorpayOrderId });

// Stand-in for the verified result of getPayment or verifyCheckout from ../razorpay.
const { commands } = pos.payment({
  ...ref, razorpayOrderId, amountPaise, currency, paymentId: 'pay_demo',
  eventId: 'captured1', status: 'captured', captured: true, amountRefundedPaise: 0,
});
console.log(commands[0].type); // dispatch_order
pos.orderStatus({ ...ref, eventId: 'pos1', status: 'accepted', posOrderId: 'ticket1' });
console.log(pos.getOrder(ref).status); // accepted
```

## Contract

- `syncMenu` replaces one full snapshot at an increasing revision. `menu(scope)` supplies both channels. `quote` and `startOrder` check stock and derive totals from POS prices in INR paise. The quoted lines are fixed at registration. Stock remains under outlet control. This example assumes a full-price prepaid order without separate taxes, discounts or service fees.
- `payment`, `orderStatus`, `refundStatus`, `recover` and `recordDecision` take the scope, order ID and a stable event ID unique to that source. They return `{order, commands}`. Replays produce no new commands. Use authenticated server evidence only. Never pass client payment claims or a raw webhook to these methods.
- A full capture emits `dispatch_order`. Map the scoped order ID to a stable outlet reference. Supply a matching POS ticket ID with `accepted`, `preparing`, `ready` or `picked_up`. Only `ready` signals pickup-code issuance or, for an app order with `fulfilment: 'desk'`, runner assignment. Check `pickupEligible` at redemption. `payoutEligible` is a preliminary check after pickup. Finance still owns settlement and the runner confirms desk delivery separately.
- Schedule `recover` with a new event ID per check. It asks for a payment, order or refund lookup. An inconclusive order lookup returns `status: 'unknown'` and the command’s `lookupAttempt`. A retry needs that lookup, duplicate protection and an unused retry before the deadline. Timeouts alone never trigger a refund.
- Use `rejected` only for a definitive refusal to fulfil. With explicit policy approval, pass the single `request_refund` command to the payment adapter’s `refund`, then feed verified `refund` or `getRefund` results to `refundStatus`. Recheck the original transaction even if a refund ID has yet to arrive. Conflicts and overdue confirmations produce `manual_review` with history. After verified resolution, `recordDecision` accepts `reviewerId`, `evidenceId` and `decision` of `order_confirmed` or `refund_confirmed`.
- Both deadlines are required. The payment timer starts at first recovery, the order timer at dispatch, and the refund timer at request. Lookup, duplicate protection and automatic refunds default off. Retries default to zero.

## Before live use

Confirm each outlet’s POS product, version, outlet and tenant mapping, authentication, menu and stock semantics, price components, status mapping, callback verification, lookup and idempotency guarantees, cancellation rules, deadlines, refund policy and reviewers. Test each mapping against its partner sandbox, including duplicate prevention and settlement. The in-memory maps and command arrays only support a single offline process. A live service needs authenticated scope resolution, durable atomic storage of orders, event IDs and outgoing commands, scheduled recovery and actual partner transports.
