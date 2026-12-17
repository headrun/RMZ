import { useEffect, useState } from 'react';
import { useCampus } from './store';

export function schedulePickup(readyAt: number, syncOrder: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    const delay = readyAt - Date.now();
    if (delay <= 0) syncOrder();
    else timer = setTimeout(schedule, delay);
  }
  schedule();
  return () => clearTimeout(timer);
}

// Mount once at the app root. No ticking global state or idle polling. A delayed
// callback after backgrounding checks the deadline against the current time.
export function useCampusClock() {
  const order = useCampus((s) => s.order);
  const syncOrder = useCampus((s) => s.syncOrder);
  useEffect(() => {
    if (order?.status !== 'preparing') return;
    return schedulePickup(order.readyAt, syncOrder);
  }, [order, syncOrder]);
}

// Only components displaying a live clock or pass need a ticking subscription.
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const period = Math.max(500, intervalMs);
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      const time = Date.now();
      timer = setTimeout(() => {
        setNow(Date.now());
        schedule();
      }, period - (time % period));
    }
    schedule();
    return () => clearTimeout(timer);
  }, [intervalMs]);
  return now;
}
