# Operational mobile checks

Run the [locked launches](#unprovisioned-launches) and the
[named pilot shifts](#provisioned-headrun-pilot) separately. They use the same
app IDs but require different development bundles. Select one file at a time.

## Run on the matching hardware

Use a dedicated RMZ test device outside an active shift. Keep the operator journal
and credentials intact. Do not clear app storage. Verify the installed app ID
against both platform fields in the corresponding `apps/mobile/<app>/app.json`.
Connect the development client to its reviewed test bundle first so a normal
relaunch returns to the app. A launcher, setup prompt from the OS, missing build,
crash, loading timeout or skipped assertion leaves the result unverified.

Run the matching command from the repository root with a single test target
connected. [Maestro supports physical Android devices and iOS Simulator](https://github.com/mobile-dev-inc/Maestro).
Use a simulator for development feedback only. Keep physical iOS verification
open until a trusted runner can supply the required evidence. A manual device
walkthrough cannot satisfy the Maestro gate.

## Unprovisioned launches

Use signed custom development builds with `EXPO_PUBLIC_RMZ_PILOT` unset and no
device adapter. Each flow requires the setup explanation, checks for the absence
of sign-in and protected work, then stops and relaunches the app to check the lock
again. These assertions cover setup denial only. They cannot prove that Identity
rejected a duty.

| App and hardware | Installed app ID | Command |
|---|---|---|
| A02 Security tablet | `dev.rmzcampus.security` | `maestro test tests/mobile/operations/security.yaml` |
| A03 Parking & Valet tablet | `dev.rmzcampus.parkingvalet` | `maestro test tests/mobile/operations/parking-valet.yaml` |
| A04 Delivery Runner phone | `dev.rmzcampus.deliveryrunner` | `maestro test tests/mobile/operations/delivery-runner.yaml` |
| A05 Facilities tablet | `dev.rmzcampus.facilities` | `maestro test tests/mobile/operations/facilities.yaml` |
| A06 Front Office tablet | `dev.rmzcampus.frontoffice` | `maestro test tests/mobile/operations/front-office.yaml` |

## Provisioned Headrun pilot

Use fresh custom development builds with SecureStore and SQLite, a development
bundle compiled with `EXPO_PUBLIC_RMZ_PILOT=1` and no other provider above the
router. The [native transport](../../../tools/headrun/native/transport.ts) targets
`https://rmz.headrun.ai`. These tests can change pilot records. Run only in an
authorised, isolated test window with synthetic accounts, a private test-code
inbox and simulated operations. Keep real providers and recipients disabled.
If the host, mail route or fixture isolation is unverified, leave the test
blocked. Never point a device at live duties or use the evaluator login.

Each pilot launch [denies runtime permissions](https://docs.maestro.dev/reference/commands-available/launchapp)
on the dedicated test device. The native pilot has no scanner or camera capture
adapter. An unavailable reader here cannot prove handling of a live reader’s
permission denial.

In [Admin’s duty roster](../../../docs/HEADRUN_PILOT.md#independent-accounts-and-the-evaluation-workspace),
assign each role below to a distinct approved synthetic employee in tenant
`headrun`, campus `headrun-pilot`. Use the primary [duty slots](../../../tools/headrun/staff/contracts.ts)
with overlapping active windows, including the technician during A06. Start
signed out, with no unresolved work. Use the standard software keyboard. For
the repair checks use a portrait tablet with the single-column job view.

At each **Sign in privately** step, the tester has two minutes to enter the
assigned test email on the device, tap **Send sign-in code**, enter the fresh
code and tap **Verify and sign in**. Keep the app in the foreground. Maestro
checks the locked workspace, starts the duty and verifies the role or resource.
It ends each shift and requires a fresh, empty sign-in form both before and after
restart. A03 and A06 then require the second operator’s own sign-in on that device.
Keep emails, codes, screenshots, raw logs and identifiers out of shared artifacts.

| Journey and command | Required synthetic state and expected outcome |
|---|---|
| A02 · W-14, W-15 · `maestro test tests/mobile/operations/pilot/security.yaml` | Guard at `gate-a` with a fresh two-stop round and no active incident. Verify the test SOS warning and unavailable reader. Record simulated `north-a` once and leave `lobby-a` outstanding. |
| A03 · W-18, W-17 · `maestro test tests/mobile/operations/pilot/parking-valet.yaml` | Parking attendant then valet at `parking-a`. Start with empty reservation, retrieval and drop-off queues. Check EV availability, switch staff and cancel a valet plate reading without taking custody. |
| A04 · W-19 · `maestro test tests/mobile/operations/pilot/delivery-runner.yaml` | Runner at `outlet-a`. In Customer, fund one simulated Courtyard Café order for Tower A · Desk A. Require exactly one ready, unclaimed delivery and no other runner activity. Claim it, check the previously hidden desk, then release it before pickup. |
| A06 · W-13, W-12 · `maestro test tests/mobile/operations/pilot/front-office.yaml` | Reception at `desk-a` then lobby manager at `tower-a`. In Customer, create one open repair at Meeting room A, titled `Pilot lamp check` with details `Inspect sample lamp` and no photo. Keep it first in the tower queue. Check disabled scanning, leave a parcel form unsaved and verify the lobby has no reception work. Assign the repair at Normal priority. |
| A05 · W-20 · `maestro test tests/mobile/operations/pilot/facilities.yaml` | Run after A06 or prepare the same assigned repair separately. The `tower-a` technician must see that job first. Save `Lamp inspected`, attach the sample proof and verify closure stays disabled without a resolution. The job remains in progress. |

Use fresh fixtures for the next run. If interrupted, check the original
operation and its authoritative record before continuing. Preserve pending
references and never replay a write on a timeout. A passed pilot flow shows
the observed UI transition. Verify stored outcomes, attribution, revocation,
device cleanup and isolation independently.

## Additional checks on an authorised, signed test build

A trusted device runner must provision the approved test identity and equipment
bindings out of band. Never embed accounts, PINs, pass payloads or bypasses in a
flow. Use synthetic work records. Keep real payment, alert and notification
destinations disabled. If a required binding is absent, record the missing check.

1. Attempt a revoked or expired duty and a wrong role. Confirm the app stays
   covered and no queue data, count, scanner action or previous operator detail
   appears. Repeat for a foreign tenant, campus and resource independently.
   Check the denied requests with the service team. Use an eligible duty in each
   scope as a positive control.
2. Verify the [assigned journeys](../../../specs/ui/operations/README.md) and
   [handover cases](../../../specs/ui/operations/SESSION.md) below. Exercise camera
   denial where applicable, large type, screen readers, keyboard and focus return,
   reduced effects, feedback, portrait and landscape. Compare transitions with
   the authoritative records for that tenant, campus, resource and operator.
3. Disconnect before submission reaches the writer and again after commit before
   reply. Lock, rotate staff, restart, reconnect, and verify no stale UI, callbacks,
   history or push previews. Require a fresh assigned operator, lookup by opaque
   reference and one confirmed effect or an explicit staffed exception. Preserve
   physical custody until the incoming operator explicitly accepts it.

| Test | Work to verify after provisioning |
|---|---|
| A02 · W-14, W-15 | Assigned post, pass check and denied wrong reader. Confirm an SOS drill is visible only to the assigned responder. |
| A03 · W-17, W-18 | Separate lane and valet duties. Reject an invalid return PIN, preserve custody and reconcile the fee once. |
| A04 · W-19 | Protect the desk destination until claim, confirm pickup and recover a lost delivery reply without a second delivery. |
| A05 · W-20 | Reassign a repair during proof upload. Deny the old worker's close action and check one confirmed closure. |
| A06 · W-12, W-13 | Separate reception from lobby work, race reception checks for one arrival notification and verify parcel custody transfer. |

Follow [physical test evidence](../../../docs/CI.md#physical-test-evidence) for the
reviewed fingerprint, build, model, binary and report hashes and independent review.
Collect the required development and release results separately, including both
refresh rates on matching release binaries. Keep signed evidence outside this
checkout. No test here generates an approval record. Expo Go, simulator and Jest
results cannot certify a device or a live integration.
