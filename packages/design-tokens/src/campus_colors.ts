import { campusTheme } from './campus_theme';

const { colors, photoShade } = campusTheme;
const clear = 'transparent';

/** Semantic aliases for existing journey-specific views. */
export const campusColors = {
  success: colors.success,
  navigation: {
    fade: [clear, clear, clear],
    dock: colors.white,
    filter: colors.white,
    selected: colors.ink,
    shadow: clear,
  },
  header: {
    veil: colors.paper,
    avatarRim: colors.border,
    bell: colors.paper,
    unread: colors.danger,
    unreadBorder: colors.white,
  },
  sheet: {
    photo: colors.subtle,
    surface: colors.paper,
    scrim: 'rgba(4,24,19,0.65)',
    grip: colors.border,
    close: colors.subtle,
  },
  pass: {
    wordmark: colors.white,
    shade: [photoShade[0], photoShade[1], photoShade[3]],
    reflection: [clear, clear, clear],
    extraContrast: 'rgba(0,15,9,0.55)',
    badge: colors.ink,
    active: colors.lime,
    activeGlow: clear,
    subtitle: colors.mutedOnInk,
    timerTrack: colors.border,
  },
  activity: {
    live: colors.success,
    liveGlow: clear,
    card: colors.white,
    preparing: colors.warning,
    ready: colors.success,
    remaining: colors.border,
  },
  icons: {
    pass: colors.ink,
    campus: colors.ink,
    notifications: colors.ink,
    sos: colors.danger,
  },
  list: {
    surface: colors.white,
    status: colors.ink,
    detail: colors.muted,
  },
  selection: {
    plate: colors.subtle,
    border: colors.focus,
    indicator: colors.border,
  },
  profile: {
    shade: colors.ink,
    portraitBorder: colors.white,
    company: colors.mutedOnInk,
    brandShadow: clear,
  },
  account: {
    positive: colors.success,
    unread: colors.subtle,
    highlight: colors.focus,
    locationFade: [clear, colors.paper, colors.paper],
  },
  sos: {
    button: colors.paper,
    activeButton: colors.danger,
    label: colors.danger,
    siren: colors.danger,
    sirenBackground: colors.dangerSoft,
    panel: colors.dangerSoft,
  },
} as const;
