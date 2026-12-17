const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SLOT = 30 * MINUTE;

// Bengaluru uses UTC+05:30 year-round. Keep local day boundaries independent
// of the device time zone, including when travelling or running tests overseas.
const IST = 330 * MINUTE;
const midnight = (ms: number) => Math.floor((ms + IST) / DAY) * DAY - IST;

const weekdayFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  weekday: 'long',
});
const dayFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  day: 'numeric',
  month: 'long',
});
const timeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Kolkata',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

export function campusGreeting(ms = Date.now()) {
  const hour = new Date(ms + IST).getUTCHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

export function campusDay(ms = Date.now()) {
  return `${weekdayFormatter.format(ms)}, ${dayFormatter.format(ms)}`;
}

export function campusTime(ms = Date.now()) {
  return timeFormatter.format(ms).replace(/\s+/g, ' ');
}

export interface CampusSlot {
  startsAt: number;
  day: 'Today' | 'Tomorrow';
  time: string;
  label: string;
}

const OPEN = 9 * 60 * MINUTE;
const CLOSE = 18 * 60 * MINUTE;

export function campusSlots(now = Date.now()): CampusSlot[] {
  const today = midnight(now);
  const slots: CampusSlot[] = [];
  for (const date of [today, today + DAY]) {
    for (let t = date + OPEN; t < date + CLOSE; t += SLOT) {
      if (t < now + 5 * MINUTE) continue;
      const day = date === today ? 'Today' : 'Tomorrow';
      const time = campusTime(t);
      slots.push({ startsAt: t, day, time, label: `${day} · ${time}` });
      if (slots.length === 3) return slots;
    }
  }
  return slots;
}

// An already selected slot remains usable until its actual start.
export function validSlot(startsAt: number, now: number) {
  const offset = startsAt - midnight(startsAt);
  return startsAt > now && startsAt < midnight(now) + 2 * DAY &&
    offset >= OPEN && offset < CLOSE && offset % SLOT === 0;
}
