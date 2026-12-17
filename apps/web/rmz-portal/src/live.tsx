'use client';

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '@rmz/api-clients';
import {
  QuerySessionProvider,
  useRevokeGrant, useCreateEmergencyBroadcast, useConfigureCampusAccess,
  useListVerificationCases, useRegisterTenant, useDecideVerification, useAssignOperatorDuty,
  useListHelpCases, useGetHelpHistory, useReplyToHelpCase, useResolveHelpCase, useGetServiceRequest,
  useReceiveParcelDraft, useAcceptParcelHandover, useOfferParcelHandover,
  useListServiceRequests, useListTowerBookings, useAssignServiceRequest,
  useListExpectedVisitors, useListParcels, useValidateCampusPass, useCheckInVisitor, useCheckOutVisitor, useLogParcel, useCollectParcel,
  useListIncidentAlerts, useGetPatrolRound,
  useGetRatingSummary, useGetFinanceTrace, useGetSecurityOverview, useGetIncident, useRecordIncidentResponse, useGetScopedReport,
  useGetSurveyResults, useRevisePublication,
  useCreatePublication, usePreviewPublication, useSchedulePublication, useWithdrawPublication,
  useGetPartnerTerms, useSetPartnerTerms, useGetPartnerPayouts, useOpenPayoutDispute, useResolvePayoutDispute,
  useGetDailyReconciliation, useGetReconciliationExceptions, useDocumentFinanceException, useCloseReconciliationDay,
} from '@rmz/query-hooks';
import { Action, PortalShell, Status } from '@rmz/web-ui';
import { PortalEntry } from './entry';
import { workspaces, type Panel } from './model';
import { Workspace } from './workspace';

import { command, permitted, type Binding, type Props } from './binding';
import { usePages } from './paging';
import { deskProofs } from './desk';
export { openWorkspace, type PortalAccess } from './binding';

function refresh(binding: Binding) {
  if (binding.onRefresh) binding.onRefresh();
  else window.location.reload();
}

function Reading({ binding, problem }: Props & { problem?: Error | null }) {
  const denied = problem instanceof ApiError && ['UNAUTHENTICATED', 'FORBIDDEN'].includes(problem.code);
  if (denied) return <PortalEntry />;
  return <PortalShell title={workspaces[binding.role][0]} eyebrow="Campus operations">
    {problem ? <>
      <Status state="error">Could not verify current records. Check any earlier submission before repeating it.</Status>
      <Action onClick={() => refresh(binding)}>Reload workspace</Action>
    </> : <Status state="loading">Checking the current assignment and records…</Status>}
  </PortalShell>;
}

function Show({ binding, data }: Props & { data: Panel }) {
  const { tenant, campus, resource } = binding.authority;
  return <Workspace data={data} binding={binding} scope={[campus, tenant, resource].join(' · ')}
    refresh={binding.session.guard(() => refresh(binding))}
    review={binding.journal?.review}
    controls={<Action tone="secondary" onClick={() => {
      binding.session.close();
      if (binding.onLock) binding.onLock();
      else window.location.replace('/');
    }}>Lock workspace</Action>} />;
}

// A campus grant cannot enumerate a tenant's verification cases.
function CampusControl({ binding }: Props) {
  const broadcast = useCreateEmergencyBroadcast();
  const { tenant, campus } = binding.authority;
  return <Show binding={binding} data={{
    role: 'site-admin', campusOnly: true, tenant, campus,
    createEmergencyBroadcast: command(binding, 'createEmergencyBroadcast', broadcast),
    getEmergencyBroadcast: input => binding.session.read('getEmergencyBroadcast', input),
  }} />;
}

