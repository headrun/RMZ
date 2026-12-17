import { randomUUID } from 'node:crypto';
import { domain } from '@rmz/contracts/access-and-safety';
import { ServiceError, type Context } from '@rmz/service-runtime';
import type { Authority } from '@rmz/contracts/core';
import {
  type Entitlement, type Input, type Output, type Reader, Partition,
  checkVersion, date, digest, ensure, istDay, key, live, sameScope,
} from './model.ts';

type Credential = {
  record: Omit<Output<'issueCampusCredential'>, 'presentationRef'>;
  subject: Entitlement;
  grantId: string;
  grantVersion: number;
  revoked: boolean;
};
type Decision = {
  result: Output<'validateCampusPass'>;
  subject: Entitlement;
  reader: Reader;
  operator: Authority;
  proof: string;
  scanId: string;
  decidedAt: number;
  entry?: Output<'confirmCampusPassage'>;
};
type Failure = Output<'listGateExceptions'>['exceptions'][number];
type Observation = { failure: Failure } | { validationId: string };
type VisitorValidation = {
  kind: 'VISITOR' | 'CAB' | 'COURIER';
  purpose: 'RECEPTION' | 'GATE';
  entitlementId: string;
  memberId?: string;
  version: number;
  readerId: string;
  scanId: string;
};
const operator = (a: Authority) => key(a.principal, a.sessionId, a.grantId, a.grantVersion, a.role, a.resource, a.shiftId);

export class Passes {
  private readonly passes: Map<string, string>;
  private readonly issues: Map<string, string>;
  private readonly pending: Set<string>;
  private readonly credentialIds: Set<string>;
  private readonly credentials: Map<string, Credential>;
  private readonly consumed: Set<string>;
  private readonly scans: Map<string, Observation>;
  private readonly decisions: Map<string, Decision>;
  private readonly entries: Map<string, string>;
  private readonly exceptions: (Failure & { readerId: string })[];
  private readonly disclosed = new Set<string>();

  constructor(private readonly partition: Partition) {
    this.passes = partition.map('passByHolder');
    this.issues = partition.map('proofByIssuance');
    this.pending = partition.set('provisioning');
    this.credentialIds = partition.set('credentialIds');
    this.credentials = partition.map('credentialByProof');
    this.consumed = partition.set('consumedProofs');
    this.scans = partition.map('readerObservations');
    this.decisions = partition.map('scanDecisions');
    this.entries = partition.map('decisionByPassage');
    this.exceptions = partition.list('gateExceptions');
  }

  private entryDecisions() {
    return [...this.entries].map(([passageId, id]) => {
      const decision = this.decisions.get(id);
      ensure(decision?.entry?.passageId === passageId, 'INTERNAL');
      return decision;
    });
  }

  revoke(principal: string, subject: string, version: number, offboard: boolean) {
    let count = 0;
    for (const credential of this.credentials.values()) {
      if (credential.revoked || credential.subject.holder !== principal) continue;
      const matches = offboard ? credential.subject.employmentId === subject :
        credential.grantId === subject && credential.grantVersion < version;
      if (matches) {
        credential.revoked = true;
        count++;
      }
    }
    return count;
  }

  private eligible(subject: Entitlement, reader?: Reader) {
    const { options, scope, now } = this.partition;
    ensure(sameScope(scope, subject));
    ensure(Date.parse(subject.expiresAt) > now(), 'EXPIRED');
    ensure(options.eligible, 'UNAVAILABLE');
    ensure(options.eligible(structuredClone(subject), reader) === true);
  }

  issue(actor: Authority, input: Input<'issueCampusCredential'>) {
    const { now, options } = this.partition;
    ensure(actor.role === 'employee' || actor.role === 'visitor');
    ensure(options.entitlement && options.provision, 'UNAVAILABLE');
    const subject = options.entitlement(actor);
    ensure(subject && this.partition.owns(actor, subject));
    this.eligible(subject);
    const ref = key(actor.principal, input.issuanceId);
    const priorProof = this.issues.get(ref);
    if (priorProof) {
      const previous = this.credentials.get(priorProof);
      ensure(previous, 'INTERNAL');
      ensure(previous.record.medium === input.medium && previous.subject.entitlementId === subject.entitlementId, 'CONFLICT');
      throw new ServiceError('UNKNOWN_OUTCOME');
    }
    ensure(!this.pending.has(ref), 'UNKNOWN_OUTCOME');
    const passId = this.passes.get(actor.principal) ?? randomUUID();
    this.passes.set(actor.principal, passId);
    // An ambiguous provision must be reconciled even if a caller changes its retry key.
    this.pending.add(ref);
    const issued = options.provision(actor, structuredClone(subject), { ...input, passId });
    const record = domain.operations.issueCampusCredential.output.parse({
      ...issued, passId, medium: input.medium, version: 1,
    });
    ensure(Date.parse(record.expiresAt) > now() && Date.parse(record.expiresAt) <= Date.parse(subject.expiresAt), 'UNKNOWN_OUTCOME');
    const proof = digest(record.presentationRef);
    ensure(!this.credentials.has(proof) && !this.consumed.has(proof) && !this.credentialIds.has(record.credentialId), 'UNKNOWN_OUTCOME');
    const { presentationRef: _discard, ...metadata } = record;
    const credential = { record: metadata, subject: structuredClone(subject), grantId: actor.grantId, grantVersion: actor.grantVersion, revoked: false };
    this.credentialIds.add(record.credentialId);
    this.credentials.set(proof, credential);
    this.issues.set(ref, proof);
    this.pending.delete(ref);
    return record;
  }

