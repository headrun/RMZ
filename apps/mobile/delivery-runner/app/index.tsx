import { useContext } from 'react';
import { RunnerDuty } from '../src/binding';
import { RunnerScreen } from '../src/RunnerScreen';
import { Notice } from '../src/ui';

export default function DeliveryRoute() {
  const duty = useContext(RunnerDuty);
  return duty?.isCurrent() ? <RunnerScreen duty={duty} /> : <Notice>Delivery shift locked</Notice>;
}
