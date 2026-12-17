import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Authority } from '@rmz/contracts/core';
import type { Context, DurableContext } from '@rmz/service-runtime';
import {
  checkVersion, date, ensure, key, sameScope, type Input, type Output, type Partition, type Recipient, type Scope,
} from './model.ts';

type Receipt = 'DELIVERED' | 'FAILED';
type Target = Recipient & { broadcastId: string; intentId: string; receipt?: Receipt; acknowledgedAt?: string };
type Counts = Output<'getEmergencyBroadcast'>['cohorts'];
type Approval = Input<'createEmergencyBroadcast'>;
type Alert = {
  origin: Scope;
  issuedAt: string;
  expiresAt: string;
  message: string;
  approval: Approval;
  summary: Output<'createEmergencyBroadcast'>;
  incoming?: string;
};
export type Delivery = Scope & { broadcastId: string; intentId: string; receipt: Receipt };
type Handoff = {
  ref: string; destination: string; broadcastId: string; approval: Approval; issuedAt: string; expiresAt: string;
  audience: string; templateDigest: string;
};
type Report = { ref: string; broadcastId: string; version: number; cohorts: Counts };
type Remote = { handoff: Handoff; report: Report };
export type Signed<T> = { value: T; signature: string };

function tally(targets: (Recipient & { receipt?: Receipt })[]): Counts {
  return (['PILOT', 'LEGACY', 'ACTIVE_VISITOR'] as const).map(cohort => {
    const group = targets.filter(t => t.cohort === cohort);
    const delivered = group.filter(t => t.receipt === 'DELIVERED').length;
    const failed = group.filter(t => t.receipt === 'FAILED').length;
    return { cohort, intended: group.length, delivered, failed, pending: group.length - delivered - failed };
  });
}

/** Only authorised, independent tenant transactions exchange signed routing references and counts. */
export class Broadcasts {
  private readonly alerts: Map<string, Alert>;
  private readonly campaigns: Map<string, string>;
  private readonly targets: Map<string, Target>;
  private readonly remote: Map<string, Remote>;

  constructor(
    private readonly configured: (scope: Scope) => boolean,
    state?: DurableContext,
    private readonly signingKey?: Buffer,
  ) {
    this.alerts = state?.map('broadcasts') ?? new Map();
    this.campaigns = state?.map('broadcastCampaigns') ?? new Map();
    this.targets = state?.map('broadcastTargets') ?? new Map();
    this.remote = state?.map('broadcastTransfers') ?? new Map();
  }

  private tag(purpose: string, value: unknown) {
    ensure(this.signingKey, 'UNAVAILABLE');
    return createHmac('sha256', this.signingKey).update(key('access-broadcast-v1', purpose, value)).digest('hex');
  }

  private sign<T>(purpose: string, value: T): Signed<T> {
    return { value: structuredClone(value), signature: this.tag(purpose, value) };
  }

  private verify<T>(purpose: string, message: Signed<T>) {
    const expected = Buffer.from(this.tag(purpose, message.value));
    const supplied = Buffer.from(message.signature);
    ensure(expected.length === supplied.length && timingSafeEqual(expected, supplied));
    return structuredClone(message.value);
  }

  private audience(group: Recipient[]) {
    return this.tag('audience', group.map(t => key(t.principal, t.cohort)).sort());
  }

  private approved(partition: Partition, actor: Authority, input: Approval) {
    ensure(partition.options.campaign, 'UNAVAILABLE');
    const campaign = partition.options.campaign(actor, input);
    ensure(campaign && campaign.campaignId === input.campaignId && campaign.kind === input.kind
      && campaign.templateId === input.templateId && campaign.templateVersion === input.templateVersion);
    ensure(Date.parse(campaign.expiresAt) > partition.now(), 'EXPIRED');
    ensure(campaign.message.trim() && campaign.message.length <= 1000 && campaign.recipients.length, 'INVALID_INPUT');
    const audience = new Map<string, Recipient>();
    for (const { tenant, campus, principal, cohort } of campaign.recipients) {
      ensure(campus === actor.campus && this.configured({ tenant, campus }));
      if (!audience.has(principal)) audience.set(principal, { tenant, campus, principal, cohort });
    }
    return { message: campaign.message, expiresAt: campaign.expiresAt, recipients: [...audience.values()] };
  }

