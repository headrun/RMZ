import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { envelope, type Authority } from '@rmz/contracts/core';
import type { Context } from '@rmz/service-runtime';
import {
  type Duty, type Input, type Output, Partition, checkVersion, date, digest, dutyBinding, ensure, key, owner,
} from './model.ts';

type Location = Input<'createIncident'>['location'];
type Summary = Output<'createIncident'>;
type History = Output<'getIncident'>['history'][number];
interface Incident {
  reporter: string;
  team: string;
  location?: Location;
  record: Summary;
  history: History[];
  offered?: Duty;
  assigned?: Duty;
  dutyExpired?: boolean;
  nextEscalation: number;
  outcome?: string;
}
type Dispatch = {
  intentId: string;
  incidentId: string;
  dutyId?: string;
  version: number;
  target: 'GUARD' | 'SUPERVISOR' | 'STAFFED_ESCALATION';
};

export class Safety {
  private readonly cases: Map<string, Incident>;
  private readonly signals: Map<string, { hash: string; initial: Summary }>;
  private readonly events: ReturnType<typeof envelope.parse>[];
  private readonly dispatches: Dispatch[];

  constructor(private readonly partition: Partition) {
    this.cases = partition.map('safetyIncidents');
    this.signals = partition.map('incidentSignals');
    this.events = partition.list('incidentEvents');
    this.dispatches = partition.list('dispatchIntents');
  }

  private reliable(location: Location) {
    if (!location) return;
    const age = this.partition.now() - Date.parse(location.observedAt);
    if (age < 0 || age > this.partition.site.locationMaxAgeMs) return;
    if (location.source === 'MANUAL' && !location.landmark.trim()) return;
    return location;
  }

  private append(item: Incident, event: History['event'], dutyId?: string) {
    item.record.version++;
    item.history.push({ event, at: date(this.partition.now()), version: item.record.version, dutyId });
  }

  private notify(item: Incident, target: Dispatch['target'], dutyId?: string) {
    const { incidentId, version } = item.record;
    this.dispatches.push({ intentId: randomUUID(), incidentId, version, target, dutyId });
  }

  private escalate(item: Incident, dutyId?: string) {
    item.record.escalationLevel++;
    item.nextEscalation = this.partition.now() + this.partition.site.escalationMs;
    this.append(item, 'ESCALATED', dutyId);
    this.notify(item, 'STAFFED_ESCALATION');
  }

  create(context: Context, input: Input<'createIncident'>) {
    const { authority: actor, tenant, campus, operationId, correlationId } = context;
    ensure(this.partition.self(actor));
    const signal = key(owner(actor), input.signalId);
    const prior = this.signals.get(signal);
    if (prior) {
      ensure(prior.hash === digest(input), 'CONFLICT');
      return { ...prior.initial };
    }
    const now = this.partition.now();
    const incidentId = randomUUID();
    const openedAt = date(now);
    const item: Incident = {
      reporter: owner(actor), location: this.reliable(input.location), team: this.partition.site.teamId,
      record: { incidentId, openedAt, state: 'OPEN', escalationLevel: 0, version: 1 },
      history: [{ event: 'OPENED', at: openedAt, version: 1 }],
      nextEscalation: now + this.partition.site.escalationMs,
    };
    const event = envelope.parse({
      specversion: '1.0', id: randomUUID(), source: '/services/access-and-safety', type: 'incident.created',
      subject: incidentId, time: openedAt, datacontenttype: 'application/json', tenantid: tenant, campusid: campus,
      entityversion: 1, correlationid: correlationId, causationid: operationId, schemaversion: '1.0.0', data: { incidentId },
    });
    // A missing roster must not suppress the SOS. Escalate immediately to staffed response.
    let duties: Duty[];
    try { duties = this.partition.activeDuties(); } catch { duties = []; }
    this.cases.set(incidentId, item);
    this.events.push(event);
    this.partition.state?.publish(event, incidentId);
    this.notify(item, 'SUPERVISOR');
    for (const duty of duties) this.notify(item, 'GUARD', duty.dutyId);
    if (duties.length === 0) this.escalate(item);
    const initial = { ...item.record };
    this.signals.set(signal, { hash: digest(input), initial });
    return initial;
  }

  private byId(id: string) {
    const item = this.cases.get(id);
    ensure(item, 'NOT_FOUND');
    return item;
  }

  private visible(item: Incident, actor: Authority) {
    if (this.partition.self(actor)) return item.reporter === owner(actor);
    if (item.team !== this.partition.site.teamId) return false;
    if (this.partition.supervisor(actor)) return true;
    return !!item.assigned && dutyBinding(item.assigned) === dutyBinding(this.partition.guard(actor));
  }

  checkAssignment(actor: Authority, id: string, disclosedLocation?: Location) {
    const item = this.byId(id);
    ensure(actor.role === 'guard' && this.visible(item, actor));
    if (disclosedLocation) {
      ensure(item.record.state !== 'CLOSED' && isDeepStrictEqual(disclosedLocation, this.reliable(item.location)), 'UNKNOWN_OUTCOME');
    }
  }

  get(context: Context, input: Input<'getIncident'>) {
    const item = this.byId(input.id);
    ensure(this.visible(item, context.authority));
    const { items, nextCursor } = this.partition.page(item.history, context, input, input.id);
    const history = this.partition.self(context.authority) ? items.map(({ event, version, at }) => ({ event, version, at })) : items;
    return { ...item.record, location: this.reliable(item.location), history, nextCursor };
  }

