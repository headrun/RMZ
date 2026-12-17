# RMZ Employee

The [installed Employee app](../../../tools/headrun/native/employee.tsx) opens the Headrun pilot sign-in screen. Use an approved work account or a one-time employer code. Registration can require site approval. After sign-in, the app checks the active employment and campus grants before opening **Today**. A background lock, expiry or sign-out hides the pass and requires a fresh sign-in.

The installed app and the [authenticated customer website](../../../tools/headrun/mobile/customer.tsx) share campus screens and use the pilot service. Use synthetic details only. **Show pass** requests a rotating pilot QR. **Send test SOS** immediately creates a test incident. Neither a physical gate nor emergency responders are connected. Submit a repair without a photo on the phone. To upload a test image, use the authenticated website.

The [standalone web preview](src/Entry.web.tsx) opens on **Today** for Priya Sharma, a fictional Microsoft employee at RMZ Ecoworld in Bengaluru. This preview uses local data. Sign out and select **Open demo** or reload the page to reset it.

## Visual references

These Chromium captures show the synthetic session at 393 × 852 with reduced motion. They support design review. The automated checks use active design tokens and interaction outcomes. Physical iOS and Android review and RMZ approval remain separate.

| Root views | Full-screen details |
| --- | --- |
| [Today](../../../tests/mobile/employee/references/today.png) | [Campus pass](../../../tests/mobile/employee/references/pass.png) |
| [Campus](../../../tests/mobile/employee/references/campus.png) | [Book a room](../../../tests/mobile/employee/references/booking.png) |
| [Activity](../../../tests/mobile/employee/references/activity.png) | [Pickup order](../../../tests/mobile/employee/references/order.png) |
| [Me](../../../tests/mobile/employee/references/me.png) | [SOS simulation](../../../tests/mobile/employee/references/safety.png) |

## Run locally

From the RMZ repository root, use Node 24.10.0 and pnpm 11.25.0. For native development use a custom development build with `expo-dev-client`. Start its server with `pnpm employee:start`. Rebuild after adding a native module or changing native configuration. See the [engineering checks](../../../docs/CI.md) for device and release requirements.

For the standalone web preview, run these commands with port 8081 free.

```sh
pnpm install --frozen-lockfile
pnpm employee:web --localhost --port 8081
```

Open [the web preview](http://127.0.0.1:8081). To check the optimized web preview after stopping the development server, run these commands from the repository root with port 8081 free.

```sh
pnpm --filter @rmz/employee exec expo export --platform web
python3 -m http.server 8081 --bind 127.0.0.1 --directory apps/mobile/employee/dist
```

## Try the standalone preview

- Select **Campus pass** on Today or Me. On Campus and Activity, in service details or after scrolling, use the QR icon in the header. The anonymous QR changes every 30 seconds. Use Close or pull down from the top bar.
- Open **Food** to follow order 284. It becomes ready one minute after the session starts. Mark it collected, then choose a different item from the menu.
- Choose **Invite** or **Book**, select a guest or room and a time, then confirm. The next three eligible half-hour slots are in Bengaluru time. In **Activity**, use **Upcoming** for current and scheduled items and **Past** for history.
- Select **Map** to see an illustrative campus plan and floor directory. In **Campus**, try searching for “Gulmohar” or “parking”. Open **Parking** for the sample bay, plate and directions.
- Select the bell to filter unread notices or mark them as read. Open **SOS** from any tab or detail screen to try the simulation. Nobody is contacted. Closing SOS returns to the previous screen, including any selected guest, room or time. End a running simulation explicitly in SOS.
- Open **Me** to review the account or sign out.

## Engineering

[App routes](app/) own the Expo entry. [The shell](src/shell/) owns tab, scroll and full-screen detail state. [The domain](src/domain/) owns the synthetic session, local actions, deadlines and duplicate checks. The [mobile design system](../../../packages/mobile-design-system/src/) supplies spring press targets, accessibility preferences, the pass illustration and [editorial photography](../../../packages/mobile-design-system/src/editorial/ARTWORK.md). The [local artwork notes](assets/ARTWORK.md) cover the portrait, cup and original campus image.

Use the opaque [campus theme](../../../packages/design-tokens/src/campus_theme.ts) for the paper canvas, spruce type, flat list rows and high-contrast actions. The lime QR glyph is a shortcut. Only the opened pass displays a rotating code. Reduced transparency moves labels onto solid spruce bands. Reduced motion removes spring travel and keeps visible press feedback. The iOS app configuration opts in to higher display refresh rates. The OS and device select the actual rate.

## Verify

Run the static checks and domain tests, then the browser journeys against the running local server. Playwright needs its matching Chromium executable. Install it with `pnpm exec playwright install chromium` if absent.

```sh
pnpm check
pnpm employee:doctor
pnpm employee:journeys
pnpm employee:optics
pnpm exec tsx tests/mobile/employee/frame-timing.ts
pnpm --filter @rmz/employee exec expo export --platform all
```

Use the optimized web preview for the timing check. The [diagnostic](../../../tests/mobile/employee/frame-timing.ts) samples Chromium animation callbacks starting when the **Show campus pass** action appears. It reports the first ten seconds, five seconds at rest, then all four tabs and three sheets. The JSON includes the renderer, frame interval distribution, average callback rate and browser errors.

The [Maestro smoke test](../../../tests/mobile/employee/smoke.yaml) targets an installed pilot build. Use an approved synthetic employee with a pass grant and no past activity. During the sign-in pause, enter a fresh employer code on the device and tap **Continue**. Keep codes, QR images and account data out of test artifacts. The flow checks the pass, activity, sign-out and restart.

For a release decision, use Instruments and an Android frame trace on representative physical hardware. Exercise scroll, quick reversals, navigation and pass rotation with accessibility options on and off. Check 8.33 ms at 120 Hz and 16.67 ms at 60 Hz, and feel for one light impact per enabled press. Simulator and browser checks cannot certify these conditions.
