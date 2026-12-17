import { campusTheme } from './campus_theme';

const { actions, colors, interaction, radii, spacing, stroke } = campusTheme;
const clear = 'transparent';
const flatFace = (color: string) => [color, color, color, color, color] as const;

/** Existing consumers keep their role names while migrating to campusTheme. */
export const glassTokens = {
  colors: {
    white: colors.white,
    base: colors.paper,
    baseEnd: colors.paper,
    text: colors.ink,
    muted: colors.muted,
    accent: colors.focus,
    accentInk: colors.white,
    solid: colors.white,
    header: colors.paper,
    hairline: colors.rule,
    blue: colors.ink,
    violet: colors.ink,
    turquoise: colors.ink,
  },
  glass: {
    blur: 0,
    fill: [colors.white, colors.white],
    mask: colors.ink,
    rimColor: colors.rule,
    rimOpacity: [1, 1],
    rim: [colors.rule, colors.rule],
    rimWidth: stroke.rule,
    lip: colors.focus,
    lipGradient: [clear, clear, clear],
    pressGlare: [clear, clear, clear],
    shadow: [],
  },
  button: {
    primary: flatFace(actions.primary.face),
    danger: flatFace(actions.danger.face),
    secondary: actions.secondary.face,
    primaryGlow: clear,
    dangerGlow: clear,
    sheen: [clear, clear, clear],
  },
  interaction,
  radii,
  spacing,
} as const;

export const springs = {
  snappy: { stiffness: 420, damping: 28, mass: 0.8 },
  fluid: { stiffness: 280, damping: 24, mass: 1.0 },
  ambient: { duration: 8000 },
} as const;
