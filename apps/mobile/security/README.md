# Security tablet · A02

The installed app starts locked. Only an active **guard** assignment can open the post. The public screen keeps emergency guidance available during sign-in, cleanup and network loss. No sample shifts, credentials or fallback API are bundled.

## Bind a tablet

Mount `SecurityProvider` from [Equipment.tsx](src/Equipment.tsx) above Expo Router. Supply a stable `security` shift adapter, a per-login `createClient` and the [equipment adapter](src/device.tsx). The route layout directly binds the shared shift controller and the query provider checks the exact current generation, scope, duty and signal. The installed adapter must authenticate with Identity, bind notifications, provide encrypted storage, handle idle/background, assignment changes and reconnect, suppress previews and finish local and remote cleanup. Keep transport credentials in the adapter.

- Provision verified post assignments per shift. For a gate, bind the resource to the installed reader ID. For a response team or patrol, bind the assigned team, current round ID and eligible handover targets. Reassignment requires a fresh shift. Omit controls outside the granted permissions.
- Bind a verified control-room contact available while locked. Keep the independent staffed procedure when contact, connectivity or evidence is unavailable.
- The scanner supplies one fresh observation for the bound reader. Only the trusted reader can confirm physical crossing. The checkpoint adapter supplies opaque proof for the selected round and stop. Neither accepts typed credentials.
- Register `validateCampusPass`, `acceptIncident`, `recordIncidentResponse`, `checkInVisitor` and `admitPreapprovedVehicle` as sensitive commands and `recordPatrolCheckpoint` as routine, using full permission names. Use the correct grant for each receipt. After lost acknowledgements the shared journal rechecks eligibility, then reads the original operation status. Only a settled receipt or an audited transfer to a staffed case clears a reference. Do not replay proofs.

## Scope and evidence

- W-14 · PRD-05, 10, 11, 30. Show daily counts and exceptions, validate the campus pass, resolve matched cab or courier approval and submit checkpoint proof. The pilot sends verified visitors to reception. The isolated browser exercise also tests direct entry at a designated gate. The desk and gate require the same S05 arrival receipt, and the gate additionally needs the visitor’s stored `FIRST_SCAN` policy and assigned reader.
- W-15 · PRD-30. Accept an SOS, revalidate the incident before showing a location, record arrival, escalate, offer transfer or close with an outcome. The current guard stays responsible until the receiver accepts. The server owns dispatch and escalation. The tablet polls eligible calls, shows active campus alerts and never sends broadcasts.
- W-16 supervisor reporting belongs to A07. The tablet supplies the versioned actions for that history. It cannot access supervisor reports.

Run focused TypeScript, ESLint and Jest Expo checks from the workspace root.

```sh
node_modules/.bin/tsc -p apps/mobile/security --noEmit
node_modules/.bin/eslint apps/mobile/security/{app,src,tests} --max-warnings=0
node_modules/.bin/jest --config jest.config.cjs --runInBand apps/mobile/security
```

Tests use synthetic shifts and an in-process SDK transport. Production Identity, scanners, physical passage, push, incident dispatch, approved patrol evidence and control-room contacts need installed adapters and field verification. The separate parcel and lost-property scenarios are outside this W-14–16 build. See the [operational checks](../../../specs/ui/operations/SESSION.md) for remaining iOS and Android tablet, accessibility, handover and performance evidence.
