import { CircleCheck, LockKeyhole, ShoppingBag } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, Text, View } from 'react-native';
import { ApiError } from '@rmz/api-clients';
import type { Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/runner-delivery';
import { useOperationalAuthority, type Recovery } from '@rmz/mobile-auth-session';
import { CampusBrand, SpecularButton } from '@rmz/mobile-design-system';
import {
  InactiveSessionError, useAcceptDeliveryTransfer, useClaimDelivery, useCompleteDelivery,
  useListDeliveryJobs, useOfferDeliveryTransfer, usePickUpDelivery, useQuerySession, useReleaseDelivery,
  useReportDeliveryFailure,
} from '@rmz/query-hooks';
import type { Duty } from './binding';
import { JobCard, reasons, type Action, type Job } from './Job';
import { colors, Heading, Issue, Notice, s, stroke } from './ui';

const ops = domain.operations;
type Proof = Output<'completeDelivery'>;
const updates = {
  ASSIGNED: 'Delivery claimed.',
  PICKED_UP: 'You have custody of this order.',
  AVAILABLE: 'Job returned to the outlet queue.',
  TRANSFER_PENDING: 'Transfer offered. Wait for acceptance.',
};

function revoked(error: unknown) {
  return error instanceof InactiveSessionError || (error instanceof ApiError &&
    ['UNAUTHENTICATED', 'FORBIDDEN', 'EXPIRED'].includes(error.code));
}

export function RunnerScreen({ duty }: { duty: Duty }) {
  const auth = useOperationalAuthority();
  const can = (name: keyof typeof ops) => auth.permissions.includes(ops[name].permission);
  const [waiting, setWaiting] = useState('Checking previous submissions…');
  const [notice, setNotice] = useState('');
  const [recovery, setRecovery] = useState<Recovery>();
  const [proof, setProof] = useState<Proof>();
  const [cursor, setCursor] = useState<string>();
  const [index, setIndex] = useState(0);
  const [transferring, setTransferring] = useState(false);
  const running = useRef(false);
  const query = useQuerySession();
  const queue = useListDeliveryJobs(cursor ? { cursor } : {}, {
    enabled: can('listDeliveryJobs') && !waiting && !proof && (!recovery || recovery.state === 'acceptanceRequired'),
    poll: { kind: transferring ? 'handover' : 'runner', terminal: () => false },
  });
  const claim = useClaimDelivery();
  const release = useReleaseDelivery();
  const pickup = usePickUpDelivery();
  const complete = useCompleteDelivery();
  const report = useReportDeliveryFailure();
  const offer = useOfferDeliveryTransfer();
  const accept = useAcceptDeliveryTransfer();

  useEffect(() => {
    let watching = true;
    void duty.recover().then(records => {
      if (watching && duty.isCurrent()) {
        setRecovery(records[0]);
        setWaiting('');
      }
    }).catch(() => {
      if (watching && duty.isCurrent()) {
        setRecovery({ state: 'unavailable' });
        setWaiting('');
      }
    });
    return () => { watching = false; };
  }, [duty]);

  useEffect(() => {
    if (revoked(queue.error)) void duty.lock('reassigned');
  }, [queue.error, duty]);

  const hasOffer = !!queue.data?.items.some(item => item.state === 'TRANSFER_PENDING');
  if (transferring !== hasOffer) setTransferring(hasOffer);

  async function during(label: string, operation: () => Promise<void>) {
    if (running.current || !duty.isCurrent()) return;
    running.current = true;
    setNotice('');
    setWaiting(label);
    try {
      await operation();
    } catch (error) {
      if (!duty.isCurrent()) return;
      if (revoked(error)) void duty.lock('reassigned');
      else setRecovery({ state: 'unavailable' });
    } finally {
      running.current = false;
      if (duty.isCurrent()) setWaiting('');
    }
  }

  function firstPage() {
    setCursor(undefined);
    setIndex(0);
  }

  async function verifyPending(expectRecord: boolean) {
    const records = await duty.recover();
    if (!duty.isCurrent()) return;
    setRecovery(records[0] ?? (expectRecord ? { state: 'unavailable' } : undefined));
    firstPage();
  }

  function refresh() {
    void during('Checking current delivery…', async () => {
      firstPage();
      await query.read('listDeliveryJobs', {}).catch(error => {
        if (revoked(error)) throw error;
        // The shared observer renders the verified error and safe retry controls.
      });
    });
  }

  function run(job: Job, action: Action) {
    const operation = action.operation;
    if (!can(operation) || job.outletId !== duty.scope.resource || !duty.isCurrent()) return;
    const input = { id: job.id, expectedVersion: job.version };
    void during('Saving delivery update…', async () => {
      const outcome = await duty.submit({ operation: ops[operation].permission, businessRef: job.id },
        async (idempotencyKey, signal) => {
          if (!duty.isCurrent() || signal.aborted) throw new InactiveSessionError();
          const command = { input, idempotencyKey, signal };
          function dispatch() {
            switch (action.operation) {
              case 'claimDelivery': return claim.mutateAsync(command);
              case 'releaseDelivery': return release.mutateAsync(command);
              case 'pickUpDelivery': return pickup.mutateAsync(command);
              case 'acceptDeliveryTransfer': return accept.mutateAsync(command);
              case 'completeDelivery': return complete.mutateAsync(command);
              case 'offerDeliveryTransfer': return offer.mutateAsync({ ...command,
                input: { ...input, incomingShiftId: action.incomingShiftId } });
              case 'reportDeliveryFailure': return report.mutateAsync({ ...command,
                input: { ...input, reason: action.reason } });
            }
          }
          try {
            const result = await dispatch();
            if (!duty.isCurrent() || result.id !== job.id || result.version <= job.version ||
                (action.operation === 'completeDelivery' &&
                  (result.state !== 'DELIVERED' || result.orderId !== action.orderId))) {
              throw new Error('Unconfirmed delivery update');
            }
            return result;
          } catch (error) {
            // Only explicit server rejections may clear the journal without a receipt.
            if (revoked(error)) void duty.lock('reassigned');
            if (error instanceof ApiError && error.status < 500) return error;
            throw error;
          }
        });
      if (!duty.isCurrent()) return;
      if (outcome.state === 'pending') {
        setWaiting('Checking submission…');
        await verifyPending(true);
        return;
      }
      if (outcome.state === 'denied') {
        void duty.lock('reassigned');
        return;
      }
      if (outcome.state !== 'confirmed') {
        setRecovery({ state: 'unavailable' });
        return;
      }
      const { result } = outcome;
      firstPage();
      if (result instanceof ApiError) {
        setNotice(result.message + ' Reference ' + result.correlationId);
      } else if (result.state === 'DELIVERED') {
        setProof(result);
        return;
      } else {
        setNotice((result.state === 'HANDOVER_FAILED' ? reasons[result.reason] + '. Delivery remains open.'
          : updates[result.state]) + ' Version ' + result.version);
      }
      if (recovery?.state === 'acceptanceRequired') await verifyPending(false);
      if (duty.isCurrent()) await query.read('listDeliveryJobs', {}).catch(error => {
        if (revoked(error)) throw error;
      });
    });
  }

  function queueView() {
    if (!can('listDeliveryJobs')) return <Notice>Queue access denied. Ask your dispatcher to check your shift.</Notice>;
    if (queue.isPending) return <Notice>Checking the outlet queue…</Notice>;
    if (!queue.data) return <Issue error={queue.error} retry={refresh} />;
    const { items, nextCursor } = queue.data;
    const current = items.filter(item => item.action === 'CONTINUE');
    if (current.length > 1 || items.some(item => item.outletId !== duty.scope.resource)) return <Issue retry={refresh} />;
    const incoming = items.find(item => item.action === 'ACCEPT_CUSTODY' &&
      (recovery?.state !== 'acceptanceRequired' || recovery.businessRef === item.id));
    const job = current.at(0) ?? incoming ?? items.at(index) ?? items.at(0);
    if (recovery?.state === 'acceptanceRequired' && (!incoming || job !== incoming)) {
      return <RecoveryCard item={recovery} check={check} settle={settle} />;
    }
    return <>
      {job ? <JobCard key={job.id + '/' + job.version} job={job} duty={duty} can={can} refresh={refresh}
        run={action => run(job, action)} /> : (
        <View style={s.card}>
          <ShoppingBag aria-hidden size={36} strokeWidth={stroke.icon} color={colors.ink} />
          <Heading>No pickups waiting</Heading>
          <Text style={s.body}>Leave this screen open. New desk deliveries will appear here.</Text>
        </View>
      )}
      {job?.action === 'CLAIM' && (index + 1 < items.length || nextCursor) && (
        <SpecularButton label="Next available job" tone="secondary" onPress={() => {
          if (index + 1 < items.length) setIndex(index + 1);
          else { setCursor(nextCursor); setIndex(0); }
        }} />
      )}
      <SpecularButton tone="secondary" label="Refresh queue" onPress={refresh} />
    </>;
  }

  function check() {
    void during('Checking submission…', () => verifyPending(true));
  }

  function settle(resolve: () => Promise<boolean>) {
    void during('Confirming status…', async () => {
      const resolved = await resolve();
      if (!duty.isCurrent()) return;
      if (!resolved) setNotice('Could not close this item. Ask dispatch for help.');
      else await verifyPending(false);
    });
  }

  return (
    <KeyboardAvoidingView style={s.page} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <View style={s.header}>
          <View style={s.textBlock}>
            <CampusBrand label="Delivery runner" />
            <Text style={s.label}>Your shift ID</Text>
            <Text selectable style={s.label}>{duty.shiftId}</Text>
          </View>
          <SpecularButton label="Hand over shift" tone="secondary" compact
            icon={<LockKeyhole size={20} strokeWidth={stroke.icon} color={colors.ink} />}
            onPress={() => void duty.lock('handover')} />
        </View>
        <View style={s.textBlock}>
          <Text accessibilityRole="header" style={s.heading}>Outlet {duty.scope.resource}</Text>
          <Text style={s.label}>{duty.scope.campus} · {duty.scope.tenant}</Text>
        </View>
        {!!notice && <Notice>{notice}</Notice>}
        {waiting ? <Notice>{waiting}</Notice> : proof ? (
          <View style={s.card}>
            <CircleCheck aria-hidden size={36} strokeWidth={stroke.icon} color={colors.success} />
            <Notice>Delivery confirmed</Notice>
            <Heading>Order {proof.orderId}</Heading>
            <Text style={s.body}>{new Date(proof.completedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</Text>
            <Text style={s.label}>Delivery {proof.id} · Version {proof.version}</Text>
            <SpecularButton label="Next delivery" onPress={() => { setProof(undefined); refresh(); }} />
          </View>
        ) : recovery && recovery.state !== 'acceptanceRequired'
          ? <RecoveryCard item={recovery} check={check} settle={settle} />
          : queueView()}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function RecoveryCard({ item, check, settle }: {
  item: Recovery; check: () => void; settle: (resolve: () => Promise<boolean>) => void;
}) {
  const message = {
    unavailable: 'Cannot confirm submission. Ask dispatch for a staffed review before continuing.',
    acceptanceRequired: 'A handover needs your acceptance. Ask dispatch to verify the offer.',
    committed: 'The server confirmed this update. Do not repeat it.',
    rejected: 'The server rejected this update. Review the job before trying again.',
    revalidate: 'No update was received. Confirm physical custody with dispatch before a new action.',
    expired: 'The recovery window has expired. Ask dispatch for a review.',
    ambiguous: 'The response is unclear. Keep the order with you and ask dispatch for a review.',
    pending: 'Still checking submission. Do not repeat the action.',
  }[item.state];
  return (
    <View style={s.card}>
      <Heading>
        {item.state === 'committed' && item.operation === ops.completeDelivery.permission
          ? 'Delivery confirmed' : 'Submission review'}
      </Heading>
      {'businessRef' in item && <Text style={s.body}>Delivery {item.businessRef}</Text>}
      <Notice>{message}</Notice>
      {'acknowledge' in item
        ? <SpecularButton label="Acknowledge" onPress={() => settle(item.acknowledge)} />
        : <SpecularButton label="Check status" onPress={check} />}
      {'transferToCase' in item && <SpecularButton label="Send to dispatch for review"
        tone="secondary" onPress={() => settle(item.transferToCase)} />}
    </View>
  );
}