function Site({ binding, siteTools }: Props & { siteTools?: ReactNode }) {
  const cases = usePages();
  const result = useListVerificationCases(cases.input);
  const register = useRegisterTenant();
  const decision = useDecideVerification();
  const duty = useAssignOperatorDuty();
  const revoke = useRevokeGrant();
  const rule = useConfigureCampusAccess();
  const broadcast = useCreateEmergencyBroadcast();
  const { tenant, campus, resource } = binding.authority;
  if (!result.data) return <Reading binding={binding} problem={result.error} />;
  return <Show binding={binding} data={{
    role: 'site-admin', tenant, campus, practice: binding.practice, siteSetup: binding.siteSetup, siteTools,
    configureCampusAccess: command(binding, 'configureCampusAccess', rule),
    revokeGrant: command(binding, 'revokeGrant', revoke, 'listVerificationCases'),
    createEmergencyBroadcast: resource === campus ? command(binding, 'createEmergencyBroadcast', broadcast) : undefined,
    getEmergencyBroadcast: resource === campus && permitted(binding, 'getEmergencyBroadcast')
      ? input => binding.session.read('getEmergencyBroadcast', input) : undefined,
    review: result.data, reviewPages: cases.controls('reviews', result.data.nextCursor), refreshReviews: result.refetch,
    registerTenant: command(binding, 'registerTenant', register),
    decideVerification: command(binding, 'decideVerification', decision, 'listVerificationCases'),
    assignOperatorDuty: command(binding, 'assignOperatorDuty', duty),
  }} />;
}

function Lobby({ binding }: Props) {
  const [closed, selectClosed] = useState<string>();
  const tickets = usePages();
  const rooms = usePages();
  const issues = useListServiceRequests({ openOnly: false, ...tickets.input });
  const eligible = permitted(binding, 'getRatingSummary');
  const requested = closed && issues.data?.requests.some(row => row.id === closed && row.state === 'CLOSED');
  const rating = useGetRatingSummary({ id: closed ?? 'unselected', kind: 'SERVICE' }, { enabled: !!requested && eligible });
  const bookings = useListTowerBookings({ id: binding.authority.resource, ...rooms.input });
  const assign = useAssignServiceRequest();
  const [request, inspect] = useState<string>();
  const [selected, open] = useState<string>();
  const canInspect = permitted(binding, 'getServiceRequest');
  const details = useGetServiceRequest({ id: request ?? 'unselected' },
    { enabled: !!request && canInspect && !!issues.data?.requests.some(row => row.id === request) });
  const canHelp = permitted(binding, 'listHelpCases');
  const canRead = canHelp && permitted(binding, 'getHelpHistory');
  const inbox = usePages();
  const threads = useListHelpCases(inbox.input, { enabled: canHelp });
  const messages = usePages(selected);
  const replies = useGetHelpHistory({ id: selected ?? 'unselected', ...messages.input },
    { enabled: canRead && !!selected && !!threads.data?.cases.some(row => row.id === selected) });
  const reply = useReplyToHelpCase();
  const resolve = useResolveHelpCase();
  if (requested && rating.error) return <Reading binding={binding} problem={rating.error} />;
  const failed = [issues.error, bookings.error].find(problem => problem instanceof ApiError &&
    ['UNAUTHENTICATED', 'FORBIDDEN'].includes(problem.code));
  if (failed || (!issues.data && !bookings.data)) {
    return <Reading binding={binding} problem={failed ?? issues.error ?? bookings.error} />;
  }
  if (issues.data?.requests.some(issue => issue.towerId !== binding.authority.resource)) return <PortalEntry />;
  return <Show binding={binding} data={{
    role: 'lobby-manager', issues: issues.data, bookings: bookings.data,
    retryRequests: issues.isError ? issues.refetch : undefined, retryBookings: bookings.isError ? bookings.refetch : undefined,
    cases: canHelp ? threads.data : undefined, helpUnavailable: canHelp && (threads.isError || replies.isError),
    casePages: inbox.controls('support cases', threads.data?.nextCursor), openHelp: canRead ? open : undefined,
    messagePages: messages.controls('messages', replies.data?.nextCursor),
    conversation: canRead && replies.data?.helpCase.id === selected ? replies.data : undefined,
    replyToHelpCase: command(binding, 'replyToHelpCase', reply, 'getHelpHistory', 'listHelpCases'),
    resolveHelpCase: command(binding, 'resolveHelpCase', resolve, 'getHelpHistory', 'listHelpCases'),
    inspectRequest: canInspect ? inspect : undefined,
    details: canInspect && details.data?.id === request && details.data?.towerId === binding.authority.resource ? details.data : undefined,
    issuePages: tickets.controls('requests', issues.data?.nextCursor), bookingPages: rooms.controls('bookings', bookings.data?.nextCursor),
    selectClosed: eligible ? selectClosed : undefined,
    rating: requested && rating.data?.kind === 'SERVICE' && rating.data.id === closed ? rating.data : undefined,
    assignServiceRequest: command(binding, 'assignServiceRequest', assign, 'listServiceRequests', 'getServiceRequest'),
  }} />;
}

