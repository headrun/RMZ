'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createStore, useStore } from 'zustand';
import { Action, PortalShell, Status, webTheme } from '../../../packages/web-ui/src';
import type { PilotSession } from './index';
import { observePilot, type PilotView } from './observe';

type Portal = 'admin' | 'tenant' | 'partner' | 'visitor';
type Props = { portal: Portal; children: (session: PilotSession, signOut: () => Promise<void>) => ReactNode };

function Boundary({ portal, children }: Props) {
  const [views] = useState(() => createStore<PilotView>(() => ({ state: 'checking' })));
  const view = useStore(views);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => observePilot(portal, next => views.setState(next, true), () => {
    // Cover immediately, including before the browser can retain a page
    // snapshot. React then unmounts all protected descendants and forms.
    if (content.current) content.current.hidden = true;
  }), [portal, views]);

  if (view.state === 'ready') {
    return <div key={view.generation} ref={content} className="rmz-shell" style={webTheme}>
      <nav aria-label="Pilot account" className="rmz-container rmz-header-row">
        <a href="/">All portals</a>
        <span className="rmz-scope">Headrun pilot · Test data only</span>
        <Action tone="secondary" onClick={() => void view.signOut()}>Sign out</Action>
      </nav>
      {children(view.session, view.signOut)}
    </div>;
  }

  return <PortalShell title="Headrun pilot" eyebrow="RMZ Campus">
    {view.state === 'checking' && <Status state="loading">Checking your session…</Status>}
    {view.state === 'locked' && <Status state="locked">Your workspace is locked. Sign in to continue.</Status>}
    {view.state === 'offline' && <Status state="offline">You’re offline. Reconnect to verify your access.</Status>}
    {view.state === 'ending' && <Status state="loading">Signing out…</Status>}
    {view.state === 'pending' && <Status state="pending">Sign-out is unconfirmed. Reconnect and try again.</Status>}
    {view.state === 'error' && (view.visitUnavailable
      ? <Status state="denied">Entry and visitor services are unavailable. Your visit may have ended. Ask pilot reception for help.</Status>
      : <Status state="error">We couldn’t verify this workspace. Please try again.</Status>)}
    <div className="rmz-actions">
      {view.state === 'locked' && <a href={'/' + portal}>Sign in</a>}
      {view.state === 'pending' && <Action onClick={view.retry}>Retry sign-out</Action>}
      {view.state === 'error' && <Action onClick={view.retry}>Try again</Action>}
      {view.state !== 'pending' && view.state !== 'ending' && <a href="/">All portals</a>}
    </div>
  </PortalShell>;
}

export function PilotBoundary(props: Props) {
  return <Boundary key={props.portal} {...props} />;
}
