import { ApiError } from '@rmz/api-clients';
import { operations, type Output } from '@rmz/contracts';
import { PendingAction, type Employee, type Pending } from '@rmz/employee-journeys';
import { SpecularButton } from '@rmz/mobile-design-system';
import { CircleHelp, Clock3, CreditCard } from 'lucide-react-native';
import { useCallback, useContext, useState } from 'react';
import { View } from 'react-native';
import { Choice, Glyph, Ledger, Link, OpenContext, Status } from '../commerce/presentation';
import { price, Read, useAction, useExpired, when } from '../commerce/shared';
import { Body, Heading, Note, Stack } from '../ui';
import {
  Breakdown, Evaluation, HoldStatus, Identifier, methods, names, PaymentEvents, Scoped, statusLabel,
  type Intent, type Method, type Payer, type Source, type Voucher,
} from './shared';

type Props = {
  employee: Employee;
  sourceType: Payer;
  sourceId: string;
  obligationId?: string;
  grossPaise?: number;
  onDone: () => void;
  onHelp?: () => void;
};
type Target = Omit<Props, 'sourceId' | 'onDone' | 'onHelp'> & { sourceId?: string };
type Request = { id: string; version: number } | { pending: Pending };
type Submit = (command: () => Promise<Intent>) => void;

const denied = () => new ApiError('FORBIDDEN', 'local');
const back = {
  FOOD: 'Back to order', BOOKING: 'Back to booking', EVENT: 'Back to registration',
  PARKING: 'Back to parking', EV: 'Back to charging',
};

export function Checkout({ onDone, onHelp, ...target }: Props) {
  const { employee, sourceId, sourceType, obligationId } = target;
  const open = useContext(OpenContext);
  const help = onHelp ?? (open && (() => open('help')));
  return (
    <Scoped employee={employee}>
      <Stack>
        <Payment key={[sourceType, sourceId, obligationId].join('/')} {...target} />
        {help && <Link label="Get help" icon={CircleHelp} press={employee.guard(help)} />}
        <Link label={back[sourceType]} press={employee.guard(onDone)} />
      </Stack>
    </Scoped>
  );
}

type NewSource = Source & { sourceType: Exclude<Payer, 'PARKING'> };
type State =
  | { kind: 'unresolved'; review: boolean }
  | { kind: 'intent'; intent: Intent; checkedAt: string }
  | { kind: 'new'; source: NewSource };

// Status reads never start a new attempt. A lost mutation reply has its own
// recovery path and cannot fall through to a fresh checkout when not found.
async function resolve(target: Target, request?: Request): Promise<State> {
  const { employee, sourceType, sourceId, obligationId } = target;
  const { checkout } = employee;
  let intent: Intent;
  if (request && 'pending' in request) {
    const result = await employee.recover(request.pending);
    const verified = operations.getPaymentIntent.output.safeParse(result);
    if (!verified.success) return { kind: 'unresolved', review: 'status' in result && result.status === 'REVIEW' };
    intent = verified.data;
  } else {
    // S04 allocates the EV reference before a payment exists. Only parking
    // starts with an already opened, recoverable obligation.
    const id = request?.id ?? (sourceType === 'EV' && sourceId ? undefined : obligationId);
    if (id) {
      intent = sourceId ? await checkout.payment({ sourceType, sourceId }, id) : await checkout.status(id, sourceType);
    } else {
      if (!sourceId || sourceType === 'PARKING') throw denied();
      const previous = await checkout.find({ sourceType, sourceId });
      if (!previous) return { kind: 'new', source: { sourceType, sourceId } };
      intent = previous;
    }
  }
  if (intent.sourceType !== sourceType || (sourceId && intent.sourceId !== sourceId) ||
    (obligationId && intent.obligationId !== obligationId)) throw denied();
  if (request && 'version' in request && intent.version < request.version) {
    throw new ApiError('VERSION_CONFLICT', 'local');
  }
  return { kind: 'intent', intent, checkedAt: new Date().toISOString() };
}

