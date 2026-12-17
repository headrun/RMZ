import type { GestureResponderEvent } from 'react-native';

// Keep the internal route names stable across visual changes.
export type Tab = 'home' | 'explore' | 'activity' | 'profile';
export type Service = 'parking' | 'invite' | 'room' | 'order';
export type Panel = Service | 'pass' | 'notifications' | 'sos' | 'campus' | 'signOut';

export interface ScreenProps {
  open: (panel: Panel, event?: GestureResponderEvent) => void;
  navigate: (tab: Tab) => void;
}

export interface PanelProps {
  close: () => void;
}
