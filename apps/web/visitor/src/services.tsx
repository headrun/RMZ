import type { Input, Output } from '@rmz/contracts';
import { Action, Card, CardGrid, Detail, Field, ItemList, Status } from '@rmz/web-ui';
import { useEffect, useRef, useState, type ReactNode } from 'react';

export const money = (paise: number) => new Intl.NumberFormat('en-IN', {
  style: 'currency', currency: 'INR', minimumFractionDigits: 0, maximumFractionDigits: 2,
}).format(paise / 100);

export function Directions({ route }: { route: Output<'getIndoorRoute'> }) {
  return <Card title="Step-free directions" description="Start at the landmark below. No location permission needed.">
    <ol className="visit-steps">
      {route.steps.map(({ location, instruction }, index) =>
        <li key={index}><strong>{location.label}</strong><p>{instruction}</p></li>)}
    </ol>
  </Card>;
}

export function Privacy({ choices, save, busy }: {
  choices: Output<'getConsentChoices'>['choices']; save: (input: Input<'setConsentChoice'>) => void; busy?: boolean;
}) {
  return <Card title="Privacy choices" description="You can change these choices independently.">
    {!choices.length && <Status state="empty">No optional choices are available.</Status>}
    <ItemList>{choices.map(choice => {
      const accepted = choice.decision === 'ACCEPTED';
      const label = accepted ? 'Withdraw' : 'Allow';
      return <div key={choice.purposeId} className="visit-row">
        <div><strong>{choice.title}</strong><p>{choice.text}</p><small>{{
          ACCEPTED: 'Allowed', WITHDRAWN: 'Withdrawn', DECLINED: 'Declined', UNANSWERED: 'No choice yet',
        }[choice.decision]}</small></div>
        <Action tone="secondary" disabled={busy} aria-label={`${label} ${choice.title}`}
          onClick={() => save({ id: choice.purposeId, expectedVersion: choice.version,
            noticeVersion: choice.noticeVersion, decision: accepted ? 'WITHDRAWN' : 'ACCEPTED' })}>{label}</Action>
      </div>;
    })}</ItemList>
  </Card>;
}

export function Help({ state, contact, update, children, busy }: {
  state?: Output<'createIncident'>['state']; contact: ReactNode; children?: ReactNode;
  update?: (landmark: string) => void; busy?: boolean;
}) {
  return <Card title="Emergency assistance">
    <Status state={state === 'OPEN' || !state ? 'pending' : 'success'}>{state ? {
      OPEN: 'Request recorded. Waiting for a responder to acknowledge.',
      ACKNOWLEDGED: 'A responder has acknowledged your request.',
      ON_SCENE: 'A responder has arrived.', CLOSED: 'The response has ended.',
    }[state] : 'Response unconfirmed. Contact campus security now.'}</Status>
    {contact}
    {update && state !== 'CLOSED' && <form className="visit-flow" onSubmit={event => {
      event.preventDefault();
      const landmark = new FormData(event.currentTarget).get('landmark')?.toString().trim();
      if (landmark) update(landmark);
    }}>
      <Field label="Floor or nearby landmark" name="landmark" maxLength={160} required pattern=".*\S.*" autoComplete="off" />
      <Action type="submit" busy={busy}>Share landmark</Action>
    </form>}
    {children}
  </Card>;
}

export function LostItem({ location, picker, report, busy, disabled }: {
  location?: string; disabled?: boolean; picker?: ReactNode; report: (category: string, description: string, locationId?: string) => void; busy?: boolean;
}) {
  return <Card title="Report a lost item" description={location ? `Last seen at ${location}. For other locations, ask reception.` : undefined}>
    <form className="visit-flow" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const category = fields.get('category')?.toString().trim();
      const description = fields.get('description')?.toString().trim();
      if (category && description) report(category, description, fields.get('locationId')?.toString());
    }}>
      {picker}
      <Field label="Item type" name="category" required pattern=".*\S.*" maxLength={120} autoComplete="off" />
      <Field label="Description" name="description" required pattern=".*\S.*" maxLength={1000}
        hint="Leave out contact details and identification numbers." autoComplete="off" />
      <Action type="submit" busy={busy} disabled={disabled}>Send report</Action>
    </form>
  </Card>;
}

