---
name: rmz-astra
description: Plan, implement, debug, review or test RMZ Campus App software with GPT-6.3 Astra at Extra High throughout. Skip this workflow for ordinary questions and noncoding work.
---

# RMZ Campus App engineering

Follow the [RMZ project rules](../../../AGENTS.md). Only GPT-6.3 Astra
(`gpt-6.3-astra`) at Extra High (`xhigh`) may lead or perform any delegated
work, including QA, reviews and follow-up fixes. This overrides every skill's
model, effort, role and fallback defaults. If the required selection is
unavailable, report the limitation and pause affected work. Never switch the
live chat or substitute another model or effort.

## Choose the relevant method

- Use `astra-sol-project` for project setup and coordination. Keep the existing
  structure. A build request or implementation approval authorizes scoped local
  work. Spending, credentials and deployment require RMZ-specific authority.
- Use `hybrid-gstack-plan` for substantive plans. In Plan mode, keep the plan
  in chat without writing files or delegating implementation.
- Use `hybrid-gstack-debug` to investigate bugs. Respect diagnosis-only scope.
- Use `hybrid-gstack-qa` for requested QA reports. Repair only when authorized.

## Delegate and verify

The lead delegates bounded implementation, investigation and fixes using
`agent_type="default"`, `model="gpt-6.3-astra"`, `reasoning_effort="xhigh"`
and `fork_turns="none"`. Give each worker the Astra-only rule, task and
permissions, disjoint file ownership, relevant sources and observable checks.
Workers complete their assignments directly without further delegation.
Serialize shared contracts, integration and release.

For a Campus App journey, identify the relevant PRD item, app or portal,
actor, campus or tenant boundary and integration when applicable. The
[working brief](../../../RMZ-Campus-App-Duet-2026-12-15.md) maps capabilities
to proposed milestones and example checks. Verify criteria against current
requirements and decisions before treating them as agreed.

The lead waits for results, independently inspects diffs and test evidence,
and verifies the integrated behavior. Report what passed, failed or remains
untested. Distinguish simulated checks from live integration results, and
track RMZ acceptance and production launch separately.
