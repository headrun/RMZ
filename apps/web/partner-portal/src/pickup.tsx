'use client';

import { ApiError } from '@rmz/api-clients';
import { operations, type Output } from '@rmz/contracts';
import { useRedeemFoodPickup } from '@rmz/query-hooks';
import { Action, Field, Status } from '@rmz/web-ui';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Run } from './connected';

type Order = Output<'listOutletOrders'>['items'][number];

export function Pickup({ order, run, collected }: {
  order: Order; run: Run; collected: (receipt: Output<'redeemFoodPickup'>) => void;
}) {
  const redeem = useRedeemFoodPickup();
  const [open, expand] = useState(false);
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const pending = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (open && !busy) field.current?.focus();
  }, [open, busy]);
  return <div className="partner-counter">
    <Action tone="secondary" ref={trigger} aria-expanded={open} disabled={busy}
      aria-label={(open ? 'Cancel pickup for ' : 'Verify pickup for ') + order.orderId}
      onClick={() => { expand(!open); report(''); if (open) trigger.current?.focus(); }}>
      {open ? 'Cancel' : 'Verify pickup'}
    </Action>
    {open && <form className="partner-form" autoComplete="off" onSubmit={async event => {
      event.preventDefault();
      if (pending.current || !field.current) return;
      const input = operations.redeemFoodPickup.input.safeParse({
        id: order.orderId, expectedVersion: order.version, code: field.current.value,
      });
      field.current.value = '';
      if (!input.success) {
        report('Enter the six digits shown on the customer’s pickup screen.');
        field.current.focus();
        return;
      }
      pending.current = true;
      wait(true);
      report('');
      try {
        const receipt = await run('redeemFoodPickup', input.data, redeem.mutateAsync,
          result => result.orderId === order.orderId && result.version > order.version && result.status === 'COLLECTED');
        collected(receipt);
      } catch (reason) {
        report('Keep the order at the counter. ' + (reason instanceof ApiError
          ? reason.code === 'FORBIDDEN' ? 'Check the order and current code with the customer.' :
            reason.message + ' Reference ' + reason.correlationId
          : 'Ask the outlet lead to check the original submission.'));
      } finally {
        pending.current = false;
        wait(false);
      }
    }}>
      <Field label={'Pickup code for ' + order.orderId} name="pickupCode" ref={field}
        hint="Enter the six digits from the customer. Wait for confirmation before handover."
        type="password" autoComplete="off" inputMode="numeric" required pattern="[0-9]{6}" maxLength={6} disabled={busy} />
      <Action type="submit" busy={busy}>Confirm pickup</Action>
      {error && <Status state="error">{error}</Status>}
    </form>}
  </div>;
}
