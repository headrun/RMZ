import type { Input } from '@rmz/contracts';
import { Action, Card, Field } from '@rmz/web-ui';
import { permitted, type Props } from './binding';
import { label, type Submit } from './model';
import { formValues } from './forms';

// These are scoped operation receipts, never a principal-wide audit log.
// The opaque reference stays in the submitted form only and is not replayed.
export function Receipts({ binding, submit }: Props & { submit: Submit }) {
  const { role, session } = binding;
  const lookups = new Map<string, (id: string) => Promise<string>>();
  if (role === 'site-admin' && permitted(binding, 'getIdentityOperation')) {
    lookups.set('Access and approvals', async id => {
      const row = await session.read('getIdentityOperation', { id });
      if (row.operationId !== id) throw new Error('UNVERIFIED');
      return label(row.state) + (row.resultRef ? ' · ' + row.resultRef : '');
    });
  }
  if (['site-admin', 'supervisor'].includes(role) && permitted(binding, 'getAccessOperationStatus')) {
    lookups.set('Safety', async id => {
      const row = await session.read('getAccessOperationStatus', { id });
      if (row.operationId !== id) throw new Error('UNVERIFIED');
      return label(row.status) + (row.resultId ? ' · ' + row.resultId : '');
    });
  }
  if (role === 'finance' && permitted(binding, 'getFinanceOperation')) {
    lookups.set('Finance', async id => {
      const row = await session.read('getFinanceOperation', { id });
      return label(row.status) + (row.resultId ? ' · ' + row.resultId : '');
    });
  }
  if (role === 'reception' && permitted(binding, 'getVisitorOperationStatus')) {
    lookups.set('Visitors and parcels', async id => {
      const { outcome } = await session.read('getVisitorOperationStatus', { id });
      return label(outcome.state) + (outcome.state === 'COMMITTED' ? ' · ' + outcome.resultId : '');
    });
  }
  if (['site-admin', 'reception', 'lobby-manager'].includes(role) && permitted(binding, 'getWorkplaceOperation')) {
    lookups.set('Workplace', async id => {
      const { result } = await session.read('getWorkplaceOperation', { id });
      return label(result.state) + (result.state === 'COMMITTED' ? ' · ' + result.recordId : '');
    });
  }
  if (role === 'content' && permitted(binding, 'getContentOperation')) {
    const actions: [string, Input<'getContentOperation'>['operation']][] = [
      ['Draft', 'createPublication'], ['Revision', 'revisePublication'], ['Schedule', 'schedulePublication'],
      ['Withdrawal', 'withdrawPublication'],
    ];
    for (const [name, operation] of actions) if (permitted(binding, operation)) lookups.set(name, async id => {
      const { outcome } = await session.read('getContentOperation', { id, operation });
      return label(outcome.status) + (outcome.status === 'COMMITTED' ? ' · ' + outcome.id : '');
    });
  }
  if (!lookups.size) return null;
  return <Card title="Operation receipts" description="Check a prior operation without submitting it again. Refer unresolved cases to the staffed desk.">
    <form className="ops-stack" onSubmit={event => {
      const { value, reset } = formValues(event);
      const read = lookups.get(value('service'));
      reset();
      if (read) submit(async () => 'Operation status · ' + await read(value('reference')));
    }}>
      <label className="ops-line">Service<select className="rmz-input" name="service">
        {Array.from(lookups.keys()).map(name => <option key={name}>{name}</option>)}
      </select></label>
      <Field label="Operation reference" name="reference" autoComplete="off" required />
      <Action type="submit" tone="secondary">Check receipt</Action>
    </form>
  </Card>;
}
