// W18 reference inputs for component tests. No React runtime, access decisions or transports.
import type { ErrorCode } from '@rmz/contracts/core';

import { campusTheme } from '../../../packages/design-tokens/src';
import type { GlassPreferences, SpecularButtonProps } from '../../../packages/mobile-design-system/src';

// The same legibility rules apply to light screens, pass views and every action state.
const { actions, colors, interaction } = campusTheme;
export const roles = {
  canvas: colors.paper,
  panel: colors.white,
  header: colors.paper,
  text: colors.ink,
  secondaryText: colors.muted,
  focus: colors.focus,
  fieldBorder: colors.border,
  success: colors.success,
  pending: colors.warning,
  critical: colors.danger,
  primaryAction: actions.primary.face,
  actionText: actions.primary.label,
  secondaryAction: actions.secondary.face,
  secondaryActionText: actions.secondary.label,
  criticalAction: actions.danger.face,
  criticalActionText: actions.danger.label,
  pass: colors.ink,
  passText: colors.onInk,
  passDetail: colors.mutedOnInk,
  passSignal: colors.lime,
  passSafety: actions.sosOnInk.label,
  illustration: colors.mint,
} as const;

export type Palette = Readonly<Record<keyof typeof roles, string>>;
export const currentTone = {
  primaryAction: 'primary', secondaryAction: 'secondary', criticalAction: 'danger',
} as const satisfies Record<string, NonNullable<SpecularButtonProps['tone']>>;

export type Action = Readonly<{
  catalogueId: string;
  label: string;
  accessibleName: string;
  tone: keyof typeof currentTone;
} & (
  | { state: 'ready'; activate: () => void }
  | { state: 'disabled' | 'submitting' | 'reconciling'; reason: string; activate?: never }
)>;

// Content and actions from a stale scope must be dropped together, including accessible text.
export type Region<T> =
  | { state: 'default' | 'success'; content: T; message: string }
  | { state: 'loading' | 'empty' | 'error' | 'pending' | 'denied' | 'locked'; message: string; content?: never }
  | { state: 'offline'; message: string; snapshot?: { asOf: string; summary: string }; content?: never };

export type Effects = Readonly<{
  pressScale: number | null;
  impact: 'light' | 'none';
  surface: 'sampled' | 'opaque';
}>;

export const currentEffects: Effects = {
  pressScale: interaction.pressScale, impact: 'light', surface: 'opaque',
};

// Expected observable behaviour for one press-in. The native control owns any impact.
export function pressFeedback(
  state: Action['state'],
  preferences: GlassPreferences,
  supportsImpact: boolean,
  design: Effects,
) {
  const disabled = state !== 'ready';
  const scale = disabled || preferences.reduceMotion ? null : design.pressScale;
  return {
    disabled,
    busy: state === 'submitting' || state === 'reconciling',
    impact: disabled || !supportsImpact ? 'none' : design.impact,
    visual: disabled ? 'none' : scale === null ? 'static' : 'scale',
    scale: scale ?? 1,
    surface: preferences.reduceTransparency ? 'opaque' : design.surface,
  } as const;
}

// Copy intent only. The generated client's retry guidance and the operation owner govern recovery.
export const errorIntent = {
  INVALID_INPUT: 'correct-input',
  UNAUTHENTICATED: 'sign-in',
  FORBIDDEN: 'remove-protected-content',
  NOT_FOUND: 'remove-protected-content',
  CONFLICT: 'refresh-record',
  VERSION_CONFLICT: 'refresh-record',
  IDEMPOTENCY_CONFLICT: 'review-original',
  EXPIRED: 'revalidate',
  RATE_LIMITED: 'show-wait',
  UNAVAILABLE: 'show-interruption',
  UNKNOWN_OUTCOME: 'check-status',
  INTERNAL: 'show-interruption',
} as const satisfies Record<ErrorCode, string>;
