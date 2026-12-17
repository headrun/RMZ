import { ApiError } from '@rmz/api-clients';
import { operations, type Input, type Output } from '@rmz/contracts';
import { InactiveSessionError } from '@rmz/query-hooks';
import { check, PendingAction, type Context, type EmployeeOptions, type Pending } from './scope.ts';

export function safety(ctx: Context, options: EmployeeOptions) {
  const presenter = options.pass;
  let display: AbortController | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function hidePass() {
    clearTimeout(expiry);
    if (!display) return;
    display.abort();
    display = undefined;
    presenter?.clear();
  }
  ctx.signal.addEventListener('abort', hidePass, { once: true });

  async function showPass(medium: Input<'issueCampusCredential'>['medium'] = 'ROTATING_QR') {
    ctx.assertActive();
    check(presenter, 'UNAVAILABLE');
    hidePass();
    const current = new AbortController();
    display = current;
    try {
      const credential = await ctx.submit('issueCampusCredential', { issuanceId: ctx.id(), medium });
      check(credential.medium === medium);
      if (current.signal.aborted) throw new InactiveSessionError();
      const end = Date.parse(credential.expiresAt);
      check(end > ctx.now(), 'EXPIRED');
      function checkExpiry() {
        if (display !== current) return;
        const remaining = end - ctx.now();
        if (remaining <= 0) hidePass();
        else expiry = setTimeout(checkExpiry, Math.min(remaining, 86_400_000));
      }
      checkExpiry();
      await ctx.live(() => presenter!.display(credential, current.signal));
      check(ctx.now() < end, 'EXPIRED');
      if (current.signal.aborted) throw new InactiveSessionError();
      return { medium, expiresAt: credential.expiresAt };
    } catch (error) {
      if (display === current) hidePass();
      if (error instanceof ApiError || error instanceof InactiveSessionError) throw error;
      throw new ApiError('UNAVAILABLE', 'local');
    }
  }

  let pending: Pending | undefined;
  let incidentId: string | undefined;
  let inFlight: Promise<Output<'createIncident'>> | undefined;
  async function incident(id: string) {
    const response = await ctx.read('getIncident', { id });
    check(response.incidentId === id);
    if (incidentId === id && response.state === 'CLOSED') incidentId = undefined;
    return response;
  }

  async function send(location?: Input<'createIncident'>['location']) {
    ctx.assertActive();
    if (pending) throw new PendingAction(pending);
    if (incidentId) {
      const active = await incident(incidentId);
      if (active.state !== 'CLOSED') return active;
    }
    const ref = ctx.reference('createIncident', ctx.id());
    pending = ref;
    // Dispatch immediately. No location request, analytics, push registration or disk access first.
    try {
      const parsed = operations.createIncident.input.shape.location.safeParse(location);
      const receipt = await ctx.submit('createIncident', {
        signalId: ref.businessId, location: parsed.success ? parsed.data : undefined,
      }, ref.operationId);
      incidentId = receipt.incidentId;
      pending = undefined;
      return receipt;
    } catch (error) {
      if (error instanceof ApiError && error.retry === 'LOOKUP') {
        throw new PendingAction(ref, error.correlationId);
      }
      if (error instanceof ApiError) pending = undefined;
      throw error;
    }
  }
  function sos(location?: Input<'createIncident'>['location']): Promise<Output<'createIncident'>> {
    if (!inFlight) inFlight = send(location).finally(() => { inFlight = undefined; });
    return inFlight;
  }
  async function recoverIncident(ref: Pending) {
    check(ref.operation === 'createIncident');
    ctx.validateReference(ref);
    const outcome = await ctx.lookup(ref, 'getAccessOperationStatus', { id: ref.operationId });
    check(outcome.operationId === ref.operationId);
    if (outcome.status === 'COMMITTED' && outcome.resultId) {
      const record = await incident(outcome.resultId);
      if (!pending || pending.operationId === ref.operationId) {
        pending = undefined;
        incidentId = record.state === 'CLOSED' ? undefined : record.incidentId;
      }
      return { outcome, record };
    }
    if (outcome.status === 'REJECTED' && pending?.operationId === ref.operationId) pending = undefined;
    return { outcome };
  }
  async function alerts(input: Input<'listCampusAlerts'> = {}) {
    const page = await ctx.read('listCampusAlerts', input);
    return { ...page, alerts: page.alerts.filter(entry => Date.parse(entry.issuedAt) <= ctx.now() &&
      Date.parse(entry.expiresAt) > ctx.now() &&
      (!input.broadcastId || input.broadcastId === entry.broadcastId)) };
  }
  async function reviewStatus() {
    const result = await ctx.read('getMyAccessReview', {});
    const review = result.review;
    if (review?.decidedAt) check(review.state !== 'PENDING' &&
      Date.parse(review.decidedAt) >= Date.parse(review.requestedAt));
    return result;
  }
  return {
    showPass, hidePass, sos, incident, recoverIncident, staffedHelp: options.staffedHelp, membership: ctx.membership,
    reviewStatus,
    requestReview() {
      return ctx.exclusive('access-review', async () => {
        check(ctx.resourceFor('requestAccessReview') === ctx.resourceFor('getIdentityOperation'));
        const { review } = await reviewStatus();
        check(review?.state !== 'PENDING', 'CONFLICT');
        return ctx.withReference('requestAccessReview', ctx.identity.grantId, {}, receipt => {
          check(receipt.state === 'PENDING' && !receipt.decidedAt && receipt.caseId !== review?.caseId);
          return receipt;
        });
      });
    },
    async openIncidents(page: Input<'listIncidentAlerts'> = {}) {
      const current = await ctx.read('listIncidentAlerts', page);
      if (!pending && !incidentId && current.alerts.length === 1 && !page.cursor && !current.nextCursor) {
        const [active] = current.alerts;
        if (active.state !== 'CLOSED') incidentId = active.incidentId;
      }
      return current;
    },
    entries: (page: Input<'listMyCampusEntries'> = {}) => ctx.read('listMyCampusEntries', page),
    alerts,
    acknowledge({ id, expectedVersion }: Input<'acknowledgeCampusAlert'>) {
      return ctx.exclusive('acknowledge:' + id, async () => {
        check(ctx.resourceFor('listCampusAlerts') === ctx.resourceFor('acknowledgeCampusAlert'));
        const current = await alerts({ broadcastId: id });
        check(current.alerts.length === 1, 'NOT_FOUND');
        const [alert] = current.alerts;
        check(alert.kind === 'DRILL' && !alert.acknowledgedAt, 'CONFLICT');
        check(alert.version === expectedVersion, 'VERSION_CONFLICT');
        return ctx.withReference('acknowledgeCampusAlert', id, { id, expectedVersion }, receipt => {
          check(receipt.id === id && receipt.version === expectedVersion);
          return receipt;
        });
      });
    },
    landmark: (id: string, expectedVersion: number, landmark: string, floor?: string) =>
      ctx.submit('updateIncidentLocation', { id, expectedVersion, location: {
        source: 'MANUAL', landmark, floor, observedAt: new Date(ctx.now()).toISOString(),
      } }),
  };
}
