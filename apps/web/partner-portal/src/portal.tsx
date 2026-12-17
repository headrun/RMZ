'use client';

import { Action, Card, CardGrid, PortalShell, Status } from '@rmz/web-ui';
import { useState, type ReactNode } from 'react';
import { createStore, useStore } from 'zustand';

export function Entry({ preview = false }: { preview?: boolean }) {
  return <PortalShell className="partner" title="Partner portal" eyebrow="RMZ Campus"
    description="Open the invitation from your campus team to access your assigned workspace.">
    <Status state="locked">A verified partner session is required. If your invitation has expired, contact your campus administrator.</Status>
    <CardGrid>
      <Card title="Outlet partners" description="Review orders, schedule offers and track payouts. Continue preparing and handing over orders in your own POS." />
      <Card title="Event organisers" description="Manage events, review bookings and check admissions at assigned doors." />
    </CardGrid>
    {preview && <a href="/preview">Explore a synthetic partner preview</a>}
  </PortalShell>;
}

export function Workspace({ name, campus, duty, actions, pages, preview = false }: {
  name: string; campus: string; duty: string; actions?: ReactNode; preview?: boolean;
  pages: { title: string; content: ReactNode }[];
}) {
  // Never share presentation state across server requests or query-session generations.
  const [state] = useState(() => createStore<{ active: string }>(() => ({ active: '' })));
  const current = useStore(state, value => value.active);
  const selected = pages.find(page => page.title === current) ?? pages[0];
  if (!selected) return <Entry />;
  return <PortalShell className="partner" title={name} eyebrow={duty}
    scope={<><strong>{campus}</strong>{preview ? 'Synthetic preview' : 'Partner portal'}</>}
    actions={actions}>
    <nav className="rmz-tabs partner-nav" aria-label="Workspace">
      {pages.map(({ title }) => <Action key={title} tone="secondary" aria-pressed={selected.title === title}
        onClick={() => state.setState({ active: title })}>{title}</Action>)}
    </nav>
    <div className="partner-stack" key={selected.title} role="region" aria-label={selected.title}>
      {selected.content}
    </div>
  </PortalShell>;
}

export function Stats({ items }: { items: [string, string | number][] }) {
  return <dl className="rmz-metrics partner-stats">{items.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

export function Choice({ label, value, options, onChange }: {
  label: string; value: string; options: [string, string][]; onChange: (next: string) => void;
}) {
  return <label className="partner-choice">{label}
    <select className="rmz-input" value={value} onChange={event => onChange(event.target.value)}>
      {options.map(([key, text]) => <option value={key} key={key}>{text}</option>)}
    </select>
  </label>;
}

const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 2 });
const india = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });

export const money = (paise: number) => rupees.format(paise / 100);
export const when = (utc: string) => india.format(new Date(utc)) + ' IST';
export const asUtc = (local: string) => new Date(local + '+05:30').toISOString();
export const human = (code: string) => code[0] + code.slice(1).toLowerCase().replaceAll('_', ' ');
