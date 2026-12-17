'use client';

import { ApiError, type ApiClient } from '@rmz/api-clients';
import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import {
  createQuerySession, QuerySessionProvider, useQuerySession,
  useCreatePublication, useSchedulePublication, useRequestReportExport,
  useValidateEventTicket, useWithdrawPublication, type Command,
} from '@rmz/query-hooks';
import { Card, Status } from '@rmz/web-ui';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AssignedDoor, matchesDoor } from './admissions';
import { Admission, Offers, Submit, type Listing, type Venue } from './forms';
import { LiveEvents, LiveOrders, LivePayouts, LiveTerms, OutletDetails } from './live-lists';
import { Entry, Workspace } from './portal';
import { DailyReport, ReportExport, type ExportJob, type ExportView, type RequestExport } from './reports';

type Write = 'createPublication' | 'schedulePublication' | 'withdrawPublication' |
  'createCampusEvent' | 'cancelCampusEvent' | 'validateEventTicket' | 'redeemFoodPickup';
type Reference = { operation: Write; id: string } | ExportJob;
export type Run = <K extends Write>(
  operation: K, input: Input<K>, execute: (command: Command<K>) => Promise<Output<K>>,
  matches?: (result: Output<K>) => boolean,
) => Promise<Output<K>>;

// The host supplies a single verified browser scope and a protected, scope-bound
// pending-reference journal. None of these bindings are derived from route input.
type Options = {
  grant: Authority; api: ApiClient; name: string; campus: string;
  venues?: Venue[];
  /** Restrict the form to free admission. The server enforces the same policy. */
  freeEventsOnly?: boolean;
  /** The synthetic POS and fixed ticket price are opt-in evaluation facilities. */
  pilot?: { ticketPricePaise: number };
  scanner?: { venueId: string; door: Venue['doors'][number]; read: (signal: AbortSignal) => Promise<string> };
  reader?: { event: Listing; door: Venue['doors'][number]; read: () => Promise<string>; alternative?: () => Promise<string> };
  journal?: {
    pending?: Reference;
    reserve: (ref: Reference) => Promise<void>;
    resolve: (ref: Reference) => Promise<void>;
    acknowledgeRefusal?: (ref: Reference) => Promise<boolean>;
  };
};

export function bindPartner({ grant, api, ...details }: Options) {
  if (!api.matches(grant) || (grant.role !== 'outlet' && grant.role !== 'organiser')) return;
  const session = createQuerySession(grant, api);
  const permitted = new Set(grant.permissions);
  return {
    ...details, session, role: grant.role, id: grant.resource, onShift: !!grant.shiftId,
    scanner: details.scanner && { ...details.scanner, door: { ...details.scanner.door } },
    venues: details.venues?.map(venue => ({ ...venue, doors: venue.doors.map(door => ({ ...door })) })),
    reader: details.reader && {
      ...details.reader, event: { ...details.reader.event, doorIds: [...details.reader.event.doorIds] },
      door: { ...details.reader.door },
    },
    active: () => api.matches(grant),
    can: (...names: OperationName[]) => names.every(name => permitted.has(operations[name].permission)),
  };
}
export type Binding = NonNullable<ReturnType<typeof bindPartner>>;

function LiveOffers({ partner, run }: { partner: Binding; run: Run }) {
  const query = useQuerySession();
  const create = useCreatePublication();
  const schedule = useSchedulePublication();
  const withdraw = useWithdrawPublication();
  // A preview read can fail after the writer has acknowledged creation.
  // Reuse only that draft's receipt, within this editor and grant generation.
  const saved = useRef<{ key: string; receipt: Output<'createPublication'> } | undefined>(undefined);
  return <Offers outlet={partner.id} publish={async (input, timing) => {
    const draft = saved.current?.key === input.publicationKey ? saved.current.receipt :
      await run('createPublication', input, create.mutateAsync);
    saved.current = { key: input.publicationKey, receipt: draft };
    const preview = await query.read('previewPublication', { id: draft.id });
    const content = preview.draft.content;
    if (preview.state !== 'DRAFT' || preview.id !== draft.id || preview.version !== draft.version ||
      content.kind !== 'OFFER' || content.sponsor.kind !== 'OUTLET' || content.sponsor.outletId !== partner.id ||
      input.draft.content.kind !== 'OFFER' || preview.draft.title !== input.draft.title || content.terms !== input.draft.content.terms) {
      throw new ApiError('VERSION_CONFLICT', 'preview');
    }
    return run('schedulePublication', { ...timing, id: draft.id, expectedVersion: preview.version }, schedule.mutateAsync,
      result => result.id === draft.id && result.version > draft.version);
  }} withdraw={partner.can('withdrawPublication') ? input => run('withdrawPublication', input, withdraw.mutateAsync,
    result => result.id === input.id && result.version > input.expectedVersion) : undefined} />;
}

