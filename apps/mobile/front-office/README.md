# Front Office · A06

Shared Expo tablet for W-12 and W-13. The [operational journeys](../../../specs/ui/operations/README.md) and [shift acceptance checks](../../../specs/ui/operations/SESSION.md) define the release scenarios.

| Duty | Desk work |
| --- | --- |
| Reception | Review today’s guests by group and member, scan a reception pass, confirm a checkout, receive or save a parcel, offer and accept custody, and verify collection. |
| Lobby manager | Review tower requests and bookings independently, inspect overdue and legacy records, assign repairs, read progress, resolution and feedback, and reply to or resolve a chat or ticket. |
| Either | Review interrupted work under a freshly verified assignment, acknowledge settled results or transfer unresolved work for staffed review. End shift immediately covers the desk. |

Visitor dates and times use India Standard Time. An arrival needs a current visitor validation and a resolved member. Selecting a guest also pins the visit, member and version. The server owns host alerts. Staff cannot set employee approval, skip proof, accept on someone else's behalf or release a parcel offline. The custody offer pauses collection until the assigned incoming operator accepts. The service enforces custody and location on every change.

## Installation

The default layout stays locked until the installation supplies a stable `FrontOfficeProvider` above the router. Import the provider, `FrontOfficeDevice` type and `frontOfficeCommands` from [src/runtime.tsx](src/runtime.tsx).

- Supply a `ShiftAdapter` for `front-office` with fresh identity and duty verification, secure storage, lifecycle observers, preview suppression, navigation and device cleanup, server revocation and notification binding cleanup. Register `frontOfficeCommands` in its reconciliation adapter. Individual grants and server checks still apply. Use independent cryptographic UUIDs for operation and message references.
- Supply `createClient(authority, signal)` to bind a new scoped API client and credential transport per generation. The shared provider verifies the client against the active authority and drops the query session on cancellation.
- Supply a reader that returns only an opaque presentation reference with reader and scan IDs, and a single-use recipient proof for the selected parcel. Honour the cancellation signal. Return null on cancellation or permission denial. Without a reader the desk keeps scanning and release disabled.
- Bind durable server review and authorisation for interrupted work. A scoped status read checks the original operation ID. The app never replays a pass, code, draft or message. Committed work can be acknowledged and unresolved work can be transferred only on a confirmed case receipt.

## Verification

Run from the repository root after the frozen workspace install.

```sh
node_modules/.bin/tsc -p apps/mobile/front-office --noEmit
node_modules/.bin/eslint apps/mobile/front-office/{app,src,tests} --max-warnings=0
node_modules/.bin/jest --runInBand --runTestsByPath apps/mobile/front-office/tests/desk.spec.tsx
```

The component tests use synthetic duty and transport fixtures with the shared shift controller, API client, query hooks and controls. Jest substitutes the router outlet, native animations, icons and list measurement. No production identity, hardware reader, notification delivery or live service binding is bundled. Installed iOS and Android checks remain open for scanning, secure storage and recovery across restart, real desk handover, accessibility, keyboard and list behaviour, haptics and frame timing. Event admission and lost-item claims are separate from these two journeys.
