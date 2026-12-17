import type { Input } from '@rmz/contracts';

export type Guest = Input<'createVisit'>['guests'][number];
export type Channel = Guest['channel'];
export const channels = [['SMS', 'SMS'], ['EMAIL', 'Email'], ['WHATSAPP', 'WhatsApp']] as const;
export const channelName = (value: Channel) => channels.find(([key]) => key === value)?.[1];
export const contacts = [
  { guestId: 'pilot-visitor', label: 'Pilot visitor', sample: 'pilot@example.invalid' },
  { guestId: 'guest-b', label: 'Guest B', sample: 'guest-b@example.invalid' },
  ...Array.from({ length: 250 }, (_, i) => {
    const number = String(i + 1).padStart(3, '0');
    return { guestId: 'guest-' + number, label: 'Guest ' + number, sample: 'guest-' + number + '@example.invalid' };
  }),
];
const aliases = new Map(contacts.flatMap(contact => [
  [contact.sample, contact] as const, [contact.guestId, contact] as const,
]));
const headers = ['email', 'guestid'];
const allowed = [...headers, ...aliases.keys()];
export const contact = (value: string) => aliases.get(value.toLowerCase());
export const guestLabel = (id: string) => contact(id)?.label ?? 'Guest';
export const rosterSample = 'email,channel\npilot@example.invalid,Email\nguest-b@example.invalid,WhatsApp\nguest-001@example.invalid,SMS';
export const maxBytes = 16 * 1024;
const countWarning = 'Use up to 250 guest rows in a CSV no larger than 16 KB.';

// Accept a small two-column CSV dialect, including simple quoted cells. Never
// put arbitrary file contents, a file name or unrecognised contacts in state.
function cell(value: string, choices: readonly string[]) {
  const text = value.trim().toLowerCase();
  if (text.startsWith('"') && text.endsWith('"') && text.length > 1) {
    const inner = text.slice(1, -1);
    return choices.includes(inner) ? inner : '×';
  }
  return choices.some(option => option.startsWith(text)) ? text : '×';
}
const channelValues = channels.map(([key]) => key.toLowerCase());
export const safeContact = (value: string) => cell(value, allowed);

export function readRoster(value: string) {
  const empty = { draft: '', guests: [] as Guest[], errors: [countWarning] };
  if (value.length > maxBytes) return empty;
  const lines = value.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.length > 252) return empty;
  const seen = new Set<string>();
  const errors: string[] = [];
  const guests: Guest[] = [];
  let rows = 0;
  const draft = lines.map((line, index) => {
    if (!line.trim()) return '';
    const [alias, via, ...extra] = line.split(',');
    const address = safeContact(alias);
    const header = !index && headers.includes(address);
    const delivery = via === undefined ? undefined : cell(via, header ? ['channel'] : channelValues);
    const row = 'Row ' + (index + 1);
    const clean = [address, ...(delivery === undefined ? [] : [delivery])].join(',');
    if (extra.length) {
      errors.push(row + ' · Use only a guest and a delivery channel.');
      return '×';
    }
    if (header && (delivery === 'channel' || delivery === undefined)) return clean;
    rows++;
    const guest = contact(address);
    const channel = delivery === undefined ? 'EMAIL' : channels.find(([key]) => key.toLowerCase() === delivery)?.[0];
    if (!guest) errors.push(row + ' · Replace this line with a pilot guest.');
    else if (!channel) errors.push(row + ' · Use Email, SMS or WhatsApp.');
    else if (seen.has(guest.guestId)) errors.push(row + ' · Duplicate guest. Remove this line.');
    else {
      guests.push({ guestId: guest.guestId, channel });
      seen.add(guest.guestId);
    }
    return clean;
  }).join('\n');
  return rows > 250 ? empty : { draft, guests, errors };
}

export async function readCsv(file: Pick<File, 'name' | 'size' | 'text'>) {
  if (!/\.csv$/i.test(file.name) || file.size > maxBytes || !file.size) {
    return { draft: '', guests: [], errors: ['Choose a non-empty CSV file up to 16 KB.'] };
  }
  try {
    return readRoster(await file.text());
  } catch {
    return { draft: '', guests: [], errors: ['Couldn’t read this file. Choose another CSV or paste the list.'] };
  }
}
