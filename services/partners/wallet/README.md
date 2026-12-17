# Wallet developer demo

This module exercises Google Wallet’s generic REST resources with a synthetic example. It creates no issuer, requests no approvals and sends no pass to a user. It has no employee, tenant or campus data, barcode, NFC payload, signing key or entry API. **Never use the demo ID, display state or a static QR code to admit someone.**

## Run offline

From the repository root with Node 24, run `node --test services/partners/wallet/google-wallet.test.mjs`. The tests supply synthetic HTTP responses and require no credentials.

[`createGoogleWalletDemo`](./google-wallet.mjs) takes an issuer ID as a decimal string, a `getAccessToken(scope)` function returning a bearer token without its prefix, and a `transport(url, options)` function returning a Node `Response`. Both functions are required. No default transport or credential source is configured.

| Operation | Result |
| --- | --- |
| `checkIssuer()` | Reads the [issuer](https://developers.google.com/wallet/reference/rest/v1/issuer) and verifies the exact ID. Returns only the ID and `publishingAccess: 'unknown'`. Google omits demo mode and publishing status from this resource. |
| `ensureDemoPass()` | Creates one fixed [class](https://developers.google.com/wallet/reference/rest/v1/genericclass) and [object](https://developers.google.com/wallet/reference/rest/v1/genericobject) per demo issuer if missing. Repeated calls preserve an inactive object. |
| `deactivateDemoPass()` | Checks the existing demo resources and [patches](https://developers.google.com/wallet/reference/rest/v1/genericobject/patch) the object to `INACTIVE`. This affects Wallet display only. It cannot revoke building access. |

The two write operations require `confirmedDemoIssuerId` matching `issuerId`. Supply it only after independently checking an isolated issuer’s **Demo Mode** in the console and obtaining authorization. This is a caller assertion. A real transport would write to Google. Keep tokens and account data out of logs and source control.

## Separate approval paths

- **Google generic passes.** An authorized administrator [registers the issuer](https://developers.google.com/wallet/generic/getting-started/issuer-onboarding) using the approved public business name and accepts the terms. [Enable the Wallet API and grant the service account Developer access](https://developers.google.com/wallet/generic/getting-started/auth/rest) on that issuer. The [REST scope](https://developers.google.com/wallet/reference/rest/v1/issuer/get) is `https://www.googleapis.com/auth/wallet_object.issuer`. Complete the business profile with a payments profile. Build a real class and object, then [test saving the pass](https://developers.google.com/wallet/generic/test-and-go-live/launch-checklist) with admins, developers or designated testers. [Request publishing access](https://developers.google.com/wallet/generic/test-and-go-live/request-publishing-access) in the console and retain Google’s approval. This demo covers only the REST portion.
- **Google Corporate Badge.** Confirm a [workplace service provider and compatible NFC readers](https://developers.google.com/wallet/access/corporate-badge/get-started/overview). Identify who handles [restricted documentation, the NDA and API terms](https://developers.google.com/wallet/access/corporate-badge/get-started/onboarding). The provider must support [authenticated provisioning](https://developers.google.com/wallet/access/corporate-badge/get-started/provision) and the badge lifecycle. Generic publishing approval does not grant these capabilities.
- **Apple employee badge.** A participating workplace should engage a [qualified Credential Manager](https://register-docs.apple.com/public-docs/docs/4-partner-journey) and verify Apple Wallet reader certification. Prospective direct partners follow [Apple’s Access Program intake](https://learn.wallet.apple/keys), agreements, testing and launch review. Employees need a [participating employer, its app, a compatible device and Apple Account](https://support.apple.com/en-us/119901), with [multifactor authentication on the employee account](https://support.apple.com/guide/security/access-key-types-sec30bdef041/web).

For PRD 5 gate entry, confirm regional availability, eligible employers, tenant boundaries and the installed reader inventory with the access provider for each campus. Verify provisioning, entry records and denial after offboarding on actual gates and turnstiles. Those checks, device tests and project acceptance remain outside the offline demo.
