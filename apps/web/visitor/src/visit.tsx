'use client';

import { Action, Card, CardGrid, PortalShell, Status } from '@rmz/web-ui';
import type { Output } from '@rmz/contracts';
import { createContext, useRef, useState, type ReactNode } from 'react';
import { createStore, useStore } from 'zustand';

const ist = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
const day = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });
const calendarDate = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata' });

export const time = (instant: string) => ist.format(new Date(instant));

function visitRange({ startsAt, endsAt }: Output<'getVisitorItinerary'>) {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  const endDate = calendarDate.format(start) === calendarDate.format(end) ? '' : day.format(end) + ' · ';
  return `${day.format(start)} · ${ist.format(start)} – ${endDate}${ist.format(end)} IST`;
}

function Skyline() {
  return <svg aria-hidden="true" className="visit-art" viewBox="0 0 400 150" fill="none">
    <circle cx="315" cy="57" r="42" fill="currentColor" opacity=".16" />
    <g stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <path d="M1 143H399M55 143V84l40-16 39 16v59M95 68v75m29-63V39l65-28 59 25v107M189 11v132m59-63 53-20 28 13v70m-28-83v83M27 113h106M16 119h118" />
      {Array.from({ length: 7 }, (_, i) => <path key={i} d="M135 44l54-21 49 18" transform={`translate(0 ${i * 13})`} />)}
      {Array.from({ length: 4 }, (_, i) => <path key={i} d="M254 90l46-18 22 10" transform={`translate(0 ${i * 12})`} />)}
      <path d="M164 143v-18h51v18m145 0v-36m-13 15 13 8 10-9M28 143v-18" />
      <ellipse cx="360" cy="105" rx="16" ry="27" />
      <path d="M335 143a12 12 0 1 1 23-5m8 5a12 12 0 1 1 24 0" />
    </g>
  </svg>;
}

export function Invitation({ outlet, preview, children, onOpen, busy }: {
  outlet?: boolean; preview?: boolean; children?: ReactNode; onOpen?: () => void; busy?: boolean;
}) {
  return <PortalShell className="visit-start" scope={preview ? 'Synthetic preview' : 'Guest access'}
    eyebrow="Visitor services" title={outlet ? 'Order during your visit' : 'Welcome to campus'}
    description="No account or app needed.">
    <CardGrid>
      <Card title={onOpen ? 'Your invitation is ready' : 'Open your personal invitation'}>
        <p>{outlet
          ? 'An outlet code identifies the café. Open the original invitation in this browser or request a one-time transfer from your visit.'
          : 'Use the private link sent by your host by email, SMS or WhatsApp. Keep it in this browser for the rest of your visit.'}</p>
        {onOpen && <Action busy={busy} onClick={onOpen}>Open invitation</Action>}
        {children}
        <small>Lost your link or need help? Ask your host for a new invitation or speak to reception.</small>
      </Card>
      <Card className="visit-feature" title="One pass, from gate to meeting">
        <p>Use the same pass at parking, the gate and reception. Check in at reception so your host knows you’ve arrived.</p>
        <Skyline />
      </Card>
    </CardGrid>
  </PortalShell>;
}

const sections = ['Visit', 'Directions', 'Parking', 'Food', 'Privacy', 'Help'] as const;
type Screen = typeof sections[number];
// Preserve an unfinished basket across tabs but never a revealed collection code.
export const ServiceVisible = createContext(true);
type VisitProps = {
  itinerary: Output<'getVisitorItinerary'>;
  campus: string;
  destination: string;
  preview?: boolean;
  pilot?: boolean;
  arrival?: 'EXPECTED' | 'ARRIVED';
  refresh?: () => void;
  resumeParking?: boolean;
  outletReader?: (openFood: () => void) => ReactNode;
  pass: ReactNode;
  showPass?: () => void;
  closePass?: () => void;
  sos: ReactNode;
  sendSOS: () => void;
  sosActive: boolean;
  screens: Record<Exclude<Screen, 'Visit'>, ReactNode>;
  alerts?: ReactNode;
  children?: ReactNode;
};

function OutletEntry({ reader, onOpen }: { reader: NonNullable<VisitProps['outletReader']>; onOpen: () => void }) {
  return reader(onOpen);
}