type ParkingRecord = Output<'getParkingSession'>;
export function Parking({ record, retrieve, children, limited }: {
  record: ParkingRecord; retrieve?: (request: Input<'requestValetReturn'>) => void;
  children?: ReactNode; limited?: boolean;
}) {
  const { service, settlement } = record;
  const exit = { PARKED: 'Parked', EXIT_REQUESTED: 'Exit requested', EXIT_AUTHORISED: 'Release authorised', EXITED: 'Exited' };
  return <Card title={service.mode === 'VALET' ? 'Valet parking' : 'Parking'}>
    <Detail items={[
      { label: 'Bay', value: `${record.level} · ${record.bayId}` },
      { label: 'Vehicle', value: exit[record.state] },
      { label: 'Payer', value: { HOST: 'Host company', VISITOR: 'You', EMPLOYEE: 'Employee' }[record.payer] },
      { label: 'Fee', value: settlement.state === 'UNPRICED' ? 'Calculated at exit' : money(settlement.feePaise) },
    ]} />
    {service.mode === 'VALET' && !limited && <>
      {service.custody.state === 'PARKED' && !limited && retrieve &&
        <Action onClick={() => retrieve({ id: record.id, expectedVersion: record.version })}>Request vehicle return</Action>}
      {service.custody.state === 'REQUESTED' &&
        <Status state={service.custody.readyAt ? 'success' : 'pending'}>
          {service.custody.readyAt ? 'Your vehicle is ready for collection.' :
            'Return requested. Wait for the attendant to confirm your vehicle is ready.'} Give the valet your PIN when you collect the vehicle.
        </Status>}
      {service.custody.state === 'RETURNED' && <Status state="success">Vehicle returned.</Status>}
    </>}
    {settlement.state === 'SETTLED' && <Status state="success">Settled · Receipt {settlement.receiptId}</Status>}
    {settlement.state === 'PENDING' && <Status state="pending">Payment pending. Check the original payment before trying again.</Status>}
    {['ESCALATED', 'REVIEW', 'REVERSED'].includes(settlement.state) &&
      <Status state="conflict">Finance is reviewing this balance. Ask reception for help.</Status>}
    {record.payer === 'HOST' && <p>Your host manages the parking charge.</p>}
    {children}
  </Card>;
}

type Menu = Output<'getOutletMenu'>;
type Quote = Output<'quoteFoodCart'>;

export function MenuCard({ menu, onQuote, busy, children }: {
  menu: Menu; onQuote: (input: Input<'quoteFoodCart'>) => void; busy?: boolean; children?: ReactNode;
}) {
  const [quantities, set] = useState<Record<string, number>>({});
  const lines = menu.items.flatMap(({ sku, stock }) => {
    const quantity = Math.min(quantities[sku] || 0, stock);
    return quantity > 0 ? [{ sku, quantity }] : [];
  });
  const total = menu.items.reduce((sum, item) =>
    sum + Math.min(quantities[item.sku] || 0, item.stock) * item.pricePaise, 0);
  return <CardGrid>
    <Card title="Pickup menu" description="Order and pay here. Collect at the outlet.">
      {!menu.items.length && <Status state="empty">The outlet has no items available. Check again later.</Status>}
      <ItemList>{menu.items.map(({ sku, name, pricePaise, stock }) => {
        const quantity = Math.min(quantities[sku] || 0, stock);
        return <div className="visit-row" key={sku}>
          <div><strong>{name}</strong><p>{money(pricePaise)}</p></div>
          {stock ? <div className="visit-controls">
            <Action tone="secondary" aria-label={`Remove one ${name}`} disabled={busy || quantity === 0}
              onClick={() => set({ ...quantities, [sku]: quantity - 1 })}>−</Action>
            <output aria-label={`${name} quantity`}>{quantity}</output>
            <Action tone="secondary" aria-label={`Add one ${name}`} disabled={busy || quantity >= Math.min(stock, 99)}
              onClick={() => set({ ...quantities, [sku]: quantity + 1 })}>+</Action>
          </div> : <small>Sold out</small>}
        </div>;
      })}</ItemList>
    </Card>
    <Card title="Your basket">
      {!lines.length && <Status state="empty">Add an item to review your order.</Status>}
      <div className="visit-row visit-total" aria-live="polite">Estimated total <strong>{money(total)}</strong></div>
      <Action busy={busy} disabled={!lines.length || lines.length > 50}
        onClick={() => onQuote({ id: menu.outletId, expectedVersion: menu.version, lines })}>Review pickup</Action>
      {children}
    </Card>
  </CardGrid>;
}