export function PartnerPortal({ partner, preview = false }: { partner?: Binding; preview?: boolean }) {
  const [locked, lock] = useState<Binding>();
  const last = useRef(partner);
  const mounted = useRef<Binding | undefined>(undefined);
  useLayoutEffect(() => {
    if (last.current !== partner) last.current?.session.close();
    last.current = partner;
    mounted.current = partner;
    return () => {
      mounted.current = undefined;
      // React Strict Mode can immediately reattach the same session.
      queueMicrotask(() => { if (mounted.current !== partner) partner?.session.close(); });
    };
  }, [partner]);
  useEffect(() => {
    if (!partner) return;
    function stop() {
      partner?.session.close();
      lock(partner);
    }
    function hide() { if (document.hidden) stop(); }
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('rmz-partner-lock') : undefined;
    channel?.addEventListener('message', stop);
    window.addEventListener('offline', stop);
    window.addEventListener('pagehide', stop);
    document.addEventListener('visibilitychange', hide);
    if (document.hidden || !navigator.onLine) stop();
    return () => {
      channel?.close();
      window.removeEventListener('offline', stop);
      window.removeEventListener('pagehide', stop);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [partner]);
  if (!partner || locked === partner || !partner.active()) return <Entry preview={preview} />;
  return <QuerySessionProvider session={partner.session}><Connected partner={partner} /></QuerySessionProvider>;
}

function LiveDoor({ partner, run, closed, clear }: { partner: Binding; run: Run; closed: boolean; clear: () => void }) {
  const validate = useValidateEventTicket();
  const reader = partner.reader;
  if (!reader || !partner.journal) return <Status state="offline">Reader unavailable. Use a staffed campus entrance.</Status>;
  if (closed) return <Status state="denied">Event cancelled. Doors are closed.</Status>;
  const begin = (read: () => Promise<string>) => () => {
    clear();
    return read();
  };
  return <Admission listing={reader.event} door={reader.door} read={begin(reader.read)}
    accessibleRead={reader.alternative && begin(reader.alternative)}
    validate={input => run('validateEventTicket', input, validate.mutateAsync, result => result.eventId === input.eventId)} />;
}

function Connected({ partner }: { partner: Binding }) {
  const query = useQuerySession();
  const startExport = useRequestReportExport();
  const { can, journal } = partner;
  const [pending, setPending] = useState(journal?.pending);
  const [view, setView] = useState<ExportView>();
  const [notice, setNotice] = useState('');
  const [doorClosed, closeDoor] = useState(false);
  const locked = useRef(!!pending);
  const expectedResource = useRef<string | undefined>(undefined);
  const active = query.guard(() => partner.active() && navigator.onLine && !document.hidden);
  const outlet = partner.role === 'outlet';
  function check() {
    if (!active()) throw new ApiError('UNAUTHENTICATED', 'session');
  }
  async function reserve(ref: Reference) {
    check();
    if (locked.current || !journal || !can(ref.operation)) throw new ApiError('UNAVAILABLE', 'session');
    locked.current = true;
    setNotice('');
    try {
      await journal.reserve(ref);
    } catch {
      locked.current = false;
      throw new ApiError('UNAVAILABLE', 'journal');
    }
    check();
  }
  function release() {
    check();
    locked.current = false;
    expectedResource.current = undefined;
    setPending(undefined);
    setView(undefined);
  }
  async function resolve(ref: Reference) {
    check();
    await journal!.resolve(ref);
    release();
  }
  async function failed(ref: Reference, reason: unknown) {
    if (!active()) return;
    if (reason instanceof ApiError && reason.code !== 'UNKNOWN_OUTCOME') {
      try {
        if (!journal?.acknowledgeRefusal) return await resolve(ref);
        if (await journal.acknowledgeRefusal(ref)) return release();
      } catch { /* Keep the original reference on journal failure. */ }
    }
    if (active()) setPending(ref);
  }
  const run: Run = async (operation, input, execute, matches) => {
    const ref = { operation, id: crypto.randomUUID() };
    await reserve(ref);
    if (operation === 'redeemFoodPickup' && 'id' in input) expectedResource.current = input.id;
    if (operation === 'validateEventTicket' && 'eventId' in input) expectedResource.current = input.eventId;
    let result;
    try {
      check();
      result = await execute({ input, idempotencyKey: ref.id });
      if (matches && !matches(result)) throw new ApiError('UNKNOWN_OUTCOME', 'receipt');
    } catch (reason) {
      await failed(ref, reason);
      throw reason;
    }
    try {
      if (operation === 'cancelCampusEvent' && 'id' in result && result.id === partner.reader?.event.id) closeDoor(true);
      await resolve(ref);
    } catch (reason) {
      if (active()) setPending(ref);
      throw reason;
    }
    return result;
  };

  const mayExport = journal && can('getScopedReport', 'requestReportExport', 'getReportExport', 'claimReportDownload', 'downloadReportExport');
  const request: RequestExport | undefined = mayExport ? async (selection, snapshotVersion, label) => {
    const ref: ExportJob = { operation: 'requestReportExport', id: crypto.randomUUID() };
    await reserve(ref);
    check();
    setView({ label, snapshotVersion });
    try {
      const queued = await startExport.mutateAsync({
        input: { ...selection, snapshotVersion, exportId: ref.id }, idempotencyKey: ref.id,
      });
      check();
      if (queued.exportId !== ref.id || queued.snapshotVersion !== snapshotVersion) throw new ApiError('UNKNOWN_OUTCOME', 'export');
      setView({ label, snapshotVersion, queued });
      setPending(ref);
    } catch (reason) {
      await failed(ref, reason);
      throw reason;
    }
  } : undefined;

  async function lookup(ref: Exclude<Reference, ExportJob>) {
    check();
    const { id, operation } = ref;
    if (can(operation) && await journal?.acknowledgeRefusal?.(ref)) {
      release();
      setNotice('The earlier request was rejected. Check the current record before starting again.');
      return;
    }
    if (operation === 'redeemFoodPickup') {
      if (!outlet || !partner.pilot || !partner.onShift || !can(operation, 'getFoodOperation', 'listOutletOrders')) {
        throw new ApiError('FORBIDDEN', 'assignment');
      }
      const receipt = await query.read('getFoodOperation', { id });
      check();
      if (receipt.operationId !== id || receipt.outcome !== 'COMMITTED' ||
          (expectedResource.current && expectedResource.current !== receipt.resourceId)) {
        setNotice('No matching collection receipt. Keep the order at the counter and ask the outlet lead to review it.');
        return;
      }
      await resolve(ref);
      setNotice('Collection already recorded for ' + receipt.resourceId + '. Do not hand out a second order.');
      return;
    }
    const publication = operation === 'createPublication' || operation === 'withdrawPublication' || operation === 'schedulePublication';
    if (publication !== outlet || !can(operation, publication ? 'getContentOperation' : 'getEventOperation') ||
        (operation === 'validateEventTicket' && (!(partner.reader || partner.scanner) || !partner.onShift))) {
      throw new ApiError('FORBIDDEN', 'assignment');
    }
    const receipt = publication ? await query.read('getContentOperation', { id, operation }) :
      await query.read('getEventOperation', { id, operation });
    check();
    const { outcome } = receipt;
    if ('id' in receipt && receipt.id !== id) throw new ApiError('VERSION_CONFLICT', 'operation');
    if (operation === 'validateEventTicket' && (outcome.status !== 'SCANNED' ||
        (expectedResource.current && expectedResource.current !== outcome.eventId) ||
        !(partner.reader ? outcome.eventId === partner.reader.event.id : await matchesDoor(partner, outcome.eventId)))) {
      setNotice('No matching door decision. Keep admission on hold and contact the event lead.');
      return;
    }
    if (operation !== 'validateEventTicket' && outcome.status !== 'COMMITTED') {
      setNotice('No final decision yet. Keep the original reference with the campus team.');
      return;
    }
    await resolve(ref);
    if (outcome.status === 'SCANNED') {
      setNotice((outcome.decision === 'DUPLICATE' ? 'Earlier scan was a duplicate.' : 'Earlier admission confirmed.') +
        ' Event ' + outcome.eventId + '. Do not admit a second time.');
    } else if (outcome.status === 'COMMITTED') {
      if ('resourceId' in outcome && operation === 'cancelCampusEvent' && outcome.resourceId === partner.reader?.event.id) closeDoor(true);
      setNotice(operation === 'createPublication' ? 'Offer draft recorded. Check the draft with the campus team before scheduling.' :
        'The earlier change was recorded. Refresh the original record.');
    }
  }

  const pages: { title: string; content: ReactNode }[] = [];
  if (outlet && partner.onShift && can('listOutletOrders')) pages.push({ title: 'Orders', content: <LiveOrders partner={partner} run={run} /> });
  else if (outlet && (can('listRetailListings') || (partner.onShift && can('getOutletStock')))) {
    pages.push({ title: 'Outlet', content: <Card title="Outlet details"><OutletDetails partner={partner} /></Card> });
  }
  if (outlet && journal && can('createPublication', 'previewPublication', 'schedulePublication', 'getContentOperation')) {
    pages.push({ title: 'Offers', content: <LiveOffers partner={partner} run={run} /> });
  }
  if (outlet && can('getScopedReport')) pages.push({ title: 'Sales', content: <DailyReport partner={partner} request={request} /> });
  if (!outlet && can('listCampusEvents')) pages.push({ title: 'Events', content: <LiveEvents partner={partner} run={run} request={request} /> });
  if (!outlet && partner.onShift && can('validateEventTicket', 'getEventOperation')) {
    pages.push({ title: 'Admissions', content: partner.scanner && journal && can('listCampusEvents')
      ? <AssignedDoor partner={partner} scanner={partner.scanner} run={run} clear={() => setNotice('')} />
      : <LiveDoor partner={partner} run={run} closed={doorClosed} clear={() => setNotice('')} /> });
  }
  const terms = can(outlet ? 'getPartnerTerms' : 'getOrganiserTerms');
  if (can('getPartnerPayouts') || terms) {
    pages.push({ title: can('getPartnerPayouts') ? 'Payouts' : 'Terms', content: <>
      {can('getPartnerPayouts') && <LivePayouts partner={partner} />}
      {terms && <LiveTerms partner={partner} />}
    </> });
  }
  return <Workspace name={partner.name} campus={partner.campus} duty={outlet ? 'Outlet partner' : 'Event partner'}
    actions={notice && <Status state="default">{notice}</Status>}
    pages={!pending ? pages : pending.operation === 'requestReportExport' ? [{ title: 'Report export',
      content: mayExport ? <ReportExport job={pending} view={view} finish={() => resolve(pending)} /> :
        <Status state="denied">Contact your campus administrator about the earlier export.</Status> }] :
      [{ title: 'Check status', content: <>
        <Status state="pending">Confirmation is missing. Keep the transaction on hold. {pending.operation === 'redeemFoodPickup' ?
          'Keep the order at the counter. Do not enter another code.' : 'Do not admit or repeat the action.'}</Status>
        <Submit label="Check original status" run={() => lookup(pending)} />
      </> }]} />;
}