export function Payment({ employee, sourceType, sourceId, obligationId, grossPaise }: Target) {
  const [request, setRequest] = useState<Request>();
  const [lookup, setLookup] = useState(false);
  const load = useCallback(() => resolve({ employee, sourceType, sourceId, obligationId }, request),
    [employee, sourceType, sourceId, obligationId, request]);
  function next(result: Intent | PendingAction) {
    setLookup(false);
    setRequest(result instanceof PendingAction ? { pending: result.reference } :
      { id: result.obligationId, version: result.version });
  }
  return (
    <Stack>
      <Evaluation />
      {request && 'pending' in request && !lookup ? (
        <Stack>
          <Heading>Confirmation pending</Heading>
          <Body>The reply was interrupted. Check the original request before doing anything else.</Body>
          <SpecularButton label="Check status" onPress={() => setLookup(true)} />
        </Stack>
      ) : (
        <Read key={request && ('pending' in request ? request.pending.operationId : request.id + '/' + request.version)}
          employee={employee} read={load}>
          {(result, refresh) => result.kind === 'unresolved' ? (
            <Stack>
              <Status>{result.review ? 'Campus review needed' : 'Checking payment'}</Status>
              <Body>There’s no final result yet. Please don’t pay again. Check Activity or contact the help desk.</Body>
              <SpecularButton label="Check status" onPress={refresh} />
            </Stack>
          ) : (
            <Action employee={employee} next={next} state={result} grossPaise={grossPaise}
              refresh={request && 'pending' in request && result.kind === 'intent' ? () => next(result.intent) : refresh} />
          )}
        </Read>
      )}
    </Stack>
  );
}

function Action({ employee, next, refresh, state, grossPaise }: {
  employee: Employee; next: (result: Intent | PendingAction) => void; refresh: () => void;
  state: Exclude<State, { kind: 'unresolved' }>; grossPaise?: number;
}) {
  const action = useAction(employee);
  const submit: Submit = command => action.run(async () => {
    try { return await command(); }
    catch (error) {
      if (error instanceof PendingAction) return error;
      throw error;
    }
  }, next);
  if (action.blocked) return (
    <Stack>
      {action.notice}
      {!action.sending && !action.denied && <SpecularButton label="Check status" onPress={refresh} />}
    </Stack>
  );
  if (state.kind === 'new') {
    return <Prepare employee={employee} source={state.source} grossPaise={grossPaise} submit={submit} />;
  }
  const { intent, checkedAt } = state;
  const canPay = intent.status === 'OPEN' && intent.cashDuePaise > 0 &&
    (!intent.latestAttempt || ['DECLINED', 'FAILED'].includes(intent.latestAttempt.status));
  return canPay ? <Choose employee={employee} intent={intent} submit={submit} refresh={refresh} /> :
    <Summary employee={employee} intent={intent} checkedAt={checkedAt} refresh={refresh} />;
}

function Prepare({ employee, source, grossPaise, submit }: {
  employee: Employee; source: NewSource; grossPaise?: number; submit: Submit;
}) {
  const read = useCallback(async () => {
    const benefits = await employee.checkout.benefits({ ...source, limit: 100 });
    const rate = source.sourceType === 'FOOD' && benefits.availablePoints > 0 ?
      (await employee.checkout.history({ limit: 1 }, 'FOOD')).rewards?.paisePerPoint : undefined;
    return { benefits, rate };
  }, [employee, source]);
  if (source.sourceType === 'EVENT' || source.sourceType === 'EV') {
    return (
      <Stack>
        {grossPaise !== undefined && <Ledger title={names[source.sourceType]} value={price(grossPaise)} strong />}
        <SpecularButton label="Review payment" onPress={() => submit(() => employee.checkout.open(source))} />
      </Stack>
    );
  }
  return (
    <Read employee={employee} read={read}>
      {({ benefits, rate }, refresh) => (
        <Apply benefits={benefits} rate={rate} grossPaise={grossPaise} source={source} refresh={refresh}
          confirm={(voucherId, pointsToSpend) => submit(() => employee.checkout.open({
            ...source, ...(voucherId && { voucherId }), ...(pointsToSpend && { pointsToSpend }),
          }))} />
      )}
    </Read>
  );
}

