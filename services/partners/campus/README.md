# Campus provider simulations

PRD integrations 2, 3, 9 and 10. Run `node --test services/partners/campus/campus.test.mjs` from the repository root on Node 24. The fixture in that file shows all four interfaces. These in-memory simulations need no network or credentials. They make no physical access decisions, issue no Wallet credentials and move no money.

```js
import { createCampusSimulator } from './services/partners/campus/index.mjs';

const simulator = createCampusSimulator({ campuses: [{
  campusId: 'north',
  slots: [{ chargerId: 'c1', slotId: 'morning', amountPaise: 15000, available: true }],
}] });
const { ev } = simulator.scope({ campusId: 'north', tenantId: 'alpha' });
ev.reserve({ slotId: 'morning', reservationId: 'r1' });
const pending = ev.bill('r1');
```

Bind the campus, tenant and map audience from trusted server context. The simulator assumes the caller has already authenticated the actor and checked their permissions. Feed it synthetic, normalized events only. All state resets on restart.

| Interface | Local behavior | Partner and site checks still required |
| --- | --- | --- |
| `access` · PRD 5 | `issue`, `status` and `revoke` track employee, visitor, cab and delivery passes. `syncEntry` records observations. `entries` sorts by pass sequence and flags observations received after revocation. | Confirm pass lifecycle, event delivery, replay and revocation guarantees. Validate rotating QR, NFC and both Wallet formats on installed gate and turnstile readers. |
| `parking` · PRD 6–8 | `sync` updates a `session` and occupancy. `bays` lists the tenant's fixed vehicle assignments and flexible inventory. Self parking accepts FASTag, plate and campus pass observations. Valet requires a return request and simulated PIN verification. Exit or return creates one bill. | Confirm operator events, identifier mapping, bay quotas, valet handover rules, fees and host or visitor payment policy. Verify on installed systems. |
| `ev` · PRD 9 | `availability`, `reserve` and `reservation` use operator-sized, non-overlapping fixture slots. One slot ID is unique across a campus. Competing tenants see the slot become unavailable without seeing the booking. | Confirm supported sites, fresh availability, atomic holds, expiry, cancellation, metering, tariffs, failed payment recovery and operator reconciliation. |
| `maps` · PRD 19 | `destinations` and `route` filter places by campus, tenant and visitor policy. Directed links yield a path with the fewest edges. Hidden or unreachable endpoints return `null`. | Select a provider and obtain approved floor plans, access restrictions and accessible routes. Walk and verify each site. No positioning or emergency guidance is simulated. |

Each access or parking event carries `campusId`, `tenantId`, `eventId` and a positive `sequence`. Exact repeats have no effect. Reusing an ID with different data raises a conflict. Parking sequences start at one per session. Redeliver gaps after the missing events arrive.

For parking and EV, pass the nonzero `bill(id)` to the local Razorpay test adapter's `createOrder`, then call `bindOrder(id, order.razorpayOrderId)`. Supply a verified `getPayment` snapshot to `reconcile`. A matched, unrefunded capture is required for paid status. Refunds, conflicting captures and amount discrepancies require review. Use only synthetic payment transport locally. Real delivery requires authenticated adapters, durable transactions, provider-specific recovery and authorized test environments.
