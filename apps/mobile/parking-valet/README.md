# A03 · Parking and valet

This Expo Router tablet client opens locked. The installed build must supply verified duty, a scoped API client and lane equipment. The app contains no sample unlock, staff directory or live partner credentials.

## Work by duty

| Duty | Actions |
| --- | --- |
| Valet · W-17 | Match the masked plate and campus identity. Confirm the bay and owner PIN issuance. View assigned retrievals and incoming offers. Offer custody to a verified replacement or explicitly accept a named offer. Return against a fresh PIN and show one server confirmation. |
| Parking · W-18 | Check level capacity and tenant usage. Use a FASTag or plate observation, or the same campus pass after an unreadable plate. Confirm entry or request exit using a fresh reading. Inspect the payer, obligation, benefits and receipt. Record an exception only for a pending payment with the separate release permission. |
| Equipped parking duty · PRD-09 | Inspect available charging slots, read the assigned reservation and reconcile operator evidence with an explicit grant. Meter readings and settlement come from Mobility. |

[Mobility](../../../specs/services/mobility/README.md) owns bay entitlement, version checks, vehicle custody, PIN delivery and verification, automatic funding, recorded exceptions and verified departure. A fixed bay can be visible without a disclosed assignment. The writer verifies eligibility on submit. A release leaves a pending payment outstanding and the bay occupied until departure. Payments and Finance handle retries, recovery and escalation. The app has no manual payment or barrier override.

## Installed device binding

Mount [ParkingInstallation](src/device.tsx) once above the router in the approved native composition. Supply stable dependencies for the lifetime of the installation.

- Supply a parking-valet ShiftAdapter implementing the [shared session requirements](../../../specs/ui/operations/SESSION.md). Include secure storage, lifecycle and idle lock, fresh Identity duty checks, notification binding and revocation, cleanup and an independently authorised review path. Use the exact assigned tenant, campus, role, facility and shift.
- Supply a fresh, authenticated ApiClient factory bound to the verified authority and cancellation signal. The shared OperationalProvider discards a mismatched client and retires the previous query session on lock.
- Supply LaneEquipment backed by approved readers. Return a fresh scoped observation or Access validation reference. Camera refusal or a failed read must yield no evidence. Resolve incoming valet assignments and charger references through trusted equipment. A public emergency contact may be displayed while locked.
- Configure the journal with the granted mobility permissions. Treat vehicle identification as sensitive and session opening, exit, release, offer, acceptance and return as physical custody actions. Treat charging reconciliation as sensitive. Use independent eligibility checks for recovery, a fresh operation ID per action and a durable staffed case receipt. Only opaque references survive. Never save a PIN, proof, form or request body.

On a lost acknowledgement the app checks the original operation and the currently permitted record. A confirmed valet return ends that valet's access to the parking session. The parking attendant checks the fee independently at exit. The displayed request-to-return duration uses the device response time and is indicative. Audit timing belongs to the server.

## Local verification

Run from the repository root with workspace dependencies installed.

```sh
node_modules/.bin/tsc -p apps/mobile/parking-valet --noEmit
node_modules/.bin/eslint apps/mobile/parking-valet --max-warnings=0
node_modules/.bin/jest --config jest.config.cjs --runInBand apps/mobile/parking-valet/tests
```

[Component tests](tests/desk.spec.tsx) use synthetic equipment, transport and duty storage with the shared controller, client, query hooks and buttons. They substitute native motion, gesture hosting and router slot composition, and use FlatList for the FlashList host. Production device composition, provider and lane hardware, physical iOS and Android handover, row recycling, accessibility, rotation and frame evidence, independent review and RMZ approval remain open. Follow the [field checks](../../../specs/ui/operations/SESSION.md#device-scenarios) before promotion.