export function voucherName({ benefit }: Voucher) {
  return benefit.kind === 'FREE_USE' ? 'Free use' : benefit.basisPoints / 100 + '% off';
}

const voucherDate = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
});
export const validUntil = (item: Voucher) => voucherDate.format(new Date(item.expiresAt)) + ' IST';

// This is only a display estimate. The service rechecks eligibility, reserves
// benefits and supplies the authoritative amount before any method can be used.
function Apply({ source, grossPaise, rate, benefits, confirm, refresh }: {
  source: Source; grossPaise?: number; rate?: number; benefits: Output<'getPaymentBenefits'>;
  confirm: (voucherId: string | undefined, points: number) => void; refresh: () => void;
}) {
  const [voucher, select] = useState<Voucher>();
  const [redeem, toggle] = useState(false);
  const expired = useExpired(voucher?.expiresAt);
  const gross = grossPaise ?? 0;
  const benefit = voucher?.benefit;
  const saving = !benefit ? 0 : benefit.kind === 'FREE_USE' ? gross :
    Math.floor(gross / 10000) * benefit.basisPoints + Math.floor(gross % 10000 * benefit.basisPoints / 10000);
  const available = rate && rate > 0 ? Math.min(benefits.availablePoints, Math.floor((gross - saving) / rate)) : 0;
  const points = redeem ? available : 0;
  const value = points * (rate ?? 0);
  const due = gross - saving - value;
  function change(next?: Voucher) { select(next); toggle(false); }
  return (
    <Stack>
      {grossPaise !== undefined && <Ledger title={names[source.sourceType]} value={price(gross)} />}
      {benefits.vouchers.length > 0 ? (
        <View>
          <Heading>Apply a voucher</Heading>
          <Choice label="No voucher" active={!voucher} select={() => change()} />
          {benefits.vouchers.map(item => (
            <Choice key={item.voucherId} active={item.voucherId === voucher?.voucherId}
              label={voucherName(item) + ' · ' + item.remainingUses + ' left · ' + item.voucherId.slice(-6)} select={() => change(item)} />
          ))}
          {voucher && <Note>Valid until {validUntil(voucher)}</Note>}
        </View>
      ) : <Note>No eligible vouchers for this purchase.</Note>}
      {available > 0 && rate !== undefined && (
        <View>
          <Heading>Use points</Heading>
          <Note>{benefits.availablePoints} available · {price(rate)} per point</Note>
          <Choice label="Save my points" active={!redeem} select={() => toggle(false)} />
          <Choice label={'Use ' + available + ' points'} active={redeem} select={() => toggle(true)} />
        </View>
      )}
      {grossPaise !== undefined && (
        <View accessibilityLiveRegion="polite">
          {saving > 0 && <Ledger title="Voucher" value={'−' + price(saving)} />}
          {points > 0 && <Ledger title="Points" value={'−' + price(value)} />}
          <Ledger title="Estimated total" strong value={price(due)} />
        </View>
      )}
      {expired ? (
        <Stack>
          <Body>This voucher expired. Check which benefits are still available.</Body>
          <SpecularButton label="Refresh benefits" onPress={refresh} />
        </Stack>
      ) : (
        <Stack>
          <Note>Continuing locks your benefit choices. If they cover the full amount, this confirms a zero-cost checkout.</Note>
          <SpecularButton label={grossPaise !== undefined && due === 0 ? 'Confirm free checkout' : 'Review payment'}
            onPress={() => confirm(voucher?.voucherId, points)} />
        </Stack>
      )}
    </Stack>
  );
}