function Desk({ binding }: Props) {
  const people = usePages();
  const parcelsPage = usePages();
  const visits = useListExpectedVisitors({ ...binding.window, ...people.input }, { poll: { kind: 'arrival', terminal: () => false } });
  const parcels = useListParcels(parcelsPage.input);
  const validate = command(binding, 'validateCampusPass', useValidateCampusPass());
  const arrival = useCheckInVisitor();
  const exit = useCheckOutVisitor();
  const receive = useLogParcel();
  const collect = useCollectParcel();
  const draft = useReceiveParcelDraft();
  const offer = useOfferParcelHandover();
  const accept = useAcceptParcelHandover();
  if (!visits.data || !parcels.data || visits.isError || parcels.isError) {
    return <Reading binding={binding} problem={visits.error ?? parcels.error} />;
  }
  return <Show binding={binding} data={{
    role: 'reception', visits: visits.data, parcels: parcels.data,
    visitPages: people.controls('visits', visits.data.nextCursor), parcelPages: parcelsPage.controls('parcels', parcels.data.nextCursor),
    ...deskProofs(binding, validate),
    refreshParcels: parcels.refetch,
    onVisitChanged: binding.onVisitChanged,
    receiveParcelDraft: command(binding, 'receiveParcelDraft', draft, 'listParcels'),
    offerParcelHandover: command(binding, 'offerParcelHandover', offer, 'listParcels'),
    acceptParcelHandover: command(binding, 'acceptParcelHandover', accept, 'listParcels'),
    checkInVisitor: command(binding, 'checkInVisitor', arrival, 'listExpectedVisitors'),
    checkOutVisitor: command(binding, 'checkOutVisitor', exit, 'listExpectedVisitors'),
    logParcel: command(binding, 'logParcel', receive, 'listParcels'),
    collectParcel: command(binding, 'collectParcel', collect, 'listParcels'),
  }} />;
}

