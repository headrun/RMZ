/// <reference path="./visitor/qrcode.d.ts" />
'use client';

import { create } from 'qrcode';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Output } from '@rmz/contracts';
import { expiresAt } from '../../../apps/web/visitor/src/access';
import { VisitorClient } from '../../../apps/web/visitor/src/connected';
import { ParkingPaymentClosed } from '../../../apps/web/visitor/src/connected-services';
import { Action, Card, PortalShell, Status, webTheme } from '../../../packages/web-ui/src';
import type { PilotSession } from '../client';
import { PilotBoundary } from '../client/boundary';
import { Ended } from '../../../apps/web/visitor/src/visit';
import { openVisit, refreshVisit, type Binding, type ParkingView, type Service } from './visitor/assignment';
import { OutletReader } from './visitor/outlet-qr';

// RotatingPass owns issuance, expiry, revalidation and dismissal. Render only
// the opaque reader value as modules, never a link, image URL or text fallback.
function present({ presentationRef }: Output<'issueCampusCredential'>) {
  const { size, data } = create(presentationRef).modules;
  let path = '';
  data.forEach((dark, index) => {
    if (dark) path += `M${index % size} ${Math.floor(index / size)}h1v1h-1z`;
  });
  return <>
    <svg role="img" aria-label="Visitor QR for the Headrun test reader" shapeRendering="crispEdges"
      viewBox={`-4 -4 ${size + 8} ${size + 8}`}
      style={{ width: 'min(100%, 17rem)', justifySelf: 'center', forcedColorAdjust: 'none' }}>
      <rect x="-4" y="-4" width={size + 8} height={size + 8} fill="var(--rmz-qr-paper)" />
      <path d={path} fill="var(--rmz-qr-ink)" />
    </svg>
    <strong>For the Headrun pilot reader only. This pass cannot open a physical gate.</strong>
  </>;
}

function Guest({ session, selected, parkingView }: { session: PilotSession; selected?: Service; parkingView?: ParkingView }) {
  const [result, setResult] = useState<{ owner: PilotSession; binding?: Binding }>();
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, session.signal]);
    // Avoid allocating a client for a discarded Strict Mode mount.
    queueMicrotask(() => {
      if (signal.aborted) return;
      const reader = (campus: string, outlet: string, openFood: () => void) =>
        <OutletReader session={session} campus={campus} outlet={outlet} openFood={openFood} />;
      void openVisit(session, signal, present, selected, reader, parkingView).then(binding => {
        if (!signal.aborted) setResult({ owner: session, binding });
      }, () => {
        if (!signal.aborted) setResult({ owner: session });
      });
    });
    return () => lifetime.abort();
  }, [session, selected, parkingView]);

  const current = result?.owner === session ? result : undefined;
  if (!current?.binding || session.signal.aborted) return <PortalShell title="Guest visit" eyebrow="Headrun pilot">
    {!current && !session.signal.aborted ? <Status state="loading">Checking your invitation…</Status> :
      <Status state="denied">No active invitation was verified. Ask the pilot administrator to check this visit.</Status>}
  </PortalShell>;

  return <>
    {((!selected && (!current.binding.scope.journal || !current.binding.workplace?.journal ||
      !!current.binding.payer && !current.binding.payer.journal)) ||
      selected?.kind === 'PARKING_PAYMENT' && !current.binding.scope.journal) &&
      <div className="rmz-container" style={webTheme}>
        <Status state="locked">Secure storage is unavailable. Some changes are paused. Ask pilot reception to check pending requests.</Status>
      </div>}
    <VisitorClient binding={current.binding} />
  </>;
}

const serviceLabel = {
  ORDER: 'pickup', RETURN: 'vehicle return', CLAIM: 'lost item claim', PARKING_PAYMENT: 'parking payment',
};

function RemainingServices({ session, finish }: { session: PilotSession; finish: () => void }) {
  const [selected, select] = useState<Service>();
  const previous = useRef<number | undefined>(undefined);
  const [services, update] = useState(() => session.outstandingVisitor ?? []);
  const [paid, confirm] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (selected) closeButton.current?.focus();
    else if (previous.current !== undefined) menu.current?.querySelectorAll('button')[previous.current]?.focus();
  }, [selected]);
  if (selected) return <>
    <div className="rmz-container">
      <Action tone="secondary" ref={closeButton} onClick={() => select(undefined)}>Close service</Action>
    </div>
    <ParkingPaymentClosed value={resourceId => {
      if (session.signal.aborted || selected.kind !== 'PARKING_PAYMENT' || selected.resourceId !== resourceId) return;
      // The paid service no longer grants a read. Unmounting the selection
      // closes its query client and journal, and stops both ticket polls.
      const remaining = services.filter(service => service.grantId !== selected.grantId);
      if (!remaining.length) return finish();
      previous.current = 0;
      update(remaining);
      confirm(true);
      select(undefined);
    }}>
      <Guest session={session} selected={selected} key={selected.grantId} />
    </ParkingPaymentClosed>
  </>;
  return <Ended pilot>
    {paid && <Status state="success">Parking payment confirmed.</Status>}
    <Card title="Unfinished services" description="Choose a service to verify access again.">
      <div className="visit-controls" ref={menu}>
        {services.map((service, index) => {
          const duplicates = services.filter(other => other.kind === service.kind);
          return <Action key={service.grantId} disabled={!expiresAt(service)} onClick={() => {
            previous.current = index;
            select(service);
          }}>Open {serviceLabel[service.kind]}{duplicates.length > 1 ? ' ' + (duplicates.indexOf(service) + 1) : ''}</Action>;
        })}
        <Action tone="secondary" onClick={refreshVisit}>Refresh services</Action>
      </div>
    </Card>
  </Ended>;
}

export default function VisitorPortal() {
  const parkingView = useRef<ParkingView['current']>(undefined);
  const [finished, finish] = useState(false);
  if (finished) return <Ended pilot>
    <Status state="success">Parking payment confirmed. All services are complete.</Status>
  </Ended>;
  return <PilotBoundary portal="visitor">
    {session => session.outstandingVisitor?.length && !session.visitor
      ? <RemainingServices session={session} finish={() => finish(true)} key={session.sessionId} />
      : <Guest session={session} parkingView={parkingView} key={session.sessionId} />}
  </PilotBoundary>;
}
