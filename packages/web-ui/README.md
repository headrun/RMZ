# RMZ web UI

Shared React components for the RMZ, Tenant and Partner portals and Visitor Web. Import `@rmz/web-ui/src/styles.css` once in the Next root layout. Use one `PortalShell` per page. It defines the main landmark, skip link, brand, scoped navigation and [theme variables](src/theme.ts) from `@rmz/design-tokens`. No font or image requests are required.

```tsx
import { Action, Card, Field, PortalShell, Status } from '@rmz/web-ui';

<PortalShell title="Reception" eyebrow="Front office" scope={assignedDesk}>
  <Card title="Expected visitors">
    <Field label="Invitation reference" hint="Use the reference on the invitation." />
    <Action busy={checking} onClick={checkStatus}>Check status</Action>
    {checking && <Status state="loading">Looking up this visit…</Status>}
  </Card>
</PortalShell>
```

Use callbacks only in a client component. Server components can render the same controls without client handlers. Server-render protected content only after a fresh scope check. Pass permitted links as `nav` items with `label`, `href` and optional `current`. Keep navigation labels and feedback free of secrets. Drop the entire protected subtree on lock or scope change. Never depend on a disabled control for authorisation, idempotency or session cleanup.

| Component | Usage |
|---|---|
| `PortalShell` | `scope` identifies the authorised workspace. Keep the visitor pass and SOS directly reachable through `actions`. Supply an optional description and only the relevant navigation. |
| `Card`, `CardGrid` | Name sections with `title`. The grid wraps by available width. Use `actions` for section controls. |
| `Action` | Defaults to a native non-submit button. Set `type="submit"` explicitly for forms. Choose primary, secondary or danger. Busy and disabled prevent activation. Keep the visible name stable and put the reason beside the control. |
| `Status` | Pass `state` and meaningful text. Error, denied and locked use alerts. Default, loading, empty, pending, success, offline and conflict use polite status announcements. Use a separate action for safe recovery. |
| `Field` | Label, optional hint and error are linked to the input. Standard input attributes and refs pass through. Keep related error summaries and initial invalid-field focus in the form owner. |
| `ItemList`, `ListDetail`, `Detail` | Supply keyed children for rows, a `list` plus detail content for the responsive split, and unique label/value items for a description list. Preserve resource identity through refresh. |
| `Dialog` | Use the controlled `open`, `title` and `onDismiss` client interface. Native modal behaviour isolates focus. Close and Escape request dismissal. Keep the opener mounted when possible. Focus returns to it or the current main region. |

Follow the [design contract](../../specs/ui/design-system/README.md) and [web acceptance cases](../../specs/ui/web/README.md). The present implementation uses opaque surfaces and scoped CSS. Shared colour, spacing and radius values come from the active tokens. The Tailwind and shadcn/ui generation path remains pending. Update equivalent interaction and rendered tests with any redesign.

The [employee design study](../../outputs/employee-design-study/ImageGen-prompts.md) informs the portal typography, spruce actions and open sections. Use `rmz-tabs` on a navigation region with labelled, pressed-state actions and `rmz-metrics` on a description list with one wrapping element per label and value. A dark summary can use the lime highlight. Use `--rmz-qr-ink` and `--rmz-qr-paper` for visitor pass modules and their quiet zone so changing the page background cannot erase the code.

## Local verification

Run from the repository root with the pinned dependencies and Chromium installed.

```sh
node_modules/.bin/tsc -p packages/web-ui --noEmit
node_modules/.bin/eslint packages/web-ui/src packages/web-ui/tests --max-warnings=0
node_modules/.bin/vitest run packages/web-ui --maxWorkers=1
node_modules/.bin/vitest run --config vitest.pilot.config.mts tools/headrun/portals/visitor --maxWorkers=1
```

Vitest checks server rendering, field associations, button availability, status urgency and focus restoration. Chromium exercises keyboard access, press feedback, rendered tokens, reflow, enlarged text and reduced motion and transparency. The pilot test renders a synthetic pass with forced colours and enlarged text, then checks its geometry and fills. Verify physical readers, the integrated Next builds, scope changes, actual screen readers, browser/device combinations and RMZ review separately.
