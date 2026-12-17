# Campus notifications

PRD 37 and integrations 5–8. Run `node --test services/partners/messaging/index.test.mjs` from the repository root with Node 24. All tests use synthetic destinations and in-memory transports. No default transport, credential lookup or network client is installed.

## Server interface

Use one long-lived `createMessaging({ campusId, tenantId, sms, email, whatsapp, push, now })` instance per trusted scope and app configuration. Channels are optional. An unconfigured channel refuses dispatch. The optional clock returns epoch milliseconds.

The calling service must authorise the action, resolve an active recipient from a trusted directory, and verify purpose, consent and current account or installation ownership. Never pass client-selected addresses or scope through this interface. The adapter checks that the resolved campus and tenant match its configured pair. It cannot establish ownership from an address alone.

For identity, inject a function like this with a trusted `lookupActiveContact` and the scoped `messaging` instance.

```js
async function sendOtp({ uid, otp, challengeId, expiresAt }) {
  const { campusId, tenantId, channel, to } = await lookupActiveContact(uid)
  return messaging.sendOtp({
    campusId, tenantId, channel, to, code: otp, requestId: challengeId, expiresAt
  })
}
```

OTP accepts only SMS or email and a six-digit string. Other flows use `send({ campusId, tenantId, requestId, expiresAt, channel, to, kind, variables })`. Each channel submission to one recipient needs one opaque, stable request ID. Expiry is absolute epoch milliseconds. Push replaces `variables` with `platform` set to `ios` or `android`.

| Channel | Required configuration | Supported kinds |
| --- | --- | --- |
| `sms` | Registered RMZ `senderId`, `templates`, `transport` | `otp`, `alert`, `pass`, `pickup`, `orderUpdate` |
| `email` | RMZ `domain`, matching `from` address, `templates`, `transport` | `otp`, `welcome`, `pass` |
| `whatsapp` | Business `senderId`, `templates`, `transport` | `pass`, `pickup`, `orderUpdate` |
| `push` | `projectId`, `getAccessToken`, `transport`, `iosBundleId` or `androidPackage` for the selected platform | `alert`, `update` |

For SMS and email, map each enabled kind to a configured template ID. For WhatsApp, map each to `{ id, language, approved: true }` from RMZ's approved template registry. A pass takes `{ passRef }`, pickup takes `{ pickupCode }`, and order updates take `{ orderRef }`. Use opaque references and enforce authorisation on redemption. Other non-OTP templates take no variables.

An SMS, email or WhatsApp transport receives `{ channel, kind, to, templateId, variables, expiresAt, idempotencyKey }` with `from` for email, `senderId` for phone channels and `language` for WhatsApp. It must enforce timeouts, redact logs and map the actual provider contract to `{ status }`. These are internal fields. RMZ must supply providers, sender and domain verification, approved templates, credentials, rate limits and receipt semantics before live integration.

## Failure handling

- `accepted` indicates provider acceptance. Device delivery and final receipts require separate verification. Only a confirmed transient `not_sent` permits one immediate retry before expiry. Return that status only if the provider contract guarantees no side effect and allows immediate retry.
- `rejected`, errors, timeouts and unrecognised replies stop dispatch. Failures throw a safe `.code`. Reconcile `OUTCOME_UNKNOWN` before any new submission. Never log secrets, addresses, codes, request bodies or provider exceptions.
- Concurrent and repeated submissions share one result. Reusing an ID for different content raises `REQUEST_CONFLICT`. The in-memory ledger stops at 10,000 distinct submissions per instance and loses its state on restart. It cannot prevent duplicates across instances. Before rollout, use a durable, India-resident transactional outbox with a unique scoped key, delivery receipts, expiry and reconciliation.

## Firebase HTTP v1

Set `projectId` to `rmz-campus-dev` for local fixtures. Inject `getAccessToken({ scope })` for a short-lived OAuth token and a fetch-compatible `transport(url, options)`. The [send method](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages/send) uses `validate_only: true` by default and returns `validated` on a successful check. Even validation would contact Google with a network transport. Only an explicit factory setting of `validateOnly: false` selects the send request tested with a stub.

The [message](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages) uses one [Firebase Installation ID](https://firebase.google.com/docs/cloud-messaging/migrate/tokens-to-fids) as `to`. Only generic text appears on the lock screen. Fetch details after authorisation. FCM errors never trigger automatic resubmission. Retire a confirmed `UNREGISTERED` installation and honour provider limits for [throttling and recovery](https://firebase.google.com/docs/cloud-messaging/error-codes).

Before live use, verify Firebase project linkage, least-privilege sender identity, app registrations, FID registration and rotation on [Android](https://firebase.google.com/docs/cloud-messaging/android/get-started) and [iOS](https://firebase.google.com/docs/cloud-messaging/ios/get-started), APNs key and entitlements, device permissions and receipt tests for each app. Review provider data handling and [Firebase privacy](https://firebase.google.com/support/privacy) against RMZ's India storage requirement. The global FCM endpoint makes no Mumbai residency guarantee here.
