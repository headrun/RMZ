import type { Employee } from '@rmz/employee-journeys';
import type { QuerySession } from '@rmz/query-hooks';
import { useState } from 'react';
import { Service, type PageHeader } from './controls';
import { Parking } from './parking';
import { Parcels } from './parcels';
import { Visitors, type OpenDirections } from './visitors';
import { Directions, Help, Lost, Repairs, Shuttles } from './workplace';

const panels = {
  parking: Parking, invite: Visitors, parcels: Parcels, repairs: Repairs,
  help: Help, directions: Directions, shuttles: Shuttles, lost: Lost,
};

export default function Services({ employee, panel, close, onPage, recordId, open, active, mobilityObserver, towerObserver }: {
  employee: Employee; panel: keyof typeof panels; close: () => void; onPage?: PageHeader; recordId?: string;
  open?: OpenDirections; active?: boolean; mobilityObserver?: QuerySession; towerObserver?: QuerySession;
}) {
  const [session, setSession] = useState({ employee, generation: 0 });
  if (session.employee !== employee) {
    setSession({ employee, generation: session.generation + 1 });
    return null;
  }
  const Panel = panels[panel];
  return (
    <Service key={[panel, session.generation, recordId].join('/')} employee={employee} close={close} onPage={onPage}
      active={active} towerObserver={towerObserver}>
      <Panel recordId={recordId} close={close} open={open} mobilityObserver={mobilityObserver} />
    </Service>
  );
}
