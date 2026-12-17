import { campusTheme } from './campus_theme';

const { paper, ink, subtle, white } = campusTheme.colors;
const mark = [ink, ink, ink] as const;
const cutout = [paper, paper, paper] as const;
const surface = { action: paper, tile: subtle } as const;

/** Compatibility for service views that still draw segmented glyphs. */
export const serviceColors = {
  parking: {
    ...surface,
    sign: mark,
    letter: white,
    glyph: {
      body: mark, windshield: cutout, trim: cutout,
      roof: ink, reflection: ink, hood: ink, grille: white, headlights: white, bumper: white,
    },
  },
  invite: {
    ...surface,
    initials: ink,
    glyph: {
      front: mark, rear: mark, plus: cutout, pearl: mark, rearHighlight: ink,
      pearlHighlight: ink, frontHighlight: ink, plusShadow: ink,
    },
  },
  room: {
    ...surface,
    glyph: {
      page: cutout, header: mark, ring: cutout, shadow: ink, rim: ink,
      reflection: paper, ringShadow: ink, day: ink, selectedDay: white,
    },
  },
  order: {
    ...surface,
    menuIcon: ink,
    glyph: { cutlery: mark, edge: mark, highlight: ink, shadow: ink },
  },
} as const;