  recheckIssue(actor: Authority, record: Output<'issueCampusCredential'>) {
    const credential = this.credentials.get(digest(record.presentationRef));
    ensure(credential && !credential.revoked && this.partition.owns(actor, credential.subject));
    ensure(Date.parse(record.expiresAt) > this.partition.now(), 'EXPIRED');
    this.eligible(credential.subject);
    ensure(!this.disclosed.has(record.credentialId), 'UNKNOWN_OUTCOME');
    this.disclosed.add(record.credentialId);
  }

  private reader(actor: Authority, readerId: string) {
    const reader = this.partition.site.readers.find(r => r.readerId === readerId);
    ensure(reader && readerId === actor.resource);
    if (actor.role === 'access-reader') ensure(actor.principal === reader.principal);
    else if (actor.role === 'guard') {
      ensure(['GATE', 'TURNSTILE', 'VERIFY_ONLY'].includes(reader.purpose));
      ensure(this.partition.activeDuties().some(d => d.principal === actor.principal && d.shiftId === actor.shiftId));
    } else {
      ensure((actor.role === 'reception' && reader.purpose === 'RECEPTION')
        || (actor.role === 'parking' && reader.purpose === 'PARKING'));
    }
    return reader;
  }

  private recheck(decision: Decision) {
    const reader = this.reader(decision.operator, decision.reader.readerId);
    ensure(reader.principal === decision.reader.principal && reader.purpose === decision.reader.purpose);
    ensure(reader.status === 'LIVE', 'UNAVAILABLE');
    if (decision.subject.kind === 'EMPLOYEE' || decision.subject.kind === 'VISITOR') {
      const credential = this.credentials.get(decision.proof);
      ensure(credential && !credential.revoked && credential.subject.entitlementId === decision.subject.entitlementId);
    }
    ensure(Date.parse(decision.result.expiresAt) > this.partition.now(), 'EXPIRED');
    this.eligible(decision.subject, reader);
  }

  recheckValidation(actor: Authority, id: string) {
    const decision = this.decisions.get(id);
    ensure(decision && operator(actor) === operator(decision.operator));
    this.reader(actor, decision.reader.readerId);
    this.recheck(decision);
    return decision;
  }

  resolve(actor: Authority, id: string): VisitorValidation {
    const { subject, reader, scanId } = this.recheckValidation(actor, id);
    const { kind, entitlementId, memberId, version } = subject;
    const { purpose, readerId } = reader;
    ensure(kind !== 'EMPLOYEE' && (purpose === 'GATE' || purpose === 'RECEPTION'));
    ensure(kind !== 'VISITOR' || memberId);
    return { kind, entitlementId, memberId, version, purpose, readerId, scanId };
  }

