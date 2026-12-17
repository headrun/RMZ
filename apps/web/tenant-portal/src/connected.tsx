'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, type ApiClient } from '@rmz/api-clients';
import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import {
  createQuerySession, QuerySessionProvider, useApproveVisitMember, useConfirmEmployeeImport,
  useCreateServiceRequest, useGetIdentitySession, useImportEmployees, useIssueVoucher,
  useOffboardEmployee, useQuerySession, useResolveImportRow, useRevokeVisitMember, useSetParkingAllocation,
  useAssignParkingBay, useOpenHelpCase, useReplyToHelpCase, useSubmitRating,
  useRequestReportExport, useClaimReportDownload, type Command, type QuerySession,
} from '@rmz/query-hooks';
import { Card, PortalShell, Status } from '@rmz/web-ui';
import { matchesAssignment, type Actions, type Additional, type Assignment, type Grant, type Person, type Portal, type Read, type Write } from './model';
import { Workspace, type TenantRecovery } from './workspace';

type Reserve = (id: string, operation: Write) => Promise<void>;
type Area = 'parking' | 'workplace' | 'finance';
export type TenantService = { authority: Authority; api: ApiClient; reserve: Reserve };
type Scope = { authority: Authority; session: QuerySession; reserve: Reserve };
type Binding = Scope & TenantRecovery & {
  assignment: Assignment;
  employeeLogin?: (people: readonly Person[]) => ReactNode;
  roster?: Portal['roster'];
  grant: Grant;
  services: Partial<Record<Area, Scope>>;
  close: () => void;
};

// The identity grant is always the source of the verified administrator.
// Each optional resource keeps its own query generation and encrypted journal.
export function bindTenant(api: ApiClient, grant: Grant, assignment: Assignment, reserve: Reserve,
  resources: Partial<Record<Area, TenantService>> = {}): Binding | undefined {
  const actor = grant.authority;
  if (!matchesAssignment(grant, assignment) || !api.matches(actor) || !reserve) return;
  const ids = new Set([actor.grantId]);
  const areas = new Set([actor.resource]);
  for (const { authority: a, api: client, reserve: prepare } of Object.values(resources)) {
    if (a.sessionId !== actor.sessionId || a.principal !== actor.principal || a.tenant !== actor.tenant
        || a.campus !== actor.campus || a.role !== actor.role || a.shiftId !== actor.shiftId || !a.grantVersion
        || !a.resource || areas.has(a.resource) || ids.has(a.grantId) || !client.matches(a) || !prepare) return;
    ids.add(a.grantId);
    areas.add(a.resource);
  }
  const session = createQuerySession(actor, api);
  const services: Binding['services'] = {};
  for (const area of ['parking', 'workplace', 'finance'] as const) {
    const resource = resources[area];
    if (resource) services[area] = { authority: resource.authority, reserve: resource.reserve,
      session: createQuerySession(resource.authority, resource.api) };
  }
  return { session, authority: actor, grant, assignment, reserve, services, close() {
    session.close();
    for (const service of Object.values(services)) service.session.close();
  } };
}

export function Locked({ checking = false }: { checking?: boolean }) {
  return <PortalShell eyebrow="Tenant administration" title="Manage your team"
    description="Add employees, set campus benefits and review departures.">
    <Card title={checking ? 'Checking access' : 'Administrator sign-in required'}>
      <Status state={checking ? 'loading' : 'locked'}>{checking ? 'Verifying your assigned campus…'
        : 'Open this portal from your company’s verified sign-in and complete multi-factor authentication. Contact your site administrator if your assignment has changed.'}</Status>
      {process.env.NODE_ENV === 'development' && !checking && <a href="/preview">Explore a synthetic team</a>}
    </Card>
  </PortalShell>;
}

export function TenantPortal({ binding }: { binding?: Binding }) {
  if (!binding || !matchesAssignment(binding.grant, binding.assignment)) return <Locked />;
  return <Protected binding={binding} />;
}

