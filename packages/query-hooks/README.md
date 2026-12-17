# Shared API hooks

Expo and Next.js client components use the same named hooks for W-01 through W-24. The contract generator emits `src/generated.ts` from `@rmz/contracts`. Each GET has one typed read hook and each POST has one typed command hook. Only the generated registry calls the factories. Keep the SDK transport, authorisation checks, operation journal and screen layout outside this package.

## Bind a session

Create a fresh API client and query session once after verifying the current authority. Mount the provider above protected screens. It remounts its children when the generation changes and renders nothing while blocked. Keep the lock, sign-in and recovery UI outside the provider.

```tsx
const api = createApiClient({ authority, transport });
const session = createQuerySession(authority, api);

// In the root component
return <QuerySessionProvider session={session}>{children}</QuerySessionProvider>;
```

- Create one pair per server request. Use `await session.read('getVisitorItinerary', input)` for a headless read. Call `session.close()` in `finally`. Do not serialize the client, authority or cache into the page.
- W-01 uses a separate `createBootstrapSession(tenant, campus, createApiClient({ bootstrap: { tenant, campus }, transport }))` for `useRequestOtp()` and `useVerifySignIn()`. Close it before opening protected screens.
- Call `session.close()` synchronously on sign-out, expired duty, lock, reassignment or any account, tenant, campus, role, resource, grant or session change. Close the old session before replacing the provider. The owner disposes its API client too. Never share it between sessions.
- On shared tablets bind `cancelRequests` and `clearQueriesAndMutations` in the shift adapter to the outgoing session's idempotent `close`. Let `useShiftSession()` finish cleanup and verify the next duty before creating another session.
- On non-shared clients call `session.suspend()` when disconnected or backgrounded. Use `await session.resume(revalidate)` on reconnect or foreground. The callback must check the active writer and return a fresh Authority. A changed binding needs a new session. Failed or superseded checks leave protected content hidden.
- Wrap push or navigation callbacks with `useQuerySession().guard(callback)` at registration. Recheck eligibility and hint scope before calling `invalidate('getIncident')`. After any await, guard the step that updates the screen. A stale callback returns `undefined`.

## Read and submit

```tsx
const incident = useGetIncident({ id }, {
  enabled: screenIsActive,
  poll: { kind: 'sos', terminal: value => value.state === 'CLOSED' },
});
const checkIn = useCheckInVisitor();

// In a W-13 action handler with an active useShiftSession() result
const outcome = await shift.submit(
  { operation: 'visitors-and-parcels.checkInVisitor', businessRef },
  (idempotencyKey, signal) => checkIn.mutateAsync({ input, idempotencyKey, signal }),
);
```

Pass a caller-owned high-entropy idempotency key for every POST. Use the shift journal's ID for eligible operational commands. On a lost reply, look up the original operation with fresh authority. No automatic mutation retries or offline replay occur. A confirmed command invalidates the current session's reads and refreshes actively observed pages. Server policy determines the result.

For a sensitive detail such as the W-15 SOS location, show data only after `incident.isFetchedAfterMount && incident.isSuccess` and a defined result. A cached snapshot on its own cannot establish current access. A denied GET erases that representation and preserves the error for explicit recovery.

Polling is opt-in on active screens. SOS and handover start at two seconds. Orders, runners, arrivals and Facilities repair queues start at five. The terminal predicate stops interval refresh. Errors marked BACKOFF receive jitter and respect the server's delay. Other errors stop polling. The SDK revalidates the exact prior representation with its ETag. A gap in a top-level version triggers a full snapshot. For nested sequences supply `poll.version`. Cursor pages use the contract's cursor input as part of the scoped key.

Run `node --import tsx --test packages/query-hooks/tests/isolation.test.ts` and `node_modules/.bin/tsc -p packages/query-hooks --noEmit`. The suite uses synthetic API responses and server rendering. Real device lifecycle, accessibility, transport and partner acceptance require separate evidence.