  validate(actor: Authority, input: Input<'validateCampusPass'>) {
    const { options, now } = this.partition;
    const { readerId, scanId, presentationRef } = input;
    const reader = this.reader(actor, readerId);
    const index = key(readerId, scanId);
    const proof = digest(presentationRef);
    const prior = this.scans.get(index);
    if (prior) {
      ensure('validationId' in prior && this.decisions.get(prior.validationId)?.proof === proof, 'CONFLICT');
      return this.recheckValidation(actor, prior.validationId).result;
    }
    try {
      ensure(reader.status === 'LIVE' && options.verifyScan, 'UNAVAILABLE');
      ensure(options.verifyScan(actor, input) === true);
      ensure(!this.consumed.has(proof), 'CONFLICT');
      const credential = this.credentials.get(proof);
      ensure(!credential?.revoked);
      const subject = credential?.subject ?? options.vehiclePresentation?.(actor, input);
      ensure(subject);
      if (!credential) ensure(reader.purpose === 'GATE' && ['CAB', 'COURIER'].includes(subject.kind));
      const decidedAt = now();
      const expiresAt = Math.min(decidedAt + 30_000, Date.parse(credential?.record.expiresAt ?? subject.expiresAt));
      ensure(decidedAt < expiresAt, 'EXPIRED');
      this.eligible(subject, reader);
      const result = {
        validationId: randomUUID(), purpose: reader.purpose, kind: subject.kind, expiresAt: date(expiresAt), version: 1,
      };
      const decision = { result, reader, subject: structuredClone(subject), scanId, proof, decidedAt, operator: actor };
      this.consumed.add(proof);
      this.scans.set(index, { validationId: result.validationId });
      this.decisions.set(result.validationId, decision);
      return result;
    } catch (error) {
      const code = error instanceof ServiceError ? error.code : 'UNAVAILABLE';
      const failure: Failure = { scanId, at: date(now()), reason: code === 'EXPIRED' ? 'EXPIRED' :
        code === 'UNAVAILABLE' ? 'UNVERIFIED' : 'DENIED' };
      this.scans.set(index, { failure });
      this.exceptions.push({ ...failure, readerId });
      throw new ServiceError(code);
    }
  }

  confirmAtReader(operator: Authority, input: Input<'confirmCampusPassage'>) {
    if (operator.role !== 'guard') return this.confirm(operator, input);
    const { options } = this.partition;
    // A guard cannot attest a crossing. Only a configured, live gate reader
    // may supply the observation for that guard's own employee validation.
    ensure(options.passageReader);
    const decision = this.recheckValidation(operator, input.id);
    ensure(decision.reader.purpose === 'GATE' && decision.subject.kind === 'EMPLOYEE');
    const reader = options.passageReader(structuredClone(operator), { ...input });
    ensure(reader && sameScope(operator, reader) && reader.role === 'access-reader'
      && reader.resource === decision.reader.readerId && reader.principal === decision.reader.principal);
    live(options, reader, 'confirmCampusPassage');
    return this.confirm(reader, input);
  }

  private confirm(actor: Authority, input: Input<'confirmCampusPassage'>) {
    const { options, now } = this.partition;
    const decision = this.decisions.get(input.id);
    ensure(actor.role === 'access-reader' && decision);
    const { readerId, purpose } = this.reader(actor, decision.reader.readerId);
    ensure(purpose !== 'VERIFY_ONLY' && purpose !== 'EVENT');
    live(options, decision.operator, 'validateCampusPass');
    this.recheck(decision);
    if (decision.entry) {
      ensure(decision.entry.passageId === input.passageId, 'CONFLICT');
      return decision.entry;
    }
    checkVersion(decision.result.version, input.expectedVersion);
    ensure(!this.entries.has(input.passageId), 'CONFLICT');
    ensure(options.passage, 'UNAVAILABLE');
    const event = options.passage(actor, input);
    ensure(event);
    const timestamp = Date.parse(event.occurredAt);
    ensure(timestamp >= decision.decidedAt && timestamp <= now() && timestamp < Date.parse(decision.result.expiresAt));
    decision.entry = { passageId: input.passageId, readerId, purpose, direction: event.direction, occurredAt: event.occurredAt, version: 1 };
    this.entries.set(input.passageId, input.id);
    return decision.entry;
  }

  list(context: Context, input: Input<'listMyCampusEntries'>) {
    ensure(this.partition.self(context.authority));
    const rows = this.entryDecisions().flatMap(d =>
      this.partition.owns(context.authority, d.subject) && d.entry ? [d.entry] : []);
    const { items, nextCursor } = this.partition.page(rows, context, input);
    return { entries: items, nextCursor };
  }

  denied(readerId: string, day: string) {
    return this.exceptions.filter(f => f.readerId === readerId && istDay(Date.parse(f.at)) === day);
  }

  gate(context: Context, input: Input<'listGateExceptions'>) {
    ensure(context.authority.role === 'guard');
    this.reader(context.authority, input.id);
    const day = istDay(this.partition.now());
    const rows = this.denied(input.id, day).map(({ at, reason, scanId }) => ({ at, reason, scanId }));
    const { items, nextCursor } = this.partition.page(rows, context, input, input.id);
    const entryCount = this.entryDecisions().filter(({ entry }) =>
      entry?.readerId === input.id && entry.direction === 'IN' && istDay(Date.parse(entry.occurredAt)) === day).length;
    return { exceptions: items, entryCount, nextCursor };
  }
}