  private insert(alert: Alert, group: Recipient[]) {
    const { broadcastId } = alert.summary;
    this.campaigns.set(key(alert.origin.campus, alert.approval.campaignId), broadcastId);
    this.alerts.set(broadcastId, alert);
    for (const recipient of group) {
      const intentId = randomUUID();
      this.targets.set(intentId, { ...recipient, broadcastId, intentId });
    }
  }

  create(partition: Partition, actor: Authority, input: Approval) {
    ensure(actor.role === 'site-admin' && actor.resource === actor.campus);
    const { recipients, message, expiresAt } = this.approved(partition, actor, input);
    const priorId = this.campaigns.get(key(actor.campus, input.campaignId));
    if (priorId) {
      const previous = this.alerts.get(priorId);
      ensure(previous && !previous.incoming && sameScope(previous.origin, actor)
        && previous.approval.templateId === input.templateId && previous.approval.templateVersion === input.templateVersion
        && previous.approval.kind === input.kind, 'CONFLICT');
      return { ...previous.summary };
    }
    const broadcastId = randomUUID();
    const issuedAt = date(partition.now());
    const alert: Alert = {
      origin: partition.scope, approval: input, message, issuedAt, expiresAt,
      summary: { broadcastId, kind: input.kind, state: 'QUEUED', version: 1 },
    };
    const local: Recipient[] = [];
    const groups = new Map<string, Recipient[]>();
    for (const recipient of recipients) {
      if (!partition.state || sameScope(recipient, actor)) local.push(recipient);
      else {
        const group = groups.get(recipient.tenant) ?? [];
        group.push(recipient);
        groups.set(recipient.tenant, group);
      }
    }
    for (const [tenant, group] of groups) {
      const ref = randomUUID();
      const handoff = {
        ref, destination: this.tag('destination', [tenant, actor.campus]), broadcastId,
        approval: input, issuedAt, expiresAt, audience: this.audience(group), templateDigest: this.tag('template', message),
      };
      this.remote.set(ref, { handoff, report: { ref, broadcastId, version: 0, cohorts: tally(group) } });
    }
    this.insert(alert, local);
    return { ...alert.summary };
  }

  receive(partition: Partition, actor: Authority, message: Signed<Handoff>) {
    const handoff = this.verify('handoff', message);
    ensure(handoff.destination === this.tag('destination', [actor.tenant, actor.campus]));
    const { approval, issuedAt, expiresAt, broadcastId, ref } = handoff;
    const approved = this.approved(partition, actor, approval);
    const local = approved.recipients.filter(t => sameScope(t, actor));
    ensure(approved.expiresAt === expiresAt && this.tag('template', approved.message) === handoff.templateDigest
      && this.audience(local) === handoff.audience && local.length > 0);
    if (this.alerts.get(broadcastId)?.incoming === ref) return;
    ensure(!this.alerts.has(broadcastId) && !this.campaigns.has(key(actor.campus, approval.campaignId)), 'CONFLICT');
    this.insert({
      origin: partition.scope, approval, issuedAt, expiresAt, incoming: ref, message: approved.message,
      summary: { broadcastId, kind: approval.kind, state: 'QUEUED', version: 1 },
    }, local);
  }

  private counts(id: string) {
    const cohorts = tally([...this.targets.values()].filter(t => t.broadcastId === id));
    for (const { report } of this.remote.values()) {
      if (report.broadcastId !== id) continue;
      report.cohorts.forEach((row, i) => {
        for (const part of ['intended', 'pending', 'delivered', 'failed'] as const) cohorts[i][part] += row[part];
      });
    }
    return cohorts;
  }

  private advance(alert: Alert) {
    const cohorts = this.counts(alert.summary.broadcastId);
    alert.summary.state = cohorts.some(c => c.pending) ? 'RECONCILING' :
      cohorts.some(c => c.failed) ? 'PARTIAL_FAILURE' : 'COMPLETE';
    alert.summary.version++;
  }

