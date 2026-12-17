import { randomUUID } from 'node:crypto';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain, role } from '@rmz/contracts/identity-and-tenancy';
import type { Handlers } from '@rmz/service-runtime';
import { allowed, check, grantView, isAdmin, iso, key, page, same, scope, version, type Options, type Site, type State } from './state.ts';

type Source = Input<'importEmployees'>['source'];
type Cells = Extract<Source, {kind: 'BULK'}>['rows'][number];
type Row = Output<'getEmployeeImport'>['rows'][number] & { cells?: Cells };
type Batch = { importId: string; version: number; state: 'REVIEW' | 'COMMITTED'; rowIds: string[]; kind: Source['kind'] };
type Review = Output<'listVerificationCases'>['cases'][number] & { uid: string; site: Site };
type AccessReview = {
  uid: string; employmentId: string; grantId: string; evidenceRef: string;
  status: Output<'requestAccessReview'>; reviewer?: string;
};
const individual = domain.operations.importEmployees.input.shape.source.options[0].shape.employee;
const numericLevel = 1;
const normalize = (s: string) => s.trim().toLowerCase();

export function checkImportPolicy(options: Options, source: Source) {
  if (!options.administrationExercise && !options.employeeImportEligible) return;
  const eligible = options.employeeImportEligible?.(source);
  // A missing policy is an infrastructure failure. Only an explicit refusal
  // may produce a terminal receipt for this operation.
  check(typeof eligible === 'boolean', 'UNAVAILABLE');
  check(eligible);
}

