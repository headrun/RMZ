# Tenant Portal · A08

The [web journey catalogue](../../../specs/ui/web/journeys.md#a08--tenant-portal) covers the appointed tenant administrator for one company, campus and delegated team. The [web safety checks](../../../specs/ui/web/README.md) still apply to the authenticated integration.

## Local walkthrough

In a Next development build open **/preview** or the synthetic team link from **/**. Use only synthetic records and addresses ending in `@example.invalid`. The preview resets on reload and makes no external calls. Production rejects the preview route.

- **W-08 · Onboarding** — Open the sample list, inspect both pages of errors, skip all 12 and queue 3,988 invitations. Repeat with a correction. You can also select a CSV with an `employeeNumber,name,workEmail` header, enter one employee or request contact-free code slots. The file limit is 4,000 records and 8 MB.
- **W-09 · Company settings** — Inspect the 200 fixed and 400 flexible bays, change the split within the current quota, review a guest and issue a scheduled benefit. Check seven daily reports, including missing and delayed snapshots. Submit and recheck a workplace repair.
- **W-10 · Departures** — Select one or more employment references, review and confirm once. Check each local decision and outstanding dependency separately. The fixture deliberately leaves legacy denial, cancellations and inventory return pending. Refresh checks status without resubmitting the command.

## Headrun browser pilot

The [tenant entry](../../../tools/headrun/portals/tenant.tsx) requires the appointed administrator’s level-three grant and MFA. Each resource has a separate query cache and encrypted command journal. The browser checks pending outcomes under current authority before revealing the workspace. Use synthetic records for local verification.

- **Onboarding.** The host explicitly enables the approved `@headrun.com` domain. Add one employee, upload a CSV or confirm a new contact-free batch. Practice addresses ending in `@example.invalid` stay outside the active roster. Resolve or skip duplicate and incomplete rows before confirmation. Record the batch reference. **Find a batch** reopens a review or confirmation. **Match batch rows** checks the current employment reference and version against that batch. The active roster displays pseudonymous labels. **Refresh roster** reads the current assignment under the same session and grants.
- **One-use sign-in.** Choose an eligible **Code recipient** and verify the employment reference. The original evaluator also retains the invited tester option. Choose **Issue employee code**, enter a fresh eight-digit authenticator value, select **Generate one-use code**, then **Reveal once**. The portal checks roster eligibility again before showing the code. Show it privately to the employee, who selects **Use an employer code** in Customer. The code works once for up to ten minutes. Dismissal, switching away and expiry clear the display. An explicit replacement invalidates the previous code. An interrupted request is never replayed. The private exchange stays outside the public import workflow, query cache and browser journal.
- **Departures.** Select current employment references and review them together. Recheck local denial and each pending dependency separately. **Find departure** rechecks a previous result without a command. The tester’s own employment stays protected.
- **Company settings.** Review the eight pilot bays, change the fixed and flexible split and assign an unoccupied fixed bay to an eligible test vehicle. Release its assignment before reducing that pool. Inspect visitor approvals and current campus offers. The [approved campaigns](../../../tools/headrun/options/commerce/benefits.ts) cover food and amenity bookings per beneficiary. Reissuing a campaign does not replenish it.
- **Workplace.** Submit a fictional Tower A repair, reopen it after Facilities records progress, and rate it after closure. Ask the lobby a question, read replies and follow up on open conversations.
- **Usage.** Review seven daily snapshots in IST. Only current snapshots can be exported. Request a day, check the export, claim it and download once. The browser compares the returned CSV with that day’s figures before handing it to the download manager. To check an interrupted export, select the original day and enter its reference.

## Integration boundary

The default entry stays locked until a host supplies a verified, request-local browser binding through [bindTenant](src/connected.tsx). The host must provide the authenticated SDK, MFA and level verification, assigned resources and staff, approved voucher schedules, business date and a durable reservation for opaque operation references. Use secure host-only cookies, origin and CSRF checks and private no-store responses. The connected view checks the current identity grant and uses the shared query provider and generated mutations. The writer must enforce authority, ownership, versions and reconciliation at execution. A disconnected, suspended or replaced session needs fresh access.

A queued invitation does not prove delivery. This pilot sends no employee invitations. The company domain alone grants no access. Site-review decisions remain with the site administrator. The departure response has no refund field, so Finance verification stays separate. Recurring campaigns, parking benefits, host billing, meal-card redemption and live provider acceptance remain outside this tenant pilot.

## Checks

Run from the repository root with the reviewed workspace installed.

~~~sh
node_modules/.bin/tsc -p apps/web/tenant-portal --noEmit --incremental false
node_modules/.bin/eslint apps/web/tenant-portal/app apps/web/tenant-portal/src apps/web/tenant-portal/tests --max-warnings=0
node_modules/.bin/vitest run apps/web/tenant-portal --maxWorkers=1
node_modules/.bin/vitest run --config vitest.pilot.config.mts tools/headrun/portals/tenant --maxWorkers=1
~~~

The suite uses synthetic fixtures, SSR, a DOM and an in-memory SDK test double. It does not establish live gateway access, browser cookie enforcement, provider acceptance, campus readiness or RMZ design approval.
