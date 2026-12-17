import { randomUUID } from 'node:crypto';
import type { ReactNode } from 'react';
import { CustomerScope } from '../Scope';

/** Scope for panel tests mounted without the complete authenticated shell. */
export function TestScope({ children }: { children: ReactNode }) {
  return (
    <CustomerScope value={{ newId: randomUUID, resources: {
      employment: 'employment-headrun', campus: 'headrun-pilot', tower: 'tower-a', desk: 'desk-a',
      outlet: 'outlet-a', gate: 'gate-a', parking: 'parking-a',
    } }}>
      {children}
    </CustomerScope>
  );
}
