import { campusTheme } from '@rmz/mobile-design-system';
import { CalendarDays, CarFront, UserRoundPlus, Utensils } from 'lucide-react-native';
import type { Service } from '../navigation';

const glyphs = { parking: CarFront, invite: UserRoundPlus, room: CalendarDays, order: Utensils };

export function ServiceGlyph({ kind, size = 24 }: { kind: Service; size?: number }) {
  const Icon = glyphs[kind];
  return <Icon aria-hidden size={size} color={campusTheme.colors.ink} strokeWidth={campusTheme.stroke.icon} />;
}
