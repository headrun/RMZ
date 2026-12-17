'use client';

import { useEffect, useRef, useState } from 'react';
import { bindTenant, Locked, TenantPortal, type TenantService } from '../../../apps/web/tenant-portal/src/connected';
import { matchesAssignment } from '../../../apps/web/tenant-portal/src/model';
import type { PilotSession } from '../client';
import { PilotBoundary } from '../client/boundary';
import { EmployeeCode } from './tenant/code';
import {
  blocked, Recovery, RecoveryNotice, reviewSubmission, type Attempt, type Block, type Notice, type Resource,
} from './tenant/recovery';
import { tenantAdministrator } from './tenant/scope';

type Binding = NonNullable<ReturnType<typeof bindTenant>>;
type Access = { owner: PilotSession; attempt: Attempt } & ({ block: Block } | { binding: Binding; notice?: Notice });
const areas = { 'parking-a': 'parking', 'tower-a': 'workplace', 'headrun-pilot': 'finance' } as const;
const pilot = {
  locations: [
    { id: 'room-a', label: 'Meeting room A' }, { id: 'desk-a', label: 'Desk A' },
    { id: 'lobby-a', label: 'Tower A lobby' }, { id: 'lift-a', label: 'Tower A lifts' },
    { id: 'cafe-a', label: 'Courtyard café' },
  ],
  vehicles: [...'abcdefgh'].map(suffix => 'vehicle-' + suffix),
};

export default function TenantPage() {
  return <PilotBoundary portal="tenant">{session => <TenantAccess session={session} />}</PilotBoundary>;
}

function TenantAccess({ session }: { session: PilotSession }) {
  const [access, setAccess] = useState<Access>();
  const [attempt, setAttempt] = useState<Attempt>({});
  const context = session.tenantAssignment;
  const matches = context && session.portal === 'tenant' && session.mfaVerified === true
    ? session.authorities.filter(authority => authority.sessionId === session.sessionId
      && tenantAdministrator(authority, context.assignment.approvedDomain)
      && matchesAssignment({ authority, level: context.level, mfaVerified: session.mfaVerified }, context.assignment))
    : [];
  const primary = matches.length === 1 ? matches[0] : undefined;
  const actor = primary && new Set(session.authorities.map(a => a.resource)).size === session.authorities.length
    && new Set(session.authorities.map(a => a.grantId)).size === session.authorities.length
    && session.authorities.every(a => a === primary || (a.resource && Object.hasOwn(areas, a.resource)
      && a.principal === primary.principal && a.sessionId === primary.sessionId && a.role === primary.role
      && a.tenant === primary.tenant && a.campus === primary.campus && a.shiftId === primary.shiftId && !!a.grantVersion))
    ? primary : undefined;

  useEffect(() => {
    if (!actor || !context || session.signal.aborted) return;
    const controller = new AbortController();
    const { signal } = controller;
    const cleanup = new Set<() => void>();
    function retire() {
      controller.abort();
      for (const close of cleanup) close();
      cleanup.clear();
    }
    function lock(block: Block) {
      if (signal.aborted) return;
      retire();
      setAccess({ owner: session, attempt, block });
    }
    session.signal.addEventListener('abort', retire, { once: true });

    async function activate(authority: NonNullable<typeof actor>, scope: NonNullable<typeof context>) {
      async function open(grant: typeof authority) {
        const host = await session.tenant(grant);
        if (signal.aborted) {
          host.api.close();
          signal.throwIfAborted();
        }
        cleanup.add(host.api.close);
        return { authority: grant, ...host };
      }
      let area: Resource = 'identity';
      try {
        const host = await open(authority);
        const services: Partial<Record<typeof areas[keyof typeof areas], TenantService>> = {};
        // Check the other grants before consuming the original import proof.
        // A pending workplace request must not strand a recovered batch.
        let notice: Notice | undefined;
        for (const candidate of session.authorities) {
          if (candidate === authority) continue;
          area = areas[candidate.resource as keyof typeof areas];
          const service = await open(candidate);
          const result = await reviewSubmission(session, candidate, area, service.journal, attempt, signal);
          if (signal.aborted) return;
          if ('block' in result) return lock(result.block);
          notice = result.notice ?? notice;
          services[area] = service;
        }
        area = 'identity';
        const result = await reviewSubmission(session, authority, area, host.journal, attempt, signal);
        if (signal.aborted) return;
        if ('block' in result) return lock(result.block);
        const grant = { authority, mfaVerified: session.mfaVerified, level: scope.level };
        const hints = authority.principal === 'pilot-administrator' ? pilot : { ...pilot, vehicles: [] };
        const assignment = { ...scope.assignment, pilot: hints, importRef: result.importRef };
        const binding = bindTenant(host.api, grant, assignment, host.reserve, services);
        if (!binding) return lock({ area, reason: 'assignment' });
        cleanup.clear();
        cleanup.add(binding.close);
        setAccess({ owner: session, attempt, notice: result.notice ?? notice,
          binding: { ...binding, acknowledgeImport: result.acknowledgeImport } });
      } catch (error) {
        lock(blocked(area, error));
      }
    }
    void activate(actor, context);
    return () => {
      session.signal.removeEventListener('abort', retire);
      retire();
    };
  }, [actor, context, session, attempt]);

  if (!actor || !context || session.signal.aborted) return <Locked />;
  if (access?.owner !== session) return <Locked checking />;
  const check = (support = false) => {
    if (!session.signal.aborted) setAttempt(current => current === access.attempt
      ? { support, previous: 'block' in access ? access.block : undefined } : current);
  };
  if ('block' in access) {
    return <Recovery block={access.block} check={check} canRequest={!!session.requestImportReview}
      busy={access.attempt === attempt ? undefined : attempt.support ? 'support' : 'check'} />;
  }
  if (access.attempt !== attempt) return <Locked checking />;
  return <TenantTeam binding={access.binding} session={session} notice={access.notice} recoverSubmission={() => check()} />;
}