  reconcile(message: Signed<Report>) {
    const report = this.verify('report', message);
    const remote = this.remote.get(report.ref);
    const alert = this.alerts.get(report.broadcastId);
    ensure(remote && alert && remote.handoff.broadcastId === report.broadcastId);
    if (remote.report.version >= report.version) return;
    ensure(report.cohorts.every((row, i) => row.intended === remote.report.cohorts[i].intended
      && row.delivered >= remote.report.cohorts[i].delivered && row.failed >= remote.report.cohorts[i].failed), 'CONFLICT');
    remote.report = report;
    this.advance(alert);
  }

  status(actor: Authority, id: string) {
    ensure(['site-admin', 'supervisor'].includes(actor.role) && actor.resource === actor.campus);
    const alert = this.alerts.get(id);
    ensure(alert && !alert.incoming && sameScope(alert.origin, actor), 'NOT_FOUND');
    return { ...alert.summary, cohorts: this.counts(id) };
  }

  record(input: Delivery) {
    const alert = this.alerts.get(input.broadcastId);
    const target = this.targets.get(input.intentId);
    ensure(alert && target && target.broadcastId === input.broadcastId && sameScope(target, input));
    ensure(input.receipt === 'DELIVERED' || input.receipt === 'FAILED', 'INVALID_INPUT');
    if (target.receipt) {
      ensure(target.receipt === input.receipt, 'CONFLICT');
      return;
    }
    target.receipt = input.receipt;
    this.advance(alert);
  }

  // The user's acknowledgement is separate from a provider delivery receipt.
  // One recipient must not change another recipient's alert or delivery counts.
  acknowledge(partition: Partition, actor: Authority, { id, expectedVersion }: Input<'acknowledgeCampusAlert'>) {
    ensure(partition.self(actor));
    const target = [...this.targets.values()].find(t =>
      sameScope(t, actor) && t.principal === actor.principal && t.broadcastId === id);
    const alert = this.alerts.get(id);
    ensure(target && alert && alert.summary.kind === 'DRILL');
    const time = partition.now();
    ensure(Date.parse(alert.expiresAt) > time, 'EXPIRED');
    checkVersion(alert.summary.version, expectedVersion);
    target.acknowledgedAt ??= date(time);
    return { id, version: expectedVersion, acknowledgedAt: target.acknowledgedAt };
  }

  list(partition: Partition, context: Context, input: Input<'listCampusAlerts'>) {
    const actor = context.authority;
    ensure(partition.self(actor) || (actor.role === 'site-admin' && actor.resource === actor.campus)
      || (['guard', 'supervisor', 'reception', 'parking', 'valet', 'facilities', 'runner', 'lobby-manager']
        .includes(actor.role) && actor.shiftId));
    const alerts: Output<'listCampusAlerts'>['alerts'] = [];
    for (const target of this.targets.values()) {
      if (!sameScope(target, actor) || target.principal !== actor.principal) continue;
      const alert = this.alerts.get(target.broadcastId);
      ensure(alert, 'INTERNAL');
      const { broadcastId, kind, version } = alert.summary;
      if (input.broadcastId && input.broadcastId !== broadcastId) continue;
      if (Date.parse(alert.expiresAt) > partition.now()) {
        alerts.push({ broadcastId, kind, version, message: alert.message, issuedAt: alert.issuedAt, expiresAt: alert.expiresAt,
          ...(target.acknowledgedAt && { acknowledgedAt: target.acknowledgedAt }) });
      }
    }
    const { items, nextCursor } = partition.page(alerts, context, input, input.broadcastId);
    return { alerts: items, nextCursor };
  }

  pending(scope: Scope, now: number) {
    const broadcastIntents = [...this.targets.values()].filter(t => sameScope(t, scope) && !t.receipt
      && Date.parse(this.alerts.get(t.broadcastId)!.expiresAt) > now)
      .map(({ broadcastId, intentId }) => ({ broadcastId, intentId }));
    const broadcastHandoffs = [...this.remote.values()].filter(r => !r.report.version && Date.parse(r.handoff.expiresAt) > now)
      .map(r => this.sign('handoff', r.handoff));
    const broadcastReports = [...this.alerts.values()].flatMap(a => a.incoming ? [this.sign('report', {
      ref: a.incoming, broadcastId: a.summary.broadcastId, version: a.summary.version, cohorts: this.counts(a.summary.broadcastId),
    })] : []);
    return { broadcastIntents, broadcastHandoffs, broadcastReports };
  }
}