function Protected({ binding }: { binding: Binding }) {
  const [locked, setLocked] = useState<QuerySession>();
  const { session, close } = binding;
  const active = useRef<QuerySession | undefined>(undefined);
  useEffect(() => {
    active.current = session;
    function lock() { close(); setLocked(session); }
    function visibility() { if (document.hidden) lock(); }
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('rmz-tenant-lock') : undefined;
    channel?.addEventListener('message', lock);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', lock);
    window.addEventListener('offline', lock);
    if (document.hidden || !navigator.onLine) lock();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('offline', lock);
      window.removeEventListener('pagehide', lock);
      channel?.close();
      active.current = undefined;
      // Close an outgoing generation unless Strict Mode immediately reattached the same session.
      queueMicrotask(() => { if (active.current !== session) close(); });
    };
  }, [session, close]);
  if (locked === session) return <Locked />;
  return <QuerySessionProvider session={session}><Connected binding={binding} /></QuerySessionProvider>;
}

const permits = (scope: Scope, operation: OperationName) =>
  scope.authority.permissions.includes(operations[operation].permission);

function useScopedActions(scope: Scope) {
  const session = useQuerySession();
  function read<K extends Read>(operation: K) {
    return (input: Input<K>) => {
      if (!permits(scope, operation)) throw new ApiError('FORBIDDEN', 'scope');
      return session.read(operation, input);
    };
  }
  function write<K extends Write>(operation: K, execute: (command: Command<K>) => Promise<Output<K>>) {
    return async (command: Command<K>) => {
      if (!permits(scope, operation)) throw new ApiError('FORBIDDEN', 'scope');
      // Do not strand a journal slot on a locally invalid form.
      if (!operations[operation].input.safeParse(command.input).success) throw new ApiError('INVALID_INPUT', 'local');
      if (!session.guard(() => true)()) throw new ApiError('UNAUTHENTICATED', 'expired');
      await scope.reserve(command.idempotencyKey, operation);
      return execute(command);
    };
  }
  return { read, write };
}

function Connected({ binding }: { binding: Binding }) {
  const { assignment, grant, services } = binding;
  const identity = useGetIdentitySession({});
  const { read, write } = useScopedActions(binding);
  const primary = {
    importEmployees: write('importEmployees', useImportEmployees().mutateAsync),
    resolveImportRow: write('resolveImportRow', useResolveImportRow().mutateAsync),
    confirmEmployeeImport: write('confirmEmployeeImport', useConfirmEmployeeImport().mutateAsync),
    offboardEmployee: write('offboardEmployee', useOffboardEmployee().mutateAsync),
    approveVisitMember: write('approveVisitMember', useApproveVisitMember().mutateAsync),
    revokeVisitMember: write('revokeVisitMember', useRevokeVisitMember().mutateAsync),
    getEmployeeImport: read('getEmployeeImport'), getEmployeeDeparture: read('getEmployeeDeparture'),
    getIdentityOperation: read('getIdentityOperation'), listExpectedVisitors: read('listExpectedVisitors'),
    getScopedReport: read('getScopedReport'),
  };
  const extra = {
    getVisitorOperationStatus: read('getVisitorOperationStatus'),
    listActiveOffers: read('listActiveOffers'), getPublication: read('getPublication'),
    requestReportExport: write('requestReportExport', useRequestReportExport().mutateAsync),
    getReportExport: read('getReportExport'),
    claimReportDownload: write('claimReportDownload', useClaimReportDownload().mutateAsync),
    downloadReportExport: read('downloadReportExport'),
  };
  const current = identity.data;
  const a = grant.authority;
  const held = current?.grants.find(g => g.grantId === a.grantId && g.version === a.grantVersion
    && g.level === 3 && g.role === a.role && g.resourceId === a.resource && g.shiftId === a.shiftId);
  const [now, setNow] = useState(() => Date.now());
  const end = current ? Math.min(Date.parse(current.expiresAt),
    held?.endsAt ? Date.parse(held.endsAt) : Infinity) : 0;
  useEffect(() => {
    if (!end || end <= now) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(60_000, end - Date.now()));
    return () => window.clearTimeout(timer);
  }, [end, now]);
  if (!current || current.uid !== a.principal || current.sessionId !== a.sessionId
      || !held || end <= now || Date.parse(held.startsAt) > now) {
    return <Locked checking={identity.isPending} />;
  }
  const parking = services.parking ?? binding;
  const finance = services.finance ?? binding;
  const workplace = services.workplace ?? binding;
  const can = (operation: OperationName) => permits(
    operation in primary || operation in extra ? binding
      : operations[operation].permission.startsWith('mobility.') ? parking
        : operations[operation].permission.startsWith('payments-and-finance.') ? finance : workplace, operation);
  return <QuerySessionProvider session={parking.session}>
    <Parking scope={parking}>{bay =>
      <QuerySessionProvider session={finance.session}>
        <Finance scope={finance}>{credits =>
          <QuerySessionProvider session={workplace.session}>
            <Workplace scope={workplace}>{desk =>
              <Workspace assignment={assignment} can={can} employeeLogin={binding.employeeLogin} roster={binding.roster}
                recoverSubmission={binding.recoverSubmission} recoveryNotice={binding.recoveryNotice}
                acknowledgeImport={binding.acknowledgeImport}
                actions={{ ...primary, ...bay.actions, ...credits, ...desk.actions }}
                additional={{ ...extra, ...bay.additional, ...desk.additional }} />}
            </Workplace>
          </QuerySessionProvider>}
        </Finance>
      </QuerySessionProvider>}
    </Parking>
  </QuerySessionProvider>;
}