export function Review({ menu, quote, submit, edit, busy }: {
  menu: Menu; quote: Quote; submit: (input: Input<'placeFoodOrder'>) => void; edit: () => void; busy?: boolean;
}) {
  return <Card title="Review pickup" description="Check current prices before you place your order. Payment follows on this page.">
    <Detail items={quote.lines.map(({ sku, quantity, pricePaise }) => ({
      label: `${quantity} × ${menu.items.find(item => item.sku === sku)?.name ?? 'Menu item'}`,
      value: money(pricePaise * quantity),
    }))} />
    <div role="status" className="visit-total visit-row">Updated total <strong>{money(quote.grossPaise)}</strong></div>
    <div className="visit-controls">
      <Action busy={busy} onClick={() => submit({ cartId: quote.cartId, expectedVersion: quote.version,
        fulfilment: { mode: 'PICKUP' } })}>Place pickup order</Action>
      <Action tone="secondary" disabled={busy} onClick={edit}>Edit basket</Action>
    </div>
  </Card>;
}

export function Pay({ amount, methods, onPay, busy }: {
  amount: number; methods: Output<'getPaymentMethods'>['methods'];
  onPay: (method: Input<'startPaymentAttempt'>['method']) => void; busy?: boolean;
}) {
  return <div className="visit-flow">
    <div className="visit-row visit-total">Amount due <strong>{money(amount)}</strong></div>
    <div className="visit-controls">
      {methods.map(({ method }) => <Action key={method} disabled={busy} onClick={() => onPay(method)}>
        Pay by {{ UPI: 'UPI', CARD: 'card', MEAL_CARD: 'meal card', FASTAG: 'FASTag', HOST_BILLING: 'host billing' }[method]}
      </Action>)}
      {!methods.length && <Status state="empty">No supported methods are available. Ask reception for help.</Status>}
    </div>
  </div>;
}

type Order = Output<'getFoodOrder'>;
export function OrderStatus({ order, children, pilot }: { order: Order; children?: ReactNode; pilot?: boolean }) {
  const { status } = order;
  const card = useRef<HTMLElement>(null);
  useEffect(() => { card.current?.focus(); }, []);
  return <Card ref={card} tabIndex={-1} title="Your pickup" description={`Order total · ${money(order.grossPaise)}`}>
    <Status state={status === 'READY' || status === 'COLLECTED' ? 'success' : 'default'}>
      {order.reviewOpen ? 'Under review. Ask the outlet to check your original order before paying again.' : {
        AWAITING_FUNDING: 'Order placed. Preparation starts after payment and outlet confirmation.',
        POS_PENDING: 'Waiting for the outlet to confirm. Please don’t pay again.',
        ACCEPTED: 'The outlet accepted your order.',
        PREPARING: 'The outlet is preparing your order.',
        READY: pilot ? 'Ready for pickup. The pilot sends no SMS or WhatsApp. Ask the outlet for help if your code is unavailable.' :
          'Ready for pickup. Show the expiring code sent by SMS or WhatsApp. If it hasn’t arrived, ask the outlet to check your order.',
        COLLECTED: 'Collected. The pickup code has expired.',
        DELIVERED: 'Delivered.',
        REJECTED: 'The outlet declined this order. Check the reversal with support.',
        CANCELLED: 'This order was cancelled.', EXPIRED: 'This order expired.',
      }[status]}
    </Status>
    {children}
  </Card>;
}