function Supervisor({ binding }: Props) {
  const [selected, select] = useState<string>();
  const rounds = usePages();
  const overview = useGetSecurityOverview({ day: binding.businessDay, ...rounds.input },
    { poll: { kind: 'sos', terminal: () => false } });
  const [round, choose] = useState<string>();
  const canReview = permitted(binding, 'getPatrolRound');
  const patrol = useGetPatrolRound({ id: round ?? 'unselected' }, {
    enabled: canReview && !!round && !!overview.data?.rows.some(row => row.kind === 'ROUND' && row.roundId === round),
  });
  const inbox = usePages();
  const canSee = permitted(binding, 'listIncidentAlerts');
  const alerts = useListIncidentAlerts(inbox.input, { enabled: canSee, poll: { kind: 'sos', terminal: () => false } });
  const incidents = overview.data?.rows.filter(row => row.kind === 'INCIDENT');
  const id = alerts.data?.alerts.find(alert => alert.incidentId === selected)?.incidentId
    ?? incidents?.find(row => row.incident.incidentId === selected)?.incident.incidentId
    ?? alerts.data?.alerts[0]?.incidentId ?? incidents?.[0]?.incident.incidentId;
  const details = permitted(binding, 'getIncident') && !!id;
  const history = usePages(id);
  const record = useGetIncident({ id: id ?? 'unselected', ...history.input }, {
    enabled: details, poll: { kind: 'sos', terminal: value => value.state === 'CLOSED' },
  });
  const respond = useRecordIncidentResponse();
  const permittedReport = permitted(binding, 'getScopedReport');
  const report = useGetScopedReport({ day: binding.businessDay, type: 'SECURITY_DAILY' }, { enabled: permittedReport });
  if (!overview.data || (details && record.error)) return <Reading binding={binding} problem={overview.error ?? record.error} />;
  if (overview.data.day !== binding.businessDay || (permittedReport && report.data &&
      (report.data.day !== binding.businessDay || report.data.result.type !== 'SECURITY_DAILY'))) return <PortalEntry />;
  return <Show binding={binding} data={{
    role: 'supervisor', overviewPages: rounds.controls('coverage', overview.data.nextCursor),
    round: canReview && patrol.data?.roundId === round ? patrol.data : undefined,
    inspectRound: canReview ? choose : undefined, alerts: canSee ? alerts.data : undefined,
    alertFailure: canSee && alerts.isError, alertPages: inbox.controls('active calls', alerts.data?.nextCursor),
    historyPages: history.controls('responses', record.data?.nextCursor), overview: overview.data, selectIncident: details ? select : undefined,
    report: permittedReport ? report.data : undefined,
    retryReport: permittedReport && report.isError ? report.refetch : undefined,
    history: details && record.data?.incidentId === id ? record.data : undefined,
    recordIncidentResponse: command(binding, 'recordIncidentResponse', respond, 'getSecurityOverview', 'getIncident', 'listIncidentAlerts'),
  }} />;
}

function Publisher({ binding }: Props) {
  const [id, setId] = useState(binding.publicationId);
  const [withdrawn, showWithdrawal] = useState<string>();
  // The mutation invalidates all observed reads when it commits. Suspend
  // this item's observers first so they cannot re-request a withdrawn post.
  // A failed withdrawal re-enables them and still reaches the normal error UI.
  const [withdrawing, markWithdrawal] = useState<string>();
  const observe = !!id && id !== withdrawing;
  const preview = usePreviewPublication({ id: id ?? 'unselected' }, { enabled: observe });
  const metrics = observe && preview.data?.id === id && permitted(binding, 'getScopedReport');
  const report = useGetScopedReport({
    day: binding.businessDay, type: 'CONTENT_ENGAGEMENT', itemId: id,
  }, { enabled: metrics });
  const save = command(binding, 'createPublication', useCreatePublication());
  const schedule = useSchedulePublication();
  const revise = useRevisePublication();
  const withdraw = command(binding, 'withdrawPublication', useWithdrawPublication(), 'previewPublication', 'getScopedReport', 'getSurveyResults');
  const kind = preview.data?.draft.content.kind;
  const canRead = observe && (kind === 'POLL' || kind === 'SURVEY') && permitted(binding, 'getSurveyResults');
  const votes = useGetSurveyResults({ id: id ?? 'unselected' }, { enabled: canRead });
  if (id && !preview.data) return <Reading binding={binding} problem={preview.error} />;
  if (preview.data && preview.data.id !== id) return <PortalEntry />;
  if (metrics && report.data && (report.data.day !== binding.businessDay ||
    report.data.result.type !== 'CONTENT_ENGAGEMENT' || report.data.result.publicationId !== id)) return <PortalEntry />;
  return <Show binding={binding} data={{
    role: 'content', audience: binding.authority.tenant + ' · ' + binding.authority.campus,
    publication: preview.data, report: metrics ? report.data : undefined, withdrawn,
    retryReport: metrics && report.isError ? report.refetch : undefined,
    selectPublication: next => { setId(next); showWithdrawal(undefined); },
    createPublication: save ? async input => {
      const record = await save(input);
      showWithdrawal(undefined);
      setId(record.id);
      return record;
    } : undefined,
    survey: canRead && votes.data?.id === id && votes.data?.version === preview.data?.version ? votes.data : undefined,
    revisePublication: preview.data?.state !== 'SCHEDULED' || permitted(binding, 'schedulePublication')
      ? command(binding, 'revisePublication', revise, 'previewPublication', 'getSurveyResults', 'getScopedReport') : undefined,
    schedulePublication: command(binding, 'schedulePublication', schedule, 'previewPublication', 'getScopedReport'),
    withdrawPublication: withdraw ? async input => {
      markWithdrawal(input.id);
      try {
        const result = await withdraw(input);
        showWithdrawal(result.id);
        setId(current => current === result.id ? undefined : current);
        return result;
      } finally {
        markWithdrawal(undefined);
      }
    } : undefined,
  }} />;
}

