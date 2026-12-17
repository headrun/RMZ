import { useContext, useEffect, useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { ArrowLeft, FileCheck2, MapPin } from 'lucide-react-native';
import { SpecularButton } from '@rmz/mobile-design-system';
import { ApiError } from '@rmz/api-clients';
import { id, operations, type Output } from '@rmz/contracts';
import { useOperationalAuthority } from '@rmz/mobile-auth-session';
import { useCloseRepair, useGetRatingSummary, useGetServiceRequest, useQuerySession,
  useUpdateRepairProgress } from '@rmz/query-hooks';
import { ProofContext, type ActiveShift, type ProofSelection } from './device';
import { Action, colors, Heading, Notes, ReadError, spacing, Status, stroke, styles, success } from './ui';
import { Timing } from './Queue';

type Job = Output<'getServiceRequest'>;
type Receipt = Output<'closeRepair'>;

function Feedback({ job }: { job: Job }) {
  const summary = useGetRatingSummary({ id: job.id, kind: 'SERVICE' });
  if (summary.isPending) return <Status>Checking feedback…</Status>;
  const rating = summary.data;
  if (summary.isError || !rating || rating.id !== job.id || rating.kind !== 'SERVICE') {
    return <ReadError error={summary.error} retry={summary.refetch} />;
  }
  return <View style={styles.inside}>
    <Text style={styles.badge}>Requester feedback</Text>
    <Text style={styles.heading}>{rating.count ?
      (rating.scoreSum / rating.count).toFixed(1) + ' out of 5' : 'No rating yet'}</Text>
    <Action label="Refresh feedback" disabled={summary.isFetching}
      onPress={() => { void summary.refetch().catch(() => {}); }} />
  </View>;
}

function WorkForm({ job, session, onUnknown, onConfirmed }: {
  job: Job; session: ActiveShift; onUnknown(): void; onConfirmed(receipt: Receipt): void;
}) {
  const authority = useOperationalAuthority();
  const proof = useContext(ProofContext);
  const progress = useUpdateRepairProgress();
  const close = useCloseRepair();
  const queries = useQuerySession();
  const [notes, setNotes] = useState('');
  const [resolution, setResolution] = useState('');
  const [attachment, setAttachment] = useState<ProofSelection>();
  const [activity, setActivity] = useState('');
  const busy = !!activity;
  const [notice, setNotice] = useState('');
  const pending = useRef<AbortController | null>(null);
  const canProgress = authority.permissions.includes(operations.updateRepairProgress.permission);
  const canClose = authority.permissions.includes(operations.closeRepair.permission);
  useEffect(() => () => pending.current?.abort(), []);

  async function run(message: string, action: (signal: AbortSignal) => Promise<void>) {
    if (pending.current || !session.isCurrent()) return;
    const local = new AbortController();
    pending.current = local;
    const abort = () => local.abort();
    session.signal.addEventListener('abort', abort, { once: true });
    setActivity(message);
    setNotice('');
    try {
      await action(local.signal);
    } catch (error) {
      if (local.signal.aborted || !session.isCurrent()) return;
      setNotice(error instanceof ApiError ? error.message + ' Reference ' + error.correlationId :
        'Unable to confirm this action. Check your connection or ask your shift lead.');
    } finally {
      session.signal.removeEventListener('abort', abort);
      pending.current = null;
      if (!local.signal.aborted && session.isCurrent()) setActivity('');
    }
  }

  async function attach(signal: AbortSignal, upload = false) {
    if (!proof || !canClose || job.state !== 'IN_PROGRESS') return;
    setAttachment(undefined);
    const target = { requestId: job.id, expectedVersion: job.version, authority, signal };
    const selected = upload ? await proof.uploadWorkPhoto?.(target) : await proof.selectAndUpload(target);
    if (signal.aborted || !session.isCurrent()) return;
    if (!selected) {
      setNotice(upload ? 'No work photo selected. The repair is still open.' :
        'No proof attached. Choose an approved file or ask your shift lead.');
      return;
    }
    const current = await queries.read('getServiceRequest', { id: job.id });
    if (signal.aborted || !session.isCurrent()) return;
    if (current.id !== job.id || current.version !== job.version || current.assigneeId !== authority.principal ||
        current.towerId !== authority.resource || current.state !== 'IN_PROGRESS' ||
        selected.requestId !== job.id || selected.expectedVersion !== job.version || (upload && !selected.repairPhotoRef) ||
        !id.safeParse(selected.proofRef).success || !id.optional().safeParse(selected.repairPhotoRef).success) {
      setNotice('The job or proof has changed. Reopen the assignment before continuing.');
      return;
    }
    setAttachment(selected);
  }

  async function save(kind: 'progress' | 'close', signal: AbortSignal) {
    if (kind === 'progress' ? !canProgress || !notes.trim() :
        !canClose || !attachment || !resolution.trim() || job.state !== 'IN_PROGRESS') return;
    const key = kind === 'progress' ? 'updateRepairProgress' : 'closeRepair';
    const stamp = { id: job.id, expectedVersion: job.version };
    const outcome = await session.submit({ operation: operations[key].permission, businessRef: job.id },
      async (idempotencyKey, abort) => {
        if (signal.aborted) throw new Error('This job is no longer displayed');
        try {
          const args = { idempotencyKey, signal: abort };
          const receipt = kind === 'progress' ?
            await progress.mutateAsync({ ...args, input: { ...stamp, progress: notes.trim() } }) :
            await close.mutateAsync({ ...args, input: {
              ...stamp, resolution: resolution.trim(),
              proofRef: attachment!.proofRef, repairPhotoRef: attachment!.repairPhotoRef,
            } });
          if (receipt.id !== job.id || receipt.version <= job.version || receipt.towerId !== authority.resource ||
              receipt.state !== (kind === 'progress' ? 'IN_PROGRESS' : 'CLOSED')) throw new Error('Unverified receipt');
          return { receipt };
        } catch (error) {
          if (error instanceof ApiError && error.retry === 'NEVER' && error.status < 500) return { error };
          throw error;
        }
      });
    if (!session.isCurrent()) return;
    if (outcome.state === 'confirmed') {
      // Invalidation can replace this version's form before the journal finishes
      // acknowledging the receipt. The selected repair owns the confirmation.
      const { receipt, error } = outcome.result;
      if (receipt) return onConfirmed(receipt);
      if (signal.aborted) return;
      if (['FORBIDDEN', 'VERSION_CONFLICT', 'CONFLICT', 'NOT_FOUND'].includes(error.code)) {
        setAttachment(undefined);
        await queries.invalidate('getServiceRequest');
      }
      throw error;
    }
    if (outcome.state === 'pending') onUnknown();
    if (signal.aborted) return;
    if (outcome.state === 'denied') {
      setNotice('This action is unavailable. Check the assigned duty and any pending work.');
    } else {
      setNotice('Submission unconfirmed. Check saved work with your shift lead before continuing.');
    }
  }

  return (
    <View style={styles.stack}>
      {busy && <Status>{activity}</Status>}
      {!!notice && <Status alert>{notice}</Status>}
      {canProgress && <View style={styles.panel}>
        <Text style={styles.heading}>{job.state === 'ASSIGNED' ? 'Start this repair' : 'Add an update'}</Text>
        <Notes label="Progress notes" value={notes} onChange={setNotes} disabled={busy} />
        <SpecularButton label="Save progress" disabled={busy || !notes.trim()}
          onPress={() => void run('Saving progress…', signal => save('progress', signal))} />
      </View>}
      {job.state === 'IN_PROGRESS' && canClose && <View style={styles.panel}>
        <Text style={styles.heading}>Complete repair</Text>
        <Notes label="What did you fix?" value={resolution} onChange={setResolution} disabled={busy} />
        {proof?.uploadWorkPhoto && <>
          <Status>Upload a private work photo or use the sample proof below. Choose a PNG or JPEG up to 8 MB without people or personal details.</Status>
          <Action label={attachment?.preview ? 'Replace work photo' : 'Upload a work photo'} disabled={busy}
            onPress={() => void run('Uploading work photo…', signal => attach(signal, true))} />
          <Text style={styles.badge}>Sample proof</Text>
        </>}
        {!proof ? <Status alert>Proof upload is unavailable. Ask your shift lead for an approved device.</Status> :
          <Action label={attachment ? 'Replace proof' : 'Attach repair proof'} disabled={busy}
            icon={<FileCheck2 size={20} color={colors.ink} strokeWidth={stroke.icon} />}
            onPress={() => void run('Checking repair proof…', attach)} />}
        {attachment && <Status>Proof attached. The repair is still open.</Status>}
        {attachment?.preview ?? (attachment?.repairPhotoRef && proof?.previewPhoto?.(attachment.repairPhotoRef, {
          requestId: job.id, expectedVersion: job.version, authority, signal: session.signal,
        }, 'repair'))}
        <SpecularButton label="Close repair" disabled={busy || !resolution.trim() || !attachment}
          onPress={() => void run('Closing repair…', signal => save('close', signal))} />
      </View>}
      {!canProgress && (job.state !== 'IN_PROGRESS' || !canClose) &&
        <Status>Read-only assignment. Ask your shift lead to review your access.</Status>}
    </View>
  );
}

export function Repair({ requestId, session, back, blocked, onUnknown }: {
  requestId: string; session: ActiveShift; back(): void; blocked: boolean; onUnknown(): void;
}) {
  const auth = useOperationalAuthority();
  const preview = useContext(ProofContext)?.previewPhoto;
  const [receipt, setReceipt] = useState<Receipt>();
  const detail = useGetServiceRequest({ id: requestId }, {
    poll: { kind: 'repair', terminal: item => item.state === 'CLOSED' },
  });
  const job = detail.data;
  const assigned = job && job.id === requestId && job.assigneeId === auth.principal &&
    job.towerId === auth.resource && job.state !== 'OPEN';
  const waiting = receipt && job && receipt.id === job.id &&
    (receipt.version > job.version || (receipt.version === job.version && receipt.state !== job.state));
  return (
    <ScrollView keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets
      contentContainerStyle={[styles.section, { paddingBottom: spacing.xxxl }]} style={{ flex: 1 }}>
      <View style={styles.row}>
        <Action icon={<ArrowLeft size={20} color={colors.ink} strokeWidth={stroke.icon} />} label="Back to jobs" onPress={back} />
        <Action label="Refresh job" disabled={detail.isFetching}
          onPress={() => { void detail.refetch().catch(() => {}); }} />
      </View>
      {detail.isPending ? <Status>Checking this job…</Status> :
        detail.isError ? <ReadError error={detail.error} retry={detail.refetch} /> :
        !assigned ? <Status alert>This job is no longer assigned to you. Return to your queue.</Status> :
        <>
          <Timing job={job} />
          <Heading>{job.title}</Heading>
          <View style={styles.inside}>
            <View style={styles.row}>
              <MapPin aria-hidden size={22} color={colors.ink} strokeWidth={stroke.icon} />
              <Text style={styles.heading}>{job.towerId} · {job.locationId}</Text>
            </View>
            <Text style={styles.text}>{job.details}</Text>
            {job.photoRef && preview?.(job.photoRef, {
              requestId: job.id, expectedVersion: job.version, authority: auth, signal: session.signal,
            }, 'request')}
          </View>
          {job.progress && <View style={styles.stack}>
            <Text style={styles.badge}>Last progress update</Text>
            <Text style={styles.text}>{job.progress}</Text>
          </View>}
          {waiting ? <Status>
            {receipt.state === 'CLOSED' ? 'Closure confirmed.' : 'Progress saved.'} Refresh this job for the latest details.
          </Status> : job.state === 'CLOSED' ? <View style={styles.panel}>
              <Text accessibilityLiveRegion="polite" style={[styles.heading, { color: success }]}>Repair closed</Text>
              <Text style={styles.text}>{job.resolution}</Text>
              {job.repairPhotoRef && preview?.(job.repairPhotoRef, {
                requestId: job.id, expectedVersion: job.version, authority: auth, signal: session.signal,
              }, 'repair')}
              {auth.permissions.includes(operations.getRatingSummary.permission) && <Feedback job={job} />}
            </View> : blocked ? <Status alert>Check saved work before making another change.</Status> :
            <>
              {receipt?.id === job.id && receipt.version === job.version && <Status>Progress saved.</Status>}
              <WorkForm key={JSON.stringify([job.id, job.version])} job={job} session={session}
                onUnknown={onUnknown} onConfirmed={setReceipt} />
            </>}
        </>}
    </ScrollView>
  );
}
