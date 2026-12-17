# Installed campus readers

This headless boundary covers QR and NFC observation for PRD 05 and 10, W-13 and W-14. The installed reader returns an opaque input for `validateCampusPass`. The existing shared mutation and server decide validity. A successful read cannot grant admission, record a crossing, confirm a visitor arrival or notify a host.

| Factory | Installed app binding | Verified duty |
| --- | --- | --- |
| `createSecurityReader(binding)` | Supply `scanPass(readerId, signal)` to SecurityDevice | Guard at the assigned reader |
| `createReceptionReader(binding)` | Supply `scanVisitor(signal)` to DeskReader alongside the separate parcel proof adapter | Reception at the assigned reader |

Create one binding per installed source. Use the verified installation's tenant, campus, reader ID and QR or NFC capability. The caller must supply the current shift signal. Return the verified authority, that exact signal and the earliest effective duty expiry from `currentDuty()`. Return null when locked. Never capture a permanent operator identity in the binding.

The native integration has three responsibilities.

1. Request permission only for an explicit scanning action on a reader app. Expose a stable availability signal during each uninterrupted grant. Return null or a denied state when unavailable. Abort the old signal immediately on disconnect, permission loss or backgrounding.
2. Start a fresh, one-shot capture for each call. Stop capture and remove listeners on its abort signal. Drop buffered frames across attempts and shifts. Return the original observation time and local freshness deadline as Unix milliseconds, and only the strict [validation input](../contracts/access-and-safety/index.ts). Repeated callbacks for one scan must carry the same independent opaque scan ID. Keep native media and decoding inside the adapter. Never log or persist a presentation.
3. Supply an explicit finite capture timeout in milliseconds. Abort the outgoing generation on lock or reassignment and call `stop()` from device cleanup. Await any required native teardown in that cleanup before permitting a replacement operator.

The adapter rejects concurrent reads, expired or repeated frames, malformed input, mismatched readers and changes of generation, grant, scope or permission. Errors are generic. An instance keeps only opaque successful scan IDs and their deadlines for duplicate detection, pruning expired IDs on later reads. The app must still check its generation after awaiting the result and submit through the active shift.

## Verification and installation status

Run from the workspace root.

```sh
node_modules/.bin/tsc -p packages/mobile-scanner-nfc-wallet --noEmit
node_modules/.bin/eslint packages/mobile-scanner-nfc-wallet/{src,tests} --max-warnings=0
node_modules/.bin/vitest run packages/mobile-scanner-nfc-wallet --maxWorkers=1
```

Tests use injected fake readers. This package contains no installed camera, NFC or Wallet SDK, native permissions, provider credentials, provisioning or supplier calls. Wallet presentation and issuance belong to separate display and provider integrations. Display apps need no camera permission. Acceptance of Wallet presentations still requires compatible installed equipment, server validation and physical iOS and Android evidence. The app composition, real permission and teardown behaviour, sustained scanning, revocation and cross-device handover remain to be verified on installed builds.