export function Visit({ itinerary, campus, destination, preview, pilot, arrival, refresh, resumeParking, outletReader, pass, showPass, closePass,
  sos, sendSOS, sosActive, screens, alerts, children }: VisitProps) {
  const [store] = useState(() => createStore<{
    screen: Screen; passOpen: boolean; visited: Screen[];
  }>(() => ({ screen: resumeParking ? 'Parking' : 'Visit', passOpen: false, visited: resumeParking ? ['Visit', 'Parking'] : ['Visit'] })));
  const { screen, passOpen, visited } = useStore(store);
  const passButton = useRef<HTMLButtonElement>(null);
  const passPanel = useRef<HTMLElement>(null);
  const safetyPanel = useRef<HTMLDivElement>(null);

  function dismissPass() {
    store.setState({ passOpen: false });
    closePass?.();
    passButton.current?.focus();
  }
  function choose(next: Screen) {
    if (passOpen) dismissPass();
    store.setState({ screen: next, visited: visited.includes(next) ? visited : [...visited, next] });
  }
  const directionsButton = useRef<HTMLButtonElement>(null);
  const foodButton = useRef<HTMLButtonElement>(null);
  return <PortalShell className="visit-main" eyebrow={preview ? 'Synthetic preview · Guest' : pilot ? 'Pilot visit' : 'Guest visit'}
    title={campus} description={visitRange(itinerary)}
    scope={<>
      <Action ref={passButton} aria-expanded={passOpen} onClick={() => {
        if (passOpen) return dismissPass();
        showPass?.();
        store.setState({ passOpen: true });
        requestAnimationFrame(() => passPanel.current?.focus());
      }}>Campus pass</Action>
      <Action tone="danger" onClick={() => {
        if (passOpen) dismissPass();
        if (!sosActive) sendSOS();
        requestAnimationFrame(() => safetyPanel.current?.focus());
      }}>{sosActive ? 'SOS status' : 'SOS'}</Action>
    </>}>
    {passOpen && <Card title="Campus pass" className="visit-pass" tabIndex={-1} ref={passPanel}
      onKeyDown={event => { if (event.key === 'Escape') dismissPass(); }}
      actions={<Action tone="secondary" onClick={dismissPass}>Close pass</Action>}>
      {pass}
      <p>{pilot ? 'Show this code to the pilot reception reader before it expires.' :
        'Use this pass at parking, the gate, turnstiles and reception. A reception check-in alerts your host.'}</p>
    </Card>}
    {pilot && <Status state="default">This is a test visit. SOS runs a drill. It cannot summon emergency help.
      {' '}Payments use test funds only.</Status>}
    {sosActive && <div ref={safetyPanel} tabIndex={-1} aria-label="Emergency assistance" role="region">{sos}</div>}
    {alerts}
    <nav aria-label="Your visit" className="rmz-tabs visit-tabs">
      {sections.map(name => <Action key={name} ref={name === 'Directions' ? directionsButton : name === 'Food' ? foodButton : undefined}
        tone="secondary" aria-pressed={screen === name}
        onClick={() => choose(name)}>{name}</Action>)}
    </nav>
    {screen === 'Visit' && <CardGrid>
      <Card title="Meeting point" className="visit-feature">
        <strong className="visit-place">{destination}</strong>
        <Skyline />
        <Action onClick={() => { choose('Directions'); directionsButton.current?.focus(); }}>Get directions</Action>
      </Card>
      <Card title={arrival === 'ARRIVED' ? 'On campus' : 'When you arrive'}>
        {arrival && <Status state={arrival === 'ARRIVED' ? 'success' : 'pending'}>
          {arrival === 'ARRIVED' ? 'Checked in.' : 'Waiting for reception check-in.'}
        </Status>}
        <ol className="visit-steps">
          {pilot ? <>
            {arrival !== 'ARRIVED' && <li><strong>Reception</strong><p>Show your rotating campus pass to the reception reader. Only a verified scan can check you in.</p></li>}
            <li><strong>Find your meeting</strong><p>Follow the step-free route on the pilot map.</p></li>
            <li><strong>During your visit</strong><p>Check Food and Parking for available services. Use Help to report a lost item.</p></li>
            <li><strong>Check out at reception</strong><p>Checkout ends entry immediately. Only verified unfinished services remain available.</p></li>
          </> : <>
            <li><strong>Parking and gate</strong><p>Show your campus pass if the reader needs it.</p></li>
            <li><strong>Reception</strong><p>Check in here to let your host know you’ve arrived.</p></li>
            <li><strong>During your visit</strong><p>Use the outlet code for pickup. Ask reception for help with lost items or checkout.</p></li>
          </>}
        </ol>
        {refresh && <Action tone="secondary" onClick={refresh}>Refresh visit</Action>}
      </Card>
      {outletReader && !passOpen && <OutletEntry reader={outletReader}
        onOpen={() => { choose('Food'); foodButton.current?.focus(); }} />}
    </CardGrid>}
    {sections.map(name => name !== 'Visit' && visited.includes(name) &&
      <div key={name} hidden={name !== screen}>
        <ServiceVisible value={name === screen && !passOpen}>{screens[name]}</ServiceVisible>
      </div>)}
    {children}
  </PortalShell>;
}

export function Ended({ children, preview, pilot }: { children: ReactNode; preview?: boolean; pilot?: boolean }) {
  return <PortalShell scope={preview ? 'Synthetic preview' : pilot ? 'Headrun pilot' : 'Guest access'} eyebrow="Visitor services"
    title="Your visit has ended" description={pilot ? 'Entry is closed. Only verified unfinished services are available. Payments use test funds only.' :
      'Entry is closed. Only an unfinished service can be opened from its own verified link.'}>
    {children}
    <p>For urgent help, speak to the nearest guard or reception desk.</p>
  </PortalShell>;
}

export function Unavailable({ offline = false }: { offline?: boolean }) {
  return <Invitation>
    <Status state={offline ? 'offline' : 'denied'}>{offline
      ? 'You’re offline. Reconnect and reopen your invitation to confirm access.'
      : 'We can’t confirm access here. Request a fresh link from your host or reception.'}</Status>
  </Invitation>;
}