export function enrolment(store: State) {
  const { engine, clock, contacts, members, digest, options, addGrant } = store;
  // The exercise records survive restart but are never read by the authority
  // engine, domain enrolment or any live grant lookup.
  const exercise = options.administrationExercise;
  const liveSites = store.map<Output<'registerTenant'>>('sites');
  const sites = exercise ? store.map<Output<'registerTenant'>>('exerciseSites') : liveSites;
  const rules = exercise ? store.map<Input<'configureCampusAccess'>['rules']>('exerciseRules') : store.rules;
  const practiceDuties = store.map<Output<'assignOperatorDuty'>>('exerciseDuties');
  const companies = store.map<string>('companies');
  // A legacy demonstration code batch is never enrolled in a subsequently
  // enabled company directory. Only new, confirmed code batches can opt in.
  const companyCodes = store.map<string>('companyCodes');
  const retiredEmployers = store.map<string>('retiredEmployers');
  const pending = store.map<string>('pending');
  const reviews = store.map<Review>('reviews');
  const accessReviews = store.map<AccessReview>('accessReviews');
  const latestAccessReview = store.map<string>('latestAccessReview');
  const batches = store.map<Batch>('batches');
  const importRows = store.map<Row>('importRows');
  function rowsFor(batch: Batch) {
    return batch.rowIds.map(id => {
      const row = importRows.get(id);
      check(row && row.rowId === id, 'INTERNAL');
      return row;
    });
  }
  const batchRefs = store.set('batchRefs');
  const assigned = store.set('assigned');
  const identities = store.map<string>('identities');
  const invitations = store.map<Site & { employmentId: string; uid: string; invitationId: string }>('invitations');
  const retiredDomains = store.set('retiredDomains');
  function personByEmail(site: Site, email: string) {
    return key(site, 'email', digest(normalize(email)));
  }
  function validate(site: Site, batch: Batch) {
    const seen = new Set<string>();
    // An unauthenticated OTP request must never reserve somebody else's
    // mailbox against an employer import. Only proof of possession creates
    // a review hold. Recompute it under the same lock at confirmation.
    const verified = new Set([...reviews.values()].filter(review =>
      review.reason === 'DOMAIN' && same(site, review.site)).map(review => review.uid));
    for (const row of rowsFor(batch)) {
      delete row.issue;
      if (row.skipped || batch.kind === 'CODES') continue;
      const parsed = individual.safeParse(row.cells);
      if (!parsed.success || !parsed.data.name.trim() || !parsed.data.employeeNumber.trim()) {
        row.issue = 'INVALID';
        continue;
      }
      const keys = [key(site, 'number', digest(normalize(parsed.data.employeeNumber))), personByEmail(site, parsed.data.workEmail)];
      const applicant = pending.get(keys[1]);
      if ((applicant && verified.has(applicant)) ||
        keys.some(k => identities.has(k) || retiredDomains.has(k) || seen.has(k))) row.issue = 'DUPLICATE';
      else keys.forEach(k => seen.add(k));
    }
  }
  function summary(batch: Batch) {
    const { importId, version, state } = batch;
    const rows = rowsFor(batch);
    const issues = rows.filter(row => row.issue).length;
    const skipped = rows.filter(row => row.skipped).length;
    return { importId, version, state, issues, skipped, ready: rows.length - skipped - issues };
  }
  function select(site: Site, id: string) {
    const batch = batches.get(key(site, id));
    check(batch);
    return batch;
  }
  function employee(site: Site, uid: string, invitationId?: string) {
    const resourceId = randomUUID();
    const permissions = store.employeePermissions(site, numericLevel);
    addGrant(uid, { ...scope(site), role: 'employee', level: numericLevel, resourceId, permissions }, invitationId);
    return resourceId;
  }
  function activeEmployee(site: Site, employmentId: string) {
    const member = members.get(key(site, employmentId));
    const now = clock();
    return member && engine.grantsFor(member.uid).some(g =>
      g.tenantId === site.tenant && g.campusId === site.campus && g.role === 'employee' &&
      g.resourceId === employmentId && g.startsAt <= now && now < g.endsAt) ? member : undefined;
  }
  function reviewOwner(actor: Authority) {
    check(actor.role === 'employee' && !actor.shiftId &&
      activeEmployee(actor, actor.resource)?.uid === actor.principal &&
      store.subjects.get(key(actor, actor.grantId)) === actor.principal);
    return key(actor, actor.principal, actor.resource, actor.grantId);
  }
  function pendingAccess(site: Site, review: Review) {
    const entry = accessReviews.get(key(site, review.caseId));
    if (!entry || entry.uid !== review.uid || entry.evidenceRef !== review.evidenceRef ||
      entry.status.state !== 'PENDING' || entry.status.version !== review.version ||
      latestAccessReview.get(key(site, entry.uid, entry.employmentId, entry.grantId)) !== review.caseId ||
      activeEmployee(site, entry.employmentId)?.uid !== entry.uid ||
      !engine.grantsFor(entry.uid).some(g => g.role === 'employee' && g.grantId === entry.grantId &&
        g.resourceId === entry.employmentId && g.tenantId === site.tenant && g.campusId === site.campus)) return;
    return entry;
  }
  function retire(site: Site, employmentId: string) {
    const member = members.get(key(site, employmentId));
    if (!member) return;
    for (const [ref, review] of reviews) {
      if (review.reason === 'LEVEL' && same(site, review.site) && review.uid === member.uid &&
        accessReviews.get(ref)?.employmentId === employmentId) reviews.delete(ref);
    }
    if (member.invitationId) invitations.delete(key(site, member.invitationId));
    delete member.invitationId;
    const employmentKey = key(site, employmentId);
    const companyCode = companyCodes.get(employmentKey);
    if (companyCode) {
      retiredEmployers.set(employmentKey, companyCode);
      companyCodes.delete(employmentKey);
    }
    const contactKey = key(site, member.uid);
    const email = contacts.get(contactKey);
    if (!email) return;
    const k = personByEmail(site, email);
    if (identities.get(k) !== employmentId) return;
    identities.delete(k);
    contacts.delete(contactKey);
    // Retain a keyed denial marker so the same domain address cannot immediately re-enrol.
    retiredDomains.add(k);
    const company = companies.get(key(site));
    if (company && normalize(email).endsWith('@' + company)) retiredEmployers.set(employmentKey, company);
  }
  function invitationQueue() {
    return [...invitations.values()].filter(i => activeEmployee(i, i.employmentId)?.invitationId === i.invitationId)
      .map(({ tenant, campus, uid, invitationId }) => ({ tenant, campus, uid, invitationId }));
  }
  const handlers = {
    registerTenant(input, c) {
      store.active(c);
      check(c.authority.role === 'site-admin' && c.authority.resource === c.tenant);
      if (exercise) check(exercise(c.authority, c.operation, input, clock()) === true);
      const { registrationRef, firstAdminRef } = input;
      const candidates = options.registrations?.filter(r => same(r, c) && r.registrationRef === registrationRef && r.firstAdminRef === firstAdminRef);
      check(candidates?.length === 1 && firstAdminRef !== c.authority.principal);
      const [registration] = candidates;
      const live = registration.firstAdministrator;
      const target = live ? liveSites : sites;
      check(!target.has(key(c)), 'CONFLICT');
      if (live) {
        check(live.uid !== c.authority.principal);
        store.appointAdministrator(registration);
      }
      const result = { ...scope(c), appointmentId: randomUUID(), version: 1 };
      target.set(key(c), result);
      return result;
    },
    configureCampusAccess(input, c) {
      store.active(c);
      if (exercise) check(c.authority.role === 'site-admin' && input.verifiedDomainRef === undefined &&
        exercise(c.authority, c.operation, input, clock()) === true);
      const site = sites.get(key(c));
      check(site && input.id === c.tenant);
      version(site, input.expectedVersion);
      const incoming = new Map<string, typeof input.rules[number]>();
      for (const rule of input.rules) {
        check(c.authority.role === 'site-admin' || rule.targetRole === 'employee');
        check(allowed(rule.targetRole).includes(rule.permission) && (!isAdmin(rule.targetRole) || rule.minimumLevel === 3));
        const ruleKey = JSON.stringify([rule.targetRole, rule.permission]);
        check(!incoming.has(ruleKey), 'CONFLICT');
        const previous = rules.get(key(c))?.find(r => r.targetRole === rule.targetRole && r.permission === rule.permission);
        check(c.authority.role === 'site-admin' || rule.minimumLevel >= (previous?.minimumLevel ?? 1));
        incoming.set(ruleKey, rule);
      }
      if (input.verifiedDomainRef) {
        const company = options.registrations?.find(r => same(r, c) && r.verifiedDomainRef === input.verifiedDomainRef)?.companyDomain;
        check(company && c.authority.role === 'site-admin');
        companies.set(key(c), normalize(company));
      }
      const previous = rules.get(key(c)) ?? [];
      rules.set(key(c), [...previous.filter(r => !incoming.has(JSON.stringify([r.targetRole, r.permission]))), ...incoming.values()]);
      return { ...scope(c), version: ++site.version };
    },
    importEmployees({ batchRef, source }, c) {
      store.active(c);
      checkImportPolicy(options, source);
      const ref = key(c, batchRef);
      check(!batchRefs.has(ref), 'CONFLICT');
      const cells: (Cells | undefined)[] = source.kind === 'BULK' ? source.rows
        : source.kind === 'INDIVIDUAL' ? [source.employee] : Array.from({ length: source.count }, () => undefined);
      const rows = cells.map((cells, i) => ({ rowId: randomUUID(), position: i + 1, skipped: false, cells }));
      for (const row of rows) importRows.set(row.rowId, row);
      const batch: Batch = { importId: randomUUID(), version: 1, state: 'REVIEW', kind: source.kind,
        rowIds: rows.map(row => row.rowId) };
      validate(c, batch);
      batches.set(key(c, batch.importId), batch);
      batchRefs.add(ref);
      return summary(batch);
    },
    getEmployeeImport({ id, ...query }, c) {
      store.active(c);
      const batch = select(c, id);
      const { items, ...cursor } = page(rowsFor(batch), query);
      const rows = items.map(({ cells: _cells, ...row }) => {
        if (row.employmentId) row.version = members.get(key(c, row.employmentId))?.version;
        return row;
      });
      return { ...summary(batch), rows, ...cursor };
    },
    resolveImportRow({ id, expectedVersion, rowId, resolution }, c) {
      store.active(c);
      const batch = select(c, id);
      version(batch, expectedVersion);
      const row = rowsFor(batch).find(r => r.rowId === rowId);
      check(batch.state === 'REVIEW' && batch.kind !== 'CODES' && row, 'CONFLICT');
      row.skipped = resolution.action === 'SKIP';
      row.cells = resolution.action === 'CORRECT' ? resolution.employee : undefined;
      validate(c, batch);
      batch.version++;
      return summary(batch);
    },
    confirmEmployeeImport({ id, expectedVersion }, c) {
      store.active(c);
      const batch = select(c, id);
      version(batch, expectedVersion);
      check(batch.state === 'REVIEW', 'CONFLICT');
      validate(c, batch);
      const { ready, issues } = summary(batch);
      check(!issues && ready > 0, 'CONFLICT');
      const codes = batch.kind === 'CODES';
      const company = companies.get(key(c));
      const verified = company && options.registrations?.some(r => same(r, c) && r.verifiedDomainRef &&
        r.companyDomain === company);
      for (const row of rowsFor(batch)) {
        if (row.skipped) continue;
        const data = codes ? undefined : individual.parse(row.cells);
        const address = data && personByEmail(c, data.workEmail);
        // Reuse the grantless subject for its rate limits. Assigning a grant
        // invalidates every pre-import challenge, even one still in delivery.
        const applicant = address && pending.get(address);
        if (applicant) check(!engine.grantsFor(applicant).length, 'CONFLICT');
        const uid = applicant || randomUUID();
        const invitationId = codes ? undefined : randomUUID();
        row.employmentId = employee(c, uid, invitationId);
        if (codes && company && verified) companyCodes.set(key(c, row.employmentId), company);
        if (invitationId && data && address) {
          pending.delete(address);
          contacts.set(key(c, uid), data.workEmail);
          identities.set(key(c, 'number', digest(normalize(data.employeeNumber))), row.employmentId);
          identities.set(address, row.employmentId);
          invitations.set(key(c, invitationId), { tenant: c.tenant, campus: c.campus, uid, invitationId, employmentId: row.employmentId });
        }
        delete row.cells;
      }
      batch.state = 'COMMITTED';
      batch.version++;
      return { ...summary(batch), invitationsQueued: codes ? 0 : ready, codesAvailable: codes ? ready : 0 };
    },
    requestAccessReview(_input, c) {
      store.active(c);
      const actor = c.authority;
      const owner = reviewOwner(actor);
      const previous = latestAccessReview.get(owner);
      if (previous) {
        const last = accessReviews.get(key(c, previous));
        check(last && last.status.state !== 'PENDING', 'CONFLICT');
      }
      const caseId = randomUUID();
      const evidenceRef = 'employment-' + randomUUID();
      const requestedAt = iso(clock());
      const status = { caseId, version: 1, state: 'PENDING', requestedAt } as const;
      const { principal: uid, resource: employmentId, grantId } = actor;
      accessReviews.set(key(c, caseId), { uid, employmentId, grantId, evidenceRef, status });
      latestAccessReview.set(owner, caseId);
      reviews.set(key(c, caseId), { caseId, version: 1, requestedAt, uid, evidenceRef,
        reason: 'LEVEL', site: { tenant: c.tenant, campus: c.campus } });
      return status;
    },
    getMyAccessReview(_input, c) {
      store.active(c);
      const actor = c.authority;
      const id = latestAccessReview.get(reviewOwner(actor));
      if (!id) return {};
      const entry = accessReviews.get(key(c, id));
      check(entry && entry.uid === actor.principal && entry.employmentId === actor.resource &&
        entry.grantId === actor.grantId && entry.status.caseId === id);
      return { review: entry.status };
    },
    listVerificationCases(query, c) {
      store.active(c);
      check(c.authority.role === 'site-admin' && c.authority.resource === c.tenant);
      const { items, ...cursor } = page([...reviews.values()].filter(r => same(r.site, c) &&
        (r.reason !== 'LEVEL' || pendingAccess(c, r))), query);
      return { cases: items.map(({ site: _s, uid: _u, ...rest }) => rest), ...cursor };
    },
    decideVerification({ id, expectedVersion, decision, evidenceRef }, c) {
      store.active(c);
      const review = reviews.get(key(c, id));
      check(c.authority.role === 'site-admin' && c.authority.resource === c.tenant &&
        review && same(review.site, c) && evidenceRef === review.evidenceRef && review.uid !== c.authority.principal);
      version(review, expectedVersion);
      if (review.reason === 'LEVEL') {
        const entry = pendingAccess(c, review);
        check(entry);
        const state = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
        // Record the scoped decision only. A pass or a grant change requires
        // separate provisioning and is never an effect of this review.
        entry.status = { ...entry.status, state, version: expectedVersion + 1, decidedAt: iso(clock()) };
        entry.reviewer = c.authority.principal;
        reviews.delete(key(c, id));
        return { caseId: id, state, version: entry.status.version };
      }
      const email = contacts.get(key(c, review.uid));
      check(email && normalize(email).split('@').at(-1) === companies.get(key(c)), 'CONFLICT');
      const k = personByEmail(c, email);
      check(pending.get(k) === review.uid && !identities.has(k) && !retiredDomains.has(k), 'CONFLICT');
      const approved = decision === 'APPROVE';
      if (approved) {
        identities.set(k, employee(c, review.uid));
      } else contacts.delete(key(c, review.uid));
      pending.delete(k);
      reviews.delete(key(c, id));
      return { caseId: id, state: approved ? 'APPROVED' : 'REJECTED', version: expectedVersion + 1 };
    },
    assignOperatorDuty(input, c) {
      store.active(c);
      const ref = key(c, input.assignmentRef);
      if (exercise) {
        const now = clock();
        check(c.authority.role === 'site-admin' && exercise(c.authority, c.operation, input, now) === true);
        check(!practiceDuties.has(ref), 'CONFLICT');
        const { startsAt, endsAt, targetRole, resourceId } = input;
        check(Date.parse(startsAt) < Date.parse(endsAt) && Date.parse(endsAt) > now, 'INVALID_INPUT');
        // Deliberately no account, identity link, OTP route or grant in the
        // directory. The receipt describes the simulated roster entry only.
        const duty = { grantId: randomUUID(), shiftId: randomUUID(), role: targetRole, resourceId,
          startsAt, endsAt, level: 1, version: 1 } as const;
        practiceDuties.set(ref, duty);
        return duty;
      }
      const approved = options.assignments?.find(a => same(a, c) && a.assignmentRef === input.assignmentRef);
      check(approved && approved.uid !== c.authority.principal && approved.operatorRef === input.operatorRef &&
        input.resourceId === approved.resourceId && input.targetRole === approved.targetRole &&
        input.startsAt === approved.startsAt && input.endsAt === approved.endsAt);
      check(!assigned.has(ref), 'CONFLICT');
      const startsAt = Date.parse(input.startsAt);
      const endsAt = Date.parse(input.endsAt);
      check(startsAt < endsAt && endsAt > clock(), 'INVALID_INPUT');
      check(!engine.grantsFor(approved.uid).some(g => g.tenantId === c.tenant && g.campusId === c.campus
        && g.role === input.targetRole), 'CONFLICT');
      const grant = addGrant(approved.uid, { ...scope(c), role: role.parse(input.targetRole), startsAt, endsAt,
        resourceId: input.resourceId, shiftId: randomUUID(), level: approved.level, permissions: approved.permissions });
      assigned.add(ref);
      return grantView(grant);
    },
    async requestOtp({ target }, c) {
      if (target.kind === 'DOMAIN') {
        const email = normalize(target.workEmail);
        if (email.split('@').at(-1) !== companies.get(key(c))) return { challengeId: randomUUID() };
        const k = personByEmail(c, email);
        const existing = identities.get(k);
        if (retiredDomains.has(k)) return { challengeId: randomUUID() };
        if (existing) {
          const member = activeEmployee(c, existing);
          return member ? engine.requestOtp(member.uid, scope(c), false, existing) : { challengeId: randomUUID() };
        }
        const uid = pending.get(k) ?? randomUUID();
        pending.set(k, uid);
        contacts.set(key(c, uid), email);
        return engine.requestOtp(uid, scope(c), true);
      }
      if (target.kind === 'INVITATION') {
        const invite = invitations.get(key(c, target.invitationId));
        const member = invite && activeEmployee(c, invite.employmentId);
        if (!member || member.invitationId !== target.invitationId) return { challengeId: randomUUID() };
        return engine.requestOtp(member.uid, scope(c), false, member.employmentId);
      }
      const { uid } = target;
      const email = contacts.get(key(c, uid));
      if (email) {
        const employmentId = identities.get(personByEmail(c, email));
        if (!employmentId || activeEmployee(c, employmentId)?.uid !== uid) return { challengeId: randomUUID() };
        return engine.requestOtp(uid, scope(c), false, employmentId);
      }
      if (!engine.grantsFor(uid).some(g => g.tenantId === c.tenant && g.campusId === c.campus && g.role !== 'visitor')) {
        return { challengeId: randomUUID() };
      }
      return engine.requestOtp(uid, scope(c));
    },
  } satisfies Partial<Handlers<typeof domain>>;
  function reviewDomain(site: Site, uid: string) {
    const { tenant, campus } = site;
    const existing = [...reviews.values()].find(r => same(site, r.site) && r.uid === uid && r.reason === 'DOMAIN');
    const email = contacts.get(key(site, uid));
    check(email && pending.get(personByEmail(site, email)) === uid);
    const caseId = existing?.caseId ?? randomUUID();
    if (!existing) reviews.set(key(site, caseId), { caseId, uid, site: {tenant, campus}, reason: 'DOMAIN',
      version: 1, evidenceRef: randomUUID(), requestedAt: iso(clock()) });
    return { result: { state: 'REVIEW', caseId } };
  }
  return { handlers, reviewDomain, invitationQueue, retire };
}
