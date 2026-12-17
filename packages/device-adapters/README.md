# Device push adapter

PRD-37 and PRD-42 cover notification delivery and access. W-03 and W-13 cover an Employee
host alert after Reception confirms arrival. [Notifications](../contracts/notifications/index.ts)
owns binding and hint resolution. [The shift controller](../mobile-auth-session/src/controller.ts)
owns duty, lock, revocation and handover.

## Installed app integration

1. In an installed development build, supply a trusted `InstalledPushSource` for exactly one app
   and platform. Disable OS previews and automatic routing. Pass only the message's data object
   to the listener. The sole field is an opaque `hintId`. Never forward native notification
   objects, contact details, tokens or links.
2. Exchange the attested registration reference with `useBindNotificationDevice` and check
   `useGetNotificationBinding` after uncertain outcomes. Connect once per active foreground
   generation. Return null from `current()` until the owner, authority and binding are verified.
   For operations, supply the active `useShiftSession()` generation, signal, `isCurrent` and
   `acceptsHint` alongside `useOperationalAuthority()`. Employee supplies its authenticated
   session lifetime. Abort immediately on sign-out, reassignment, background or lock.
3. Inject `useQuerySession().read` as `read`. The existing query owner handles transport cancellation
   when retired. The adapter also aborts its own waits and passes the signal to both callbacks.
   In `authorizeTarget`, use that same generation's scoped actions to retrieve fresh domain state.
   Return true only for a currently permitted target. This callback must have no presentation effects.
   Use `onTarget` for a synchronous permitted refresh. No client-side arrival, acknowledgement,
   route or access decision follows from a push alone.
4. Call `stop()` during cleanup. A false result means native removal failed and the shift owner
   must keep the device locked. Remove delivered notifications and revoke the server binding using
   the session cleanup process. Reconnect only with a newly verified owner and binding.

Each connection retains at most 1,024 distinct hint IDs in memory, including denied hints.
Duplicates and old message versions are suppressed. On missing push, errors or reaching this
limit, use the existing authenticated polling and cursor recovery. The service remains responsible
for one recorded arrival alert across devices and restarts.

## Evidence

The synthetic [Vitest cases](tests/push.spec.ts) exercise callback ordering, denied and malformed
data, stale scope, cancellation, lock and handover. Connect the native FCM/APNs source and perform
foreground, background, terminated, denied permission and delayed delivery tests on physical iOS
and Android builds of all six apps. Verify no prior user's previews or navigation after handover.
This package contains no installed native provider, transport or credentials.