type Provider<T> = { scope: Scope; children: (value: T) => ReactNode };
function Parking({ scope, children }: Provider<{
  actions: Pick<Actions, 'getParkingAvailability' | 'getMobilityOperation' | 'setParkingAllocation'>;
  additional: Pick<Additional, 'listParkingBays' | 'assignParkingBay'>;
}>) {
  const { read, write } = useScopedActions(scope);
  return children({
    actions: { getParkingAvailability: read('getParkingAvailability'), getMobilityOperation: read('getMobilityOperation'),
      setParkingAllocation: write('setParkingAllocation', useSetParkingAllocation().mutateAsync) },
    additional: { listParkingBays: read('listParkingBays'),
      assignParkingBay: write('assignParkingBay', useAssignParkingBay().mutateAsync) },
  });
}

function Finance({ scope, children }: Provider<Pick<Actions, 'issueVoucher' | 'getFinanceOperation'>>) {
  const { read, write } = useScopedActions(scope);
  return children({ issueVoucher: write('issueVoucher', useIssueVoucher().mutateAsync),
    getFinanceOperation: read('getFinanceOperation') });
}

function Workplace({ scope, children }: Provider<{
  actions: Pick<Actions, 'createServiceRequest' | 'getServiceRequest'>;
  additional: Pick<Additional, 'listServiceRequests' | 'getWorkplaceOperation' | 'listHelpCases' | 'openHelpCase'
    | 'getHelpHistory' | 'replyToHelpCase' | 'submitRating' | 'getContentOperation'>;
}>) {
  const { read, write } = useScopedActions(scope);
  return children({
    actions: { createServiceRequest: write('createServiceRequest', useCreateServiceRequest().mutateAsync),
      getServiceRequest: read('getServiceRequest') },
    additional: {
      listServiceRequests: read('listServiceRequests'), getWorkplaceOperation: read('getWorkplaceOperation'),
      listHelpCases: read('listHelpCases'), getHelpHistory: read('getHelpHistory'),
      openHelpCase: write('openHelpCase', useOpenHelpCase().mutateAsync),
      replyToHelpCase: write('replyToHelpCase', useReplyToHelpCase().mutateAsync),
      submitRating: write('submitRating', useSubmitRating().mutateAsync), getContentOperation: read('getContentOperation'),
    },
  });
}