function Finance({ binding }: Props) {
  const [day, selectDay] = useState(binding.businessDay);
  // Changing day drops cursors, selected evidence and pending closure confirmations together.
  return <FinanceDay key={day} binding={binding} businessDay={day} selectDay={selectDay} />;
}

function FinanceDay({ binding, businessDay, selectDay }: Props & { businessDay: string; selectDay: (day: string) => void }) {
  const selection = { businessDay };
  const [partner, selectPartner] = useState<string>();
  const canTerms = permitted(binding, 'getPartnerTerms');
  const canPayout = permitted(binding, 'getPartnerPayouts');
  const account = { id: partner ?? 'unselected' };
  const statements = usePages(partner);
  const terms = useGetPartnerTerms(account, { enabled: !!partner && canTerms });
  const payouts = useGetPartnerPayouts({ ...account, ...statements.input }, { enabled: !!partner && canPayout });
  const revise = useSetPartnerTerms();
  const dispute = useOpenPayoutDispute();
  const settle = useResolvePayoutDispute();
  const ledger = useGetDailyReconciliation(selection);
  const metrics = permitted(binding, 'getScopedReport');
  const report = useGetScopedReport({ day: businessDay, type: 'FINANCE_DAILY' }, { enabled: metrics });
  const cases = usePages();
  const exceptions = useGetReconciliationExceptions({ ...selection, ...cases.input });
  const [target, selectTrace] = useState<{ id: string; payoutId?: string; partner?: string }>();
  const selected = target?.id;
  const canTrace = permitted(binding, 'getFinanceTrace');
  const visible = target && (target.payoutId
    ? canPayout && partner && target.partner === partner &&
      payouts.data?.items.some(row => row.payoutId === target.payoutId && row.obligationId === selected)
    : exceptions.data?.items.some(row => row.obligationId === selected));
  const legs = usePages([selected, target?.payoutId, target?.partner].join('/'));
  const trace = useGetFinanceTrace({ id: selected ?? 'unselected', ...legs.input }, { enabled: canTrace && !!visible });
  const document = useDocumentFinanceException();
  const close = useCloseReconciliationDay();
  if (visible && trace.error) return <Reading binding={binding} problem={trace.error} />;
  if (visible && trace.data && trace.data.obligation.obligationId !== selected) return <PortalEntry />;
  if (!ledger.data || !exceptions.data) return <Reading binding={binding} problem={ledger.error ?? exceptions.error} />;
  if (ledger.data.businessDay !== businessDay || (metrics && report.data &&
    (report.data.day !== businessDay || report.data.result.type !== 'FINANCE_DAILY'))) return <PortalEntry />;
  return <Show binding={binding} data={{
    role: 'finance', report: metrics ? report.data : undefined, ledger: ledger.data, exceptions: exceptions.data,
    dayPicker: { today: binding.businessDay, select: selectDay },
    retryReport: metrics && report.isError ? report.refetch : undefined,
    partner, selectPartner: canTerms || canPayout ? next => {
      if (partner !== next && target?.payoutId) selectTrace(undefined);
      selectPartner(next);
    } : undefined,
    refreshFinance: async () => {
      const checks: Promise<unknown>[] = [ledger.refetch(), exceptions.refetch()];
      if (metrics) checks.push(report.refetch());
      if (partner && canPayout) checks.push(payouts.refetch());
      if (partner && canTerms) checks.push(terms.refetch());
      if (visible && canTrace) checks.push(trace.refetch());
      await Promise.all(checks);
    },
    terms: canTerms && partner && terms.data?.partnerId === partner ? terms.data : undefined,
    accountError: terms.isError || payouts.isError,
    payouts: canPayout && partner ? payouts.data : undefined,
    payoutPages: statements.controls('payouts', payouts.data?.nextCursor),
    getRefund: permitted(binding, 'getRefund') ? input => binding.session.read('getRefund', input) : undefined,
    getPartnerTerms: canTerms ? input => binding.session.read('getPartnerTerms', input) : undefined,
    setPartnerTerms: command(binding, 'setPartnerTerms', revise, 'getPartnerTerms'),
    openPayoutDispute: command(binding, 'openPayoutDispute', dispute, 'getPartnerPayouts',
      'getReconciliationExceptions', 'getDailyReconciliation', 'getScopedReport'),
    resolvePayoutDispute: command(binding, 'resolvePayoutDispute', settle, 'getPartnerPayouts',
      'getReconciliationExceptions', 'getDailyReconciliation', 'getScopedReport'),
    exceptionPages: cases.controls('exceptions', exceptions.data.nextCursor), tracePages: legs.controls('entries', trace.data?.nextCursor),
    selectTrace: canTrace ? (id, payoutId) => selectTrace({ id, payoutId, partner: payoutId ? partner : undefined }) : undefined,
    tracePayout: target?.payoutId,
    trace: visible && trace.data?.obligation.obligationId === selected ? trace.data : undefined,
    documentFinanceException: command(binding, 'documentFinanceException', document, 'getReconciliationExceptions', 'getDailyReconciliation', 'getScopedReport'),
    closeReconciliationDay: command(binding, 'closeReconciliationDay', close, 'getDailyReconciliation', 'getScopedReport'),
  }} />;
}

