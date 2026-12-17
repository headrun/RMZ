# Delivery Runner · A04

PRD-14 and W-19 cover one assigned desk delivery at a time on an ACT-10 runner phone. PRD-01, PRD-37 and PRD-42 govern verified sign-in, notification binding and duty changes.

## Installed setup

Mount `RunnerProvider` from `src/binding.tsx` above the Expo Router root at native composition. Supply a stable `ShiftAdapter` for `delivery-runner`, its `reconciliation.commands` set to `runnerCommands`, and a per-duty `createClient(authority, signal)` that returns the shared SDK bound to that exact grant. The device adapter owns verified authentication, expiry and background events, preview protection, device-only encrypted storage, cleanup, revocation, authorised case transfer and status eligibility. The installed entry stays covered without this configuration. It contains no sample login or service fallback.

Only an active runner sees the tenant, campus, shift and assigned outlet. The app presents one job at a time, prioritising current custody and incoming offers. Only a matching active assignment can load tower, floor and desk. Before pickup the runner may release the job. After pickup the runner can report a bounded reason, offer a handover or tap **Delivered** once. The incoming runner must accept physical custody. Completion shows the server receipt and requires no recipient proof.

The shared shift journal persists an opaque reference before dispatch. `RunnerProvider` resolves pending operations through the scoped `getDeliveryOperation` read with both identifiers. Reconcile a missing, expired or ambiguous result with dispatch before a new action. Changing duty never transfers custody or replays a command.

## Local verification

Run at repository root with the installed workspace dependencies.

```sh
node_modules/.bin/tsc -p apps/mobile/delivery-runner --noEmit
node_modules/.bin/eslint apps/mobile/delivery-runner/{app,src,tests} --max-warnings=0
node_modules/.bin/jest --config jest.config.cjs --runInBand apps/mobile/delivery-runner/tests
node --import tsx --test packages/query-hooks/tests/isolation.test.ts packages/mobile-auth-session/tests/handover.test.ts
```

Component checks use the real session controller, journal, query hooks and SDK with a synthetic phone and transport. Verify the installed identity and notification adapters, live outlet and desk provider, actual custody, loss of connectivity on both sides of commit, location denial, app-switcher privacy, accessibility, haptics and frame timing on physical iOS and Android phones before release. See [operational device checks](../../../specs/ui/operations/SESSION.md). Live acceptance, independent review and RMZ approval remain open.