function Choose({ employee, intent, submit, refresh }: {
  employee: Employee; intent: Intent; submit: Submit; refresh: () => void;
}) {
  const { sourceType, sourceId, obligationId, version } = intent;
  const read = useCallback(async () => {
    const current = await employee.checkout.review({ sourceType, sourceId }, obligationId);
    if (current.intent.version < version) throw new ApiError('VERSION_CONFLICT', 'local');
    return current;
  }, [employee, sourceType, sourceId, obligationId, version]);
  const [selected, select] = useState<Method>();
  return (
    <Stack>
      <Read employee={employee} read={read}>
        {({ intent: verified, methods: options }) => {
          const last = verified.latestAttempt;
          const eligible = options.filter(entry => entry.method !== last?.method);
          const choice = eligible.find(entry => entry.method === selected);
          return (
            <Stack>
              {last && (
                <Stack>
                  <Glyph icon={CreditCard} size={36} />
                  <Heading>{statusLabel(verified)}</Heading>
                  <Body>This attempt didn’t go through. Use a different method for the same payment.</Body>
                </Stack>
              )}
              <Breakdown item={verified} />
              <View>
                <Heading>{last ? 'Choose another method' : 'Pay with'}</Heading>
                {eligible.map(({ method }) => (
                  <Choice key={method} label={methods[method]} active={method === choice?.method}
                    select={() => select(method)} />
                ))}
              </View>
              {choice?.method === 'MEAL_CARD' && <Note>If the meal card is declined, choose another method for this payment.</Note>}
              {choice?.method === 'UPI' && <Note>The simulated UPI result takes a few seconds. Check the status after paying.</Note>}
              {eligible.length ? (
                <SpecularButton label={'Simulate payment · ' + price(verified.cashDuePaise)} disabled={!choice}
                  onPress={() => choice && submit(() => employee.checkout.pay({ sourceType, sourceId }, {
                    id: obligationId, expectedVersion: verified.version, method: choice.method,
                  }))} />
              ) : <Note>No other method is available. Contact the campus help desk.</Note>}
            </Stack>
          );
        }}
      </Read>
      <Link label="Check status" press={refresh} />
    </Stack>
  );
}

function Summary({ employee, intent, checkedAt, refresh }: {
  employee: Employee; intent: Intent; checkedAt: string; refresh: () => void;
}) {
  const paid = intent.status === 'COMMITTED' || intent.status === 'CONFIRMED';
  const pending = intent.status === 'PENDING' || intent.status === 'OPEN' || intent.status === 'REVIEW' ||
    intent.latestAttempt?.status === 'PENDING' || intent.latestAttempt?.status === 'RESERVED';
  return (
    <Stack>
      {pending && <Glyph icon={Clock3} size={40} />}
      <Status positive={paid}>{statusLabel(intent)}</Status>
      {pending && <Body>Please don’t pay again. Check the original payment here or in Payments &amp; refunds.</Body>}
      {paid && <Body>Check the {names[intent.sourceType].toLowerCase()} for its latest status.</Body>}
      <Breakdown item={intent} />
      <HoldStatus employee={employee} intent={intent} />
      <PaymentEvents employee={employee} intent={intent} />
      {intent.receiptId && (paid || ['REVERSING', 'REVERSED', 'PARTIALLY_REVERSED'].includes(intent.status)) &&
        <Identifier label={paid ? 'Payment receipt' : 'Original receipt'} id={intent.receiptId} />}
      <Identifier label="Payment reference" id={intent.obligationId} />
      <Note>Last checked · {when(checkedAt)}</Note>
      <SpecularButton label="Check status" tone={pending ? 'primary' : 'secondary'} onPress={refresh} />
    </Stack>
  );
}
