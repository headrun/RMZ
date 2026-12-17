# API clients and browser command recovery

Create one `createApiClient` instance for each verified authority. Close it before
changing or retiring the session. The client makes one transport attempt per
call. A lost acknowledgement requires an authorized status check under the
original operation ID. Never submit the command again to discover the outcome.

## Browser hosts

The opt-in [browser module](src/browser-journal.ts) is separate from the SDK
entry. Import it in an authenticated client-side host. Server rendering and
mobile SDK imports do not access WebCrypto or IndexedDB. Keep key objects,
session bindings and callbacks out of server component props and route data.

Provision these dependencies for each browser installation and verified scope.

- Supply a stable random UUIDv4 `installationId` and a dedicated non-exportable
  AES-GCM-256 `CryptoKey` with only encrypt and decrypt usages. Use a separately
  protected deployment key that survives operator sign-out. The journal never
  generates, persists or rotates this key. Do not silently generate replacement
  keys or installation IDs when access fails.
- Supply an explicit positive `ttlMs` from the approved retention policy. Use
  opaque identifiers in the trusted authority. One unresolved command blocks
  further reservations for that principal, tenant, campus, role, resource,
  shift, grant ID and grant version. The session ID is deliberately excluded
  from persistent scope so a new verified session on the same grant can recover.
  A different assignment needs a separately authorized staffed case workflow.
- `authorize(request, signal)` checks the current session, exact assignment,
  grant version, duty, role, operation permission and recovery eligibility
  against the active writer. A scope-only check precedes reading an unknown
  operation. Check the specific operation before revealing a stored reference.
  Apply deadlines and honor cancellation in both deployment callbacks.
- `lookup(reference, signal)` must perform an independent authorized read of
  the original operation or a documented transfer. Match the actor, service,
  scope, operation and ID. Return the original `id` and `operation` with
  `status: 'CONFIRMED'` for a verified committed command. Use `status: 'REJECTED'`
  for a persisted terminal refusal of that exact attempt. A transport error,
  failed access check or conflicting key cannot establish a refusal. Return
  `status: 'PENDING'` for missing, ambiguous, queued or unverified outcomes.
  A status endpoint may be unavailable for an operation.
  In that case retain the reference until staffed reconciliation. Never call
  the mutation from this callback. The journal never resends a request.
- Clock rollback or expiry requires `status: 'TRANSFERRED'` and an opaque
  `caseId` after the authorized service has audited the transfer. No timer
  evicts entries. A credential, contact detail, raw form, scan, pass, receipt
  body or download token must never enter a reference or case ID.

### A08 tenant portal activation

This example lives in the tenant portal's client-side session host. The host
already holds a verified MFA grant, the assigned resources and the matching SDK.
The paired adapter covers the existing reserve-only port. It consumes one
permit before dispatch and checks successful replies and definitive refusals
against their corresponding server status. It retains an
unconfirmed command across connection loss and session replacement.

```ts
import type { ApiClient } from '@rmz/api-clients';
import type { BrowserJournalOptions } from '@rmz/api-clients/src/browser-journal';
import { bindTenant } from './connected';
import type { Assignment, Grant } from './model';

type Recovery = Omit<BrowserJournalOptions, 'authority' | 'api'>;

export async function activateTenant(
  api: ApiClient, grant: Grant, assignment: Assignment, recovery: Recovery,
) {
  const { bindTenantJournal } = await import('@rmz/api-clients/src/browser-journal');
  const host = bindTenantJournal({ ...recovery, authority: grant.authority, api });
  try {
    const prior = await host.journal.pending();
    if (prior && await host.journal.review() !== 'RESOLVED') {
      host.api.close();
      return { state: 'STAFFED_REVIEW' } as const;
    }
    const binding = bindTenant(host.api, grant, assignment, host.reserve);
    if (!binding) throw new Error('Assignment unavailable');
    return {
      state: 'READY', binding,
      review: host.journal.review,
      close() { binding.session.close(); host.api.close(); },
    } as const;
  } catch {
    host.api.close();
    return { state: 'STAFFED_REVIEW' } as const;
  }
}
```

Treat startup exceptions, blocked storage and failed authorization as a locked
state. Close the source SDK if activation itself throws. Render a visible
staffed exception and hold new submissions until fresh reconciliation.
Use the original authenticated read client for the deployment's status
queries. Never treat an empty local store as proof of a server-side refusal.
The host must retain any durable server case independently of browser storage,
which an operator or the browser can clear.

### A07, A09 and A10

After loading the browser module, create one `openBrowserJournal(options)` per
active scope. Reconnect through a new authenticated client and journal.
Close the journal and client synchronously when the scope is hidden, locked,
replaced or retired. Cancel host callbacks with their supplied abort signal.

| Host port | Binding |
| --- | --- |
| A07 `PortalAccess.journal` | Supply `journal.portal`. It generates a UUIDv4 before reservation. Call `review()` for outstanding work on re-entry. |
| A09 `bindPartner` | Supply `journal: await journal.partner()`. This restores the exact `{ operation, id }` shape for pickup, admission and other partner commands. An expired or incompatible pending item requires host review before mounting. |
| A10 guest scope | Supply `journal` as the `BrowserJournalPort` for that grant. Generate a new UUIDv4 before each eligible command. Keep emergency access and one-time credentials outside any recovery queue. |

Reserve only after local validation and await durable completion before sending.
After a response, `acknowledge(id)` requires an independent final outcome from
`lookup`. Pass `acknowledge(id, 'CONFIRMED')` or `acknowledge(id, 'REJECTED')`
when the caller knows which result must match. The partner's `resolve(ref)`
requires `CONFIRMED`. Its `acknowledgeRefusal(ref)` clears only a verified
`REJECTED` result. Check the scoped business receipt separately for the actual
admission or collection decision. Use `pending()` and `review()` to
recover without sending a second command. All removals compare the original
ciphertext in a single IndexedDB transaction so a delayed reply cannot delete
a newer reservation in another tab.

## Local checks

Run `node_modules/.bin/vitest run packages/api-clients --maxWorkers=1` and
`node packages/api-clients/tests/browser-journal.chromium.mjs`. The Chromium
test uses installed tools, an in-memory bundle, a disposable profile, synthetic
keys and a loopback server. It verifies two-tab races, encrypted storage,
fresh-session reload, wrong keys and scope, expiry, transfer and tampering.
Production key custody, status providers and staffed exception procedures
require separate deployment evidence.
