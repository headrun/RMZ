import type { Employee } from '@rmz/employee-journeys';
import { Checkout } from '../finance/checkout';
import { Stack } from '../ui';
import { Step } from './presentation';

// Returning from payment always re-reads the source. A payment response alone
// cannot confirm an order, reserve a place or issue a ticket.
export function Payment({ employee, sourceId, sourceType, grossPaise, refresh }: {
  employee: Employee; sourceType: 'BOOKING' | 'EVENT' | 'FOOD'; sourceId: string; grossPaise: number; refresh: () => void;
}) {
  return (
    <Stack>
      <Step title="Payment" back={refresh} />
      <Checkout employee={employee} sourceType={sourceType} sourceId={sourceId} grossPaise={grossPaise} onDone={refresh} />
    </Stack>
  );
}
