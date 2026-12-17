import { operations } from '@rmz/contracts';
import { createRoot } from 'react-dom/client';
import { PilotBoundary } from '../boundary';
import { openPilotSession, recoveryKey, type PilotSession } from '../index';

async function open(portal = 'partner', index = 0) {
  const session = await openPilotSession(portal);
  const actor = session.authorities[index];
  const api = session.createClient(actor);
  const journal = await session.journal(actor, api);
  return { session, journal, api };
}

async function scan(operation: 'redeemFoodPickup' | 'validateEventTicket') {
  const { journal, api, session } = await open('partner', operation === 'redeemFoodPickup' ? 0 : 1);
  const port = await journal.partner();
  const id = crypto.randomUUID();
  await port.reserve({ operation, id });
  try {
    await api.call(operation, operations[operation].example.input, { idempotencyKey: id });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'UNKNOWN_OUTCOME') return id;
    throw error;
  } finally {
    session.close();
  }
  throw new Error('The simulated interruption was missed');
}

function mount(portal: 'partner' | 'visitor' | 'tenant' = 'partner') {
  createRoot(document.getElementById('root')!).render(
    <PilotBoundary portal={portal}>
      {session => {
        window.mountedSession = session;
        const grant = session.visitor?.state ?? session.outstandingVisitor?.[0].kind;
        return <label>Private form<input defaultValue={grant ?? session.sessionId} /></label>;
      }}
    </PilotBoundary>,
  );
}

declare global {
  interface Window {
    openPilot: typeof open;
    scan: typeof scan;
    recoveryKey: typeof recoveryKey;
    mountedSession: PilotSession;
    mountPilot: typeof mount;
  }
}
Object.assign(window, { openPilot: open, recoveryKey, mountPilot: mount, scan });
