# RMZ software workflow

For software work, follow the [RMZ Astra workflow](.agents/skills/rmz-astra/SKILL.md).
Ordinary questions and noncoding work can skip the workflow.

For RMZ only, use GPT-6.3 Astra (`gpt-6.3-astra`) at Extra High (`xhigh`)
for the lead and every subagent, including implementation, debugging, review,
QA, fixes, and all follow-ups. This overrides the model, effort, role, and
handoff defaults in personal instructions and in `astra-sol-project`,
`hybrid-gstack-plan`, `hybrid-gstack-debug`, and `hybrid-gstack-qa`,
including their prefilled prompts. Keep their applicable engineering methods.

When delegating, set `agent_type="default"`, `model="gpt-6.3-astra"`,
`reasoning_effort="xhigh"`, and `fork_turns="none"`. Include the necessary
task context and this override in each assignment.

If the required model or effort is unavailable, flag the limitation and pause
the affected work. Never use `sol-implementer`, `sol-debugger`, a manual Sol
handoff, or a fallback model or effort. Do not switch the live chat model.

In Plan mode, plan in chat only. QA stays report-only until repairs are authorized.
Preserve existing delegation, verification, and RMZ permission limits.

## RMZ engineering rules for every agent

These rules apply to the lead, all workers and follow-ups. Include the relevant
rules, affected journey, actor, tenant and campus, owned paths and tests in every
fresh-context assignment. Read [the master plan](docs/MASTER_PLAN.md), especially
§§7.3–7.4, 10, 12 and 16. Only the lead integrates root dependencies, lockfile,
shared contracts, native configuration, CI policy and release changes. Never
weaken a check, add exceptions or change versions just to make a build pass.

### Design can change

Every RMZ agent and subagent may redesign mobile and web experiences within
the assigned task. The Employee app, Liquid Glass treatment, screenshots and
current token values are design references. You may change layouts, navigation,
branding, typography, artwork, materials, motion, components and the steps in
a journey. Follow [the design boundaries](docs/MASTER_PLAN.md#73-shared-design-system).
Preserve required outcomes, including one-tap access to the campus pass and
SOS, and keep RMZ's final design approval in place.

- Change shared values in `packages/design-tokens` and reusable behavior in
  `mobile-design-system` or `web-ui`. A new visual language may replace glass.
  Keep working effects intact during unrelated changes.
- Test the result a person needs. When a design changes intentionally, update
  affected selectors, visual expectations and reference images in the same
  change. Explain the change and show equivalent coverage for the new design.
  Compare rendered values to active tokens. Avoid fixed pixel snapshots as
  universal acceptance criteria.
- Preserve contrast, text scaling, accessible names, keyboard and screen-reader
  access, focus restoration, reduced effects, responsive layouts, clear action
  feedback and the frame budgets. Keep shadow and blur bounds clear wherever
  those effects are used. Keep the same architecture, security, session isolation,
  test and hardware release gates. Never skip a check to accommodate a redesign.

Follow the [design change checks](docs/CI.md#changing-a-design) and include
the affected journeys and accessibility states in review.

### Mobile builds and shared UI

- Use strict TypeScript, Expo SDK 58 with Continuous Native Generation, typed
  Expo Router and Reanimated 4. Follow [the reviewed pins](tools/ci/stack.json)
  and the frozen pnpm lockfile. SDK 58 uses Router 58.1.0. Validate coordinated
  upgrades with Expo compatibility checks, Doctor and clean builds on both OSes.
- Default to custom development builds with `expo-dev-client`. Use Expo config
  and config plugins for native changes, `app.config.ts` for dynamic configuration,
  and Prebuild to generate native projects. Keep separate app IDs, permissions
  and release profiles. Rebuild after changing native code, SDKs or entitlements.
  Expo Go is for compatible UI previews only. Verify integrations on installed
  development builds. Keep Razorpay, NFC, wallet, scanner, Firebase, maps and push
  behind scoped device adapters. An app displaying a pass needs no camera access.
- Define design tokens once in `packages/design-tokens`. Consume them through
  `mobile-design-system` and `web-ui`. Keep palette literals out of views. Use
  NativeWind v4 with compatible mobile Tailwind 3.4 and Next.js shadcn/ui outputs
  from the same tokens. Use FlashList for large paginated lists. Validate candidate
  libraries on both platforms before adoption. Build mobile actions with shared
  controls. The current design uses `SpringPressable`, `SpecularButton`, shared
  springs and one light press-in impact per enabled action on supported devices.
  A redesign may change or remove these effects. Verify the intended feedback,
  respect disabled states and keep every action usable without motion, haptics
  or gesture-only controls.

### Shared operations and session isolation

- Define each public schema once in `packages/contracts/<domain>`. Generate
  clients in `packages/api-clients`. Share query functions, mutations, keys,
  invalidation and one hook per action in `packages/query-hooks`. Keep headless
  code UI-independent. Share pure rules across Expo and Next.js. Keep credentials,
  payment and POS decisions, permission checks and reconciliation on the server.
- Scope server state by principal, tenant, campus, role, resource and operation.
  Create request-local clients on the server. Cancel stale work, discard late
  replies and isolate the next session. Use Zustand for local UI state. Test
  every scope transition, including after reconnect and app restart.
- Shared tablets use one `useShiftSession()` from `packages/mobile-auth-session`.
  On idle lock or handover, immediately hide protected UI and block old actions.
  Cancel queries, stop polling, clear caches, unsaved input, navigation history,
  operator storage and notifications. Await local cleanup before allowing another
  operator. Use SecureStore for secrets and expiring SQLite caches for operator
  data. Revoke server sessions and push bindings, retry offline cleanup, reject
  stale notifications and recheck duty and scope on resume. Fail closed on errors.
- Preserve only the separately protected, encrypted journal of opaque pending
  references from §7.4. Recover unknown outcomes by status lookup under fresh
  authority. Never replay credentials or duplicate an effect. Test disconnects
  before receipt and after commit, staff changes and explicit custody transfer.

### Review and release

Run `pnpm check` during development and [the CI suite](docs/CI.md) with
`pnpm ci:verify` before integration. Keep synthetic data and the restricted
service tests. Report failures and missing evidence explicitly. Require independent
review and recorded RMZ approval for critical changes. Run `pnpm ci:release`
before promotion. Require matching physical iOS and Android evidence for
performance, 60/120 Hz interactions, intended haptic behavior, accessibility and shared-tablet
handover on operational apps. Browser, simulator, Expo Go and bundle checks cannot
sign off hardware or live integration. CI confers no spending or deployment authority.