function TenantTeam({ binding, session, notice, recoverSubmission }: {
  binding: Binding; session: PilotSession; notice?: Notice; recoverSubmission: () => void;
}) {
  const [assignment, setAssignment] = useState(binding.assignment);
  const [state, setState] = useState<'ready' | 'loading' | 'error'>('ready');
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => pending.current?.abort(), []);

  // Only roster data is mutable in this session. Preserve the identity grant,
  // resource-specific clients, journals and outstanding submission receipts.
  const read = session.refreshTenantAssignment;
  async function refresh() {
    if (!read || session.signal.aborted) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const stopped = () => controller.signal.aborted || session.signal.aborted;
    setState('loading');
    try {
      const next = await read(controller.signal);
      if (stopped()) return;
      if (next.level !== binding.grant.level || !matchesAssignment(binding.grant, next.assignment)
          || next.assignment.approvedDomain !== binding.assignment.approvedDomain) {
        session.close();
        return;
      }
      const { people, vouchers } = next.assignment;
      setAssignment({ ...binding.assignment, people, vouchers });
      setState('ready');
    } catch {
      if (!stopped()) setState('error');
    }
  }

  const issue = session.issueEmployerCode;
  const roster = read && assignment.approvedDomain ? { state, refresh } : undefined;
  return <TenantPortal binding={{ ...binding, roster, recoverSubmission,
    recoveryNotice: notice && <RecoveryNotice notice={notice} reopening={!!assignment.importRef} />,
    assignment: state === 'ready' ? assignment : { ...assignment, people: [], vouchers: [] },
    employeeLogin: issue && state === 'ready' ? people =>
      <EmployeeCode issue={issue} session={session} people={people} tester={binding.authority.principal === 'pilot-administrator'} />
      : undefined,
  }} />;
}
