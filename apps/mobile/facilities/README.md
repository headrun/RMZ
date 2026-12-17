# RMZ Facilities · A05

W-20 covers assigned repair work for Facilities technicians. The [operations journey](../../../specs/ui/operations/README.md) and [handover checks](../../../specs/ui/operations/SESSION.md) cover PRD-22, 29, 37 and 42. Front Office assigns work. Reception and Security own lost-item claims under PRD-23.

## Device composition

Mount `FacilitiesProvider` from [src/device.tsx](src/device.tsx) with a stable installation-specific device above the Expo Router root. Without it, the root shows only the public locked screen. Supply a Facilities `ShiftAdapter`, an authority-bound SDK factory, and an approved proof picker/uploader. The device must observe idle, duty, connectivity and background changes, cancel uploads, revoke bindings, erase temporary media and supply secure storage. Bind credentials inside the device transport. Never return a file path, file body or signed URL as a proof reference.

The adapter registers `workplace-services.updateRepairProgress` and `workplace-services.closeRepair` for journaling and supplies current server authorization for recovery. The provider checks the authenticated client and reads `getWorkplaceOperation` under that shift. Unknown outcomes block conflicting edits. A confirmed update opens the assigned record. A `MISSING` response can mean the current duty cannot see an earlier operation. Keep it unverified until staffed review. No command body survives handover.

The queue uses server priority, due times and pagination. The shared query package rechecks active repairs every five seconds and stops on closure or loss of scope. The detail reader checks technician, tower and job identity. Record progress before closing. Proof must match the current version and job after upload. Only a server-confirmed closure is displayed as closed. A separate feedback permission controls the service rating.

## Local checks and remaining evidence

Run from the repository root.

```sh
node_modules/.bin/tsc -p apps/mobile/facilities --noEmit
node_modules/.bin/jest --config jest.config.cjs --runInBand --runTestsByPath apps/mobile/facilities/tests/repairs.spec.tsx packages/mobile-auth-session/tests/provider.spec.tsx
node --import tsx --test packages/mobile-auth-session/tests/handover.test.ts
```

Component tests exercise shared controls and generated operations against an injected synthetic device and transport. Jest substitutes list measurement and native animation. No installed adapter, live proof service, notification delivery, device traces or RMZ acceptance is established. Verify requester notification exactly once at the service and provider. Run the two-platform tablet checks for rotation, accessibility, idle lock, failed cleanup, offline restart and interrupted uploads before release.