  list(context: Context, input: Input<'listIncidentAlerts'>) {
    const actor = context.authority;
    const duty = this.partition.self(actor) || this.partition.supervisor(actor) ? undefined : this.partition.guard(actor);
    const alerts = [...this.cases.values()].filter(item => {
      if (item.record.state === 'CLOSED') return false;
      if (!duty) return this.visible(item, actor);
      if (item.team !== this.partition.site.teamId) return false;
      return (item.assigned && dutyBinding(item.assigned) === dutyBinding(duty))
        || (item.offered && dutyBinding(item.offered) === dutyBinding(duty)) || (!item.assigned && !item.offered);
    }).map(item => item.record);
    const { items, nextCursor } = this.partition.page(alerts, context, input);
    return { alerts: items, nextCursor };
  }

  locate(actor: Authority, input: Input<'updateIncidentLocation'>) {
    const item = this.byId(input.id);
    ensure(this.partition.self(actor) && owner(actor) === item.reporter);
    checkVersion(item.record.version, input.expectedVersion);
    ensure(item.record.state !== 'CLOSED', 'CONFLICT');
    const location = this.reliable(input.location);
    ensure(location && (!item.location || Date.parse(location.observedAt) >= Date.parse(item.location.observedAt)), 'INVALID_INPUT');
    item.location = location;
    this.append(item, 'LOCATED');
    if (item.assigned) this.notify(item, 'GUARD', item.assigned.dutyId);
    return item.record;
  }

  accept(actor: Authority, input: Input<'acceptIncident'>) {
    const duty = this.partition.guard(actor);
    const item = this.byId(input.id);
    ensure(item.team === this.partition.site.teamId);
    checkVersion(item.record.version, input.expectedVersion);
    ensure(item.record.state !== 'CLOSED' && (!item.assigned || item.offered), 'CONFLICT');
    ensure(!item.offered || dutyBinding(item.offered) === dutyBinding(duty));
    if (item.record.state === 'OPEN') item.record.state = 'ACKNOWLEDGED';
    item.assigned = structuredClone(duty);
    item.dutyExpired = false;
    item.offered = undefined;
    item.nextEscalation = this.partition.now() + this.partition.site.escalationMs;
    this.append(item, 'ACCEPTED', duty.dutyId);
    return { ...item.record, location: this.reliable(item.location) };
  }

  respond(actor: Authority, input: Input<'recordIncidentResponse'>) {
    const { response } = input;
    const item = this.byId(input.id);
    const supervisor = this.partition.supervisor(actor);
    const duty = supervisor ? undefined : this.partition.guard(actor);
    ensure(item.team === this.partition.site.teamId);
    ensure(supervisor || (item.assigned && duty && dutyBinding(item.assigned) === dutyBinding(duty)));
    checkVersion(item.record.version, input.expectedVersion);
    ensure(item.record.state !== 'CLOSED', 'CONFLICT');
    switch (response.action) {
      case 'OFFER': {
        const target = this.partition.activeDuties().find(d => d.dutyId === response.targetDutyId);
        ensure(target && (!item.assigned || dutyBinding(target) !== dutyBinding(item.assigned)));
        item.offered = structuredClone(target);
        this.append(item, 'OFFERED', target.dutyId);
        this.notify(item, 'GUARD', target.dutyId);
        break;
      }
      case 'ESCALATE':
        this.escalate(item, duty?.dutyId);
        break;
      case 'ARRIVE':
        ensure(duty);
        ensure(item.record.state === 'ACKNOWLEDGED', 'CONFLICT');
        item.record.state = 'ON_SCENE';
        this.append(item, 'ARRIVED', duty.dutyId);
        break;
      case 'CLOSE':
        ensure(duty);
        item.record.state = 'CLOSED';
        item.offered = undefined;
        item.outcome = response.outcome;
        this.append(item, 'CLOSED', duty.dutyId);
        break;
    }
    return item.record;
  }

  processEscalations() {
    const active = new Set<string>();
    try {
      for (const duty of this.partition.activeDuties()) active.add(dutyBinding(duty));
    } catch {
      // An unavailable roster cannot prove that an assignment is still covered.
      active.clear();
    }
    let count = 0;
    for (const item of this.cases.values()) {
      if (item.record.state === 'CLOSED' || item.team !== this.partition.site.teamId) continue;
      const lapsed = item.offered && !active.has(dutyBinding(item.offered));
      const uncovered = item.assigned && !item.dutyExpired && !active.has(dutyBinding(item.assigned));
      if (lapsed) item.offered = undefined;
      if (uncovered) item.dutyExpired = true;
      if (uncovered || lapsed || item.nextEscalation <= this.partition.now()) {
        this.escalate(item);
        count++;
      }
    }
    return count;
  }

  overview(start: number, at: number) {
    const rows: Output<'getSecurityOverview'>['rows'] = [];
    for (const item of this.cases.values()) {
      if (item.team !== this.partition.site.teamId) continue;
      const history = item.history.filter(h => Date.parse(h.at) <= at);
      const last = history.at(-1);
      if (!last || (last.event === 'CLOSED' && Date.parse(last.at) < start)) continue;
      const acknowledgedAt = history.find(h => h.event === 'ACCEPTED')?.at;
      const arrivedAt = history.find(h => h.event === 'ARRIVED')?.at;
      const state = last.event === 'CLOSED' ? 'CLOSED' : arrivedAt ? 'ON_SCENE' : acknowledgedAt ? 'ACKNOWLEDGED' : 'OPEN';
      rows.push({
        kind: 'INCIDENT', acknowledgedAt, arrivedAt,
        incident: { ...item.record, state, version: last.version, escalationLevel: history.filter(h => h.event === 'ESCALATED').length },
      });
    }
    return rows;
  }

  outbox() {
    return structuredClone({ events: this.events, dispatches: this.dispatches });
  }
}