const panels = { 'site-admin': Site, 'lobby-manager': Lobby, reception: Desk, supervisor: Supervisor, content: Publisher, finance: Finance };

export function ConnectedPortal({ binding, previewLink = false, siteTools }: {
  binding: Binding | null; previewLink?: boolean; siteTools?: ReactNode;
}) {
  const [locked, setLocked] = useState<Binding>();
  const mounted = useRef<{ binding: Binding | null } | null>(null);
  useLayoutEffect(() => {
    // Fence the outgoing session before paint. Development Strict Mode remounts
    // the same binding synchronously, so defer final unmount disposal one turn.
    if (mounted.current?.binding !== binding) mounted.current?.binding?.session.close();
    const entry = { binding };
    mounted.current = entry;
    return () => queueMicrotask(() => {
      if (mounted.current === entry) binding?.session.close();
    });
  }, [binding]);
  useEffect(() => {
    if (!binding) return;
    function lock() {
      if (!binding) return;
      binding.session.close();
      setLocked(binding);
    }
    function onVisibility() {
      if (document.hidden) lock();
    }
    window.addEventListener('pagehide', lock);
    window.addEventListener('offline', lock);
    document.addEventListener('visibilitychange', onVisibility);
    if (document.hidden || navigator.onLine === false) lock();
    return () => {
      window.removeEventListener('pagehide', lock);
      window.removeEventListener('offline', lock);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [binding]);
  if (!binding || binding === locked || !binding.api.matches(binding.authority) || binding.role !== binding.authority.role) {
    return <PortalEntry previewLink={previewLink} />;
  }
  const PanelView = binding.role === 'site-admin' && binding.authority.resource === binding.authority.campus &&
    !permitted(binding, 'listVerificationCases') ? CampusControl : panels[binding.role];
  return <QuerySessionProvider session={binding.session}>
    <PanelView binding={binding} siteTools={binding.role === 'site-admin' && binding.journal ? siteTools : undefined} />
  </QuerySessionProvider>;
}
