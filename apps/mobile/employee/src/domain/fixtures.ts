// Invented fixtures for a single demo campus. No device contacts are read.
export function demoPass(ms = Date.now()) {
  const period = 30_000;
  const windowNumber = Math.floor(ms / period);
  return {
    payload: `RMZ-DEMO-NO-ENTRY:${windowNumber}`,
    secondsLeft: Math.ceil(((windowNumber + 1) * period - ms) / 1000),
  };
}

export const EMPLOYEE = {
  name: 'Priya Sharma',
  firstName: 'Priya',
  initials: 'PS',
  company: 'Microsoft',
  tower: 'Tower B',
  campus: 'RMZ Ecoworld',
  city: 'Bengaluru',
} as const;

export interface MenuItem {
  id: string;
  name: string;
  description: string;
  price: number;
}

export const MENU = [
  { id: 'flat-white', name: 'Flat white', description: 'Double espresso, steamed milk', price: 180 },
  { id: 'filter', name: 'Filter coffee', description: 'Chicory blend, hot milk', price: 90 },
  { id: 'toastie', name: 'Paneer toastie', description: 'Grilled paneer, mint chutney', price: 220 },
] as const satisfies readonly MenuItem[];

export interface Contact {
  id: string;
  name: string;
  initials: string;
  company: string;
}

export const CONTACTS = [
  { id: 'ana', name: 'Ana Lopes', initials: 'AL', company: 'Studio North' },
  { id: 'vikram', name: 'Vikram Rao', initials: 'VR', company: 'Streamline' },
  { id: 'meera', name: 'Meera Iyer', initials: 'MI', company: 'Canopy Labs' },
] as const satisfies readonly Contact[];

export interface Room {
  id: string;
  name: string;
  floor: string;
  capacity: number;
}

export const ROOMS = [
  { id: 'neem', name: 'Neem', floor: 'Level 2', capacity: 4 },
  { id: 'gulmohar', name: 'Gulmohar', floor: 'Level 4', capacity: 6 },
  { id: 'banyan', name: 'Banyan', floor: 'Level 5', capacity: 10 },
] as const satisfies readonly Room[];
