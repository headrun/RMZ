# Shift session, recovery and device acceptance

Applies to A02–A06, including the Runner phone. [ADR-010](../../../docs/adr/ADR-010.md) and [the handover rules](../../../docs/MASTER_PLAN.md#74-shift-handover) govern all tasks. The [journey table](README.md) and device checks specify expected outcomes. No device result is claimed here.

## One root boundary

Each default Expo Router root layout directly imports the named `useShiftSession` from `@rmz/mobile-auth-session` and unconditionally binds `const session = useShiftSession()` before any return. Only `session.phase === 'active'` can mount the protected stack and its session-local QueryClient, keyed by `session.generation`. Other phases render a public, accessible screen with no protected children, routes, previous identity or counts. Guard links, hardware back, navigation restoration, app switcher snapshots, accessibility focus and user actions at this boundary.

Mount `ShiftSessionProvider` with a stable `ShiftAdapter` **above** the layout at native composition. Inject `createExpoShiftStorage()` and the installed app's scoped identity, lifecycle, notification, navigation, device and reconciliation adapters. Missing configuration leaves access locked. In tests inject a synthetic adapter in a wrapper or exercise `createShiftController(adapter)` with fake clocks, deferred operations, durable test storage and a fresh controller on restart. No shared operator singleton or implicit fixture in installed builds.

| Phase | Behaviour to verify |
|---|---|
| locked | Start covered, also after restart. Finish any interrupted cleanup. Offer fresh sign-in only when safe. `resume()` cannot bypass pending cleanup. |
| checking | Check the current assignment against Identity. Verify app, principal, grant/version, time, shift, role, tenant, campus, resource and permissions. An absent or expired duty, review result or timeout leaves no access. Initialise fresh stores before enabling any work. |
| active | Only this phase exposes `scope`, `shiftId`, the cancellation `signal` and protected actions. Capture the generation and check `isCurrent()` before dispatch and after every await, including scans, uploads, retries and callbacks. The service rechecks authority at execution. |
| cleaning | `lock(reason)` immediately covers the view, blocks actions, invalidates the generation and suppresses previews before awaiting cleanup. Trigger on idle, expiry, sign-out, handover or reassignment. Protect the screen on backgrounding and check duty on resume. |
| cleanupFailed | Keep locked if any local step fails. Announce a safe error with support and `retryCleanup()`. No old state may reappear while retrying. |
| revocationPending | Show remote cleanup pending. Retry on reconnect using a non-secret revocation reference and authorised cleanup path. Confirm session and binding invalidation, then require fresh sign-in. |

`lock`, `retryCleanup` and `resume` return promises. Coalesce concurrent cleanup and reject an old resume finishing after lock. Stop polling, subscriptions, scanner and uploads. Cancel queries and mutations, discard late replies, clear query/mutation caches, Zustand, forms, navigation and temporary media. Await erasure of the expiring operator SQLite cache, SecureStore secrets and delivered notifications where supported. Revoke the server session and its push binding even after device erasure. Never retain operator credentials for this retry. A pending binding result requires follow-up. An unavailable cleanup path keeps the public support screen in place.

## Shared client operations

Use generated clients and the single hook for each action in `packages/query-hooks`, including `useCheckInVisitor` on both desk clients. These are joint test dependencies. They confer no permissions. Only the reader adapter calls `confirmCampusPassage`. Only an authorised site admin in A07 sends `createEmergencyBroadcast`. For W-16 compare `getSecurityOverview` with the daily `getScopedReport` as a supervisor in A07.

| Domain | Reads | Commands | Reconciliation read |
|---|---|---|---|
| identity-and-tenancy | getIdentitySession | requestOtp verifySignIn revokeIdentitySession | getIdentityOperation |
| notifications | resolveNotificationHint | bindNotificationDevice revokeNotificationDevice | getNotificationBinding |
| access-and-safety | listGateExceptions getPatrolRound listIncidentAlerts getIncident getSecurityOverview listCampusAlerts getEmergencyBroadcast | validateCampusPass confirmCampusPassage recordPatrolCheckpoint acceptIncident recordIncidentResponse createEmergencyBroadcast | getAccessOperationStatus |
| visitors-and-parcels | listExpectedVisitors resolveVisitorScan listVehiclePreapprovals listParcels | checkInVisitor checkOutVisitor admitPreapprovedVehicle logParcel receiveParcelDraft offerParcelHandover acceptParcelHandover collectParcel | getVisitorOperationStatus |
| mobility | getParkingAvailability listParkingBays getParkingSession listValetRequests listEvSlots getEvReservation | identifyParkingVehicle openParkingSession requestParkingExit releaseParking offerValetCustody acceptValetCustody returnValetVehicle reconcileEvSession | getMobilityOperation |
| runner-delivery | listDeliveryJobs getDeliveryDestination | claimDelivery releaseDelivery pickUpDelivery reportDeliveryFailure offerDeliveryTransfer acceptDeliveryTransfer completeDelivery | getDeliveryOperation |
| workplace-services | listServiceRequests getServiceRequest listWorkplaceItems listItemClaims getItemClaim listHelpCases getHelpHistory | assignServiceRequest updateRepairProgress closeRepair acceptItemCustody offerItemCustody reviewItemClaim recordItemReturn replyToHelpCase resolveHelpCase | getWorkplaceOperation |
| bookings | listTowerBookings | — | — |
| events | listCampusEvents | validateEventTicket | getEventOperation |
| content-and-community | getRatingSummary | — | — |
| reporting | getScopedReport | recordClientInteraction | getClientInteraction |

Use `scopedKey(scope, operation, ...args)` for reads, mutations, cache access and invalidation. Its prefix is principal, tenant, campus, role, resource and operation. Never put codes, credentials or personal input in keys. A positive cache hit, a push or a 304 cannot authorise an action. Verify effective grants against the active writer. Use the current version for changes, check for conflicting edits and reload before a new decision.

Foreground only, use conditional reads with ETag and cursor. Start tests at two seconds for active SOS and handover and five seconds for arrivals and runner progress. Back off with jitter, respect rate limits and stop at terminal state, scope loss, sign-out or background. Recheck authority on resume or reconnect, then catch up by cursor or reload a snapshot on gaps. Push carries an opaque hint ID only. Resolve under the current binding, call `acceptsHint(hint, lastVersion)` on verified context and reauthorise the domain target before opening a permitted route. Reject delayed links and duplicate or older versions. Dispatch emergencies independently of polling.

## Recover a submission

Use active `submit({ operation, businessRef }, send)` for journalled commands. Pass the fully qualified permission and an opaque business reference. The adapter's command allowlist determines custody class. The callback forwards the supplied operation ID and cancellation signal through the shared mutation and resolves only on a definitive response. Call `recover()` after fresh authorisation. For an offered transfer require acceptance before proceeding. Use `acknowledge()` on a settled receipt or `transferToCase()` on unresolved work, checking success in the current generation.

1. Before sending an eligible command, durably encrypt an opaque operation ID (the idempotency key), resource and original actor references, scope including operation, creation time, expiry and status. Use a separate device key accessible only to reconciliation. Exclude requests, credentials, pass data, codes, contact details, photos, addresses and drafts. Failed storage means stop before dispatch, show “Cannot confirm submission” and open staffed review.
2. On timeout or unknown outcome, retain the reference. After restart or handover, authenticate an eligible operator and verify current authority on the specific resource before lookup. Ineligible staff see no previous information, including pending counts. A reference alone grants no access. Look up the original operation ID with the domain read above. Delivery also needs the job ID and Events the operation name. Notification binding recovery uses the original binding ID. Analytics reconciliation uses the approved interaction's stable event ID. Never recover sign-in proofs from the journal.
3. For a committed result, fetch the current permitted record and display the outcome with original attribution. For event scans respect the returned decision, including denial or duplicate. A definitive rejection is a failed result. Only explicit absence allows fresh validation or rescan against the original business key. A 404, timeout or forbidden lookup cannot prove absence. Replay only a safe server-held command under fresh authority. Never resubmit the outgoing operator's input.
4. Keep pending results visible to eligible staff. Route ambiguous, conflicting or expired items to assigned review. Remove the reference only on acknowledgement or documented transfer to a durable case. Confirmed work and explicitly saved drafts move by server reference and version. Pending saves follow the same lookup procedure. Unsaved input disappears. Eligible staff claim routine work. Physical custody and sensitive work require an audited offer and explicit acceptance.

## Device scenarios

Use the [reviewed pins](../../../tools/ci/stack.json), strict TypeScript, Expo SDK 58, typed Router, Reanimated 4 and Continuous Native Generation. Each app owns its IDs, channels, permission configuration and release profiles. Rebuild after native changes. Start installed custom development builds on physical iOS and Android in M1. For each app, exercise its own interruption pair below and the shared handover suite. A camera-free app must remain usable with access denied and must request no camera permission. Never add a parcel screen to a role solely to test the common session.

| App | Interrupt before receipt and after commit before reply | Native or field check |
|---|---|---|
| security | Checkpoint and parcel receipt | Sustain repeated QR scans, deny camera, compare NFC and Wallet reader decisions at the gate. Verify staffed fallback and one passage per crossing. |
| parking-valet | Valet custody acceptance and pending-payment release | Recover a plate failure with the same pass. Withdraw camera access during a scan. Exercise the actual handheld lane and valet workflow. |
| delivery-runner | Pickup and Delivered | On a phone, deny location and follow authorised tower/floor/desk directions manually. No camera or recipient proof prompt. |
| facilities | Progress and repair closure | Interrupt the approved proof adapter during reassignment. Cancel the old upload, remove previews and offer supported proof selection or staffed assistance. |
| front-office | Reception check-in, draft save and collection | Race two tablets on a guest, parcel and event entitlement. Deny camera, then recover through an authorised reader or staffed procedure. |

| CI check | Required observation |
|---|---|
| maestro, nativeIntegrations | Run the mapped tasks on each installed build with scoped adapters. Verify profiles, distinct IDs, minimal permissions and route isolation. |
| cameraDenied, tabletRotation | Verify camera refusal on all five. Rotate each tablet during a scan, form, error and lock. Keep focus and prevent double submission. Rotation is a tablet-only evidence key. |
| handoverIsolation, sessionWipe | Hold cleanup open, fail each local step and kill the process mid-cleanup. Assert immediate visual and action lock, retry, complete erasure and fresh stores. |
| delayedPushCleanup, roleAndCacheSwitch | Deliver old hints, responses and links in foreground, background and terminated states. Change one key dimension at a time. No previous preview, route, cache or effect survives. |
| lostAckBeforeReceipt, lostAckAfterCommit | Drop the request or drop the reply after commit. Rotate staff, restart offline, reconnect and look up status. Require fresh validation or one committed effect, otherwise a visible case. Count at most one host alert. |
| restartAndReconcile, unauthorisedOperator | Try an unrelated duty before eligible B. Deny lookup and disclosure, retain pending work, then resolve under B. Repeat with unavailable storage and expired references. |
| parcelAndDraftHandover | Run shared synthetic parcel, accepted draft, lost save and unsaved form cases in every client boundary. Unrelated roles see no parcel data. Verify actual approval, custody acceptance and one code-based collection on A02/A06. |
| scroll, quickReversal, sheetSwipe | Exercise long queues, rapid back/forward and the selected panel's most demanding transition. Use the design change review for equivalent coverage when replacing an interaction. |
| haptics, reducedMotion, reducedTransparency, screenReader, textScaling | Verify intended feedback including silence, disabled controls, readable fallback, large text, focus after dismissal and absence of protected content in the accessibility tree on lock. |

Run the independent query isolation and session handover suites before app integration. Require at least 80% line coverage per component and all critical journeys passing. Measure p95 gate decisions ≤300 ms and routine reads ≤500 ms under agreed load including polling. Test 1.5× stress separately.

Follow [CI](../../../docs/CI.md#physical-test-evidence) for `pnpm check`, `pnpm ci:verify` and release-only `pnpm ci:release`. Record only applicable fingerprint checks on trusted runners. Release requires iOS Instruments and Android frame traces for the same binary per platform at 60 Hz (≤16.67 ms) and 120 Hz (≤8.33 ms). Record [evidence by variant](../../../docs/assurance/README.md#record-a-run), including device, provider, revision, failures and reviewer. Keep physical reports outside the checkout. Simulation, live integration, independent review and RMZ approval remain separate.
