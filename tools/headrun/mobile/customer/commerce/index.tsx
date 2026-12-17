import type { QuerySession } from '@rmz/query-hooks';
import { useState, useSyncExternalStore } from 'react';
import { ActiveContext, NavigationContext, OpenContext, type Navigation, type Open } from './presentation';
import { OutletContext } from './tracking';
import type { PanelProps } from './shared';
import { Community, Retail } from './community';
import { Food } from './food';
import { Bookings, Events } from './reservations';

const panels = { room: Bookings, order: Food, events: Events, retail: Retail, community: Community };
type Props = PanelProps & { panel: keyof typeof panels; close: () => void; onPage?: Navigation; open?: Open; active?: boolean; outletObserver?: QuerySession };

export default function Commerce({ employee, panel, recordId, onPage, open, active = true, outletObserver }: Props) {
  const [session, bind] = useState({ employee, generation: 0 });
  const { signal } = employee;
  const locked = useSyncExternalStore(notify => {
    signal.addEventListener('abort', notify);
    return () => signal.removeEventListener('abort', notify);
  }, () => signal.aborted, () => true);
  if (session.employee !== employee) {
    bind({ employee, generation: session.generation + 1 });
    return null;
  }
  const Panel = panels[panel];
  return locked ? null :
    <NavigationContext.Provider value={onPage}>
      <OpenContext.Provider value={open}>
        <ActiveContext.Provider value={active}>
          <OutletContext.Provider value={outletObserver}>
            <Panel key={session.generation + '/' + panel + '/' + (recordId ?? '')} employee={employee} recordId={recordId} />
          </OutletContext.Provider>
        </ActiveContext.Provider>
      </OpenContext.Provider>
    </NavigationContext.Provider>;
}
