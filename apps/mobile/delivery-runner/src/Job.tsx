import { MapPin } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { CampusField, SpecularButton } from '@rmz/mobile-design-system';
import { ApiError } from '@rmz/api-clients';
import { id, type Input, type Output } from '@rmz/contracts';
import type { domain } from '@rmz/contracts/runner-delivery';
import { useGetDeliveryDestination } from '@rmz/query-hooks';
import type { Duty } from './binding';
import { colors, Heading, Issue, Notice, s, stroke } from './ui';

export type Job = Output<'listDeliveryJobs'>['items'][number];
type Reason = Input<'reportDeliveryFailure'>['reason'];
export type Action =
  | { operation: 'claimDelivery' | 'releaseDelivery' | 'pickUpDelivery' | 'acceptDeliveryTransfer' }
  | { operation: 'completeDelivery'; orderId: string }
  | { operation: 'reportDeliveryFailure'; reason: Reason }
  | { operation: 'offerDeliveryTransfer'; incomingShiftId: string };
export const reasons = {
  RECIPIENT_UNAVAILABLE: 'Recipient unavailable',
  DESK_INACCESSIBLE: 'Desk inaccessible',
  TRANSFER_FAILED: 'Transfer failed',
} satisfies Record<Reason, string>;

interface Props {
  job: Job;
  duty: Duty;
  can: (operation: keyof typeof domain.operations) => boolean;
  run: (action: Action) => void;
  refresh: () => void;
}

export function JobCard(props: Props) {
  const { job, can, run } = props;
  if (job.action === 'CLAIM') return (
    <View style={s.card}>
      <Text style={s.eyebrow}>Ready for pickup</Text>
      <Heading>Delivery {job.id}</Heading>
      <Text style={s.body}>Collect from {job.outletId}. Claim this job to see the desk.</Text>
      {can('claimDelivery') ? <SpecularButton label="Claim delivery" onPress={() => run({ operation: 'claimDelivery' })} />
        : <Notice>Ask your dispatcher for pickup access.</Notice>}
    </View>
  );
  if (job.action === 'ACCEPT_CUSTODY') return (
    <View style={s.card}>
      <Text style={s.eyebrow}>Incoming handover</Text>
      <Heading>Delivery {job.id}</Heading>
      <Text style={s.body}>Accept only after the other runner hands you the order.</Text>
      {can('acceptDeliveryTransfer')
        ? <SpecularButton label="Accept custody" onPress={() => run({ operation: 'acceptDeliveryTransfer' })} />
        : <Notice>Contact your dispatcher to confirm custody.</Notice>}
    </View>
  );
  if (job.state === 'TRANSFER_PENDING') return (
    <View style={s.card}>
      <Heading>Awaiting acceptance</Heading>
      <Text style={s.body}>You are responsible for delivery {job.id} until the incoming runner accepts it.</Text>
      {can('reportDeliveryFailure') && <SpecularButton label="Report failed transfer" tone="secondary"
        onPress={() => run({ operation: 'reportDeliveryFailure', reason: 'TRANSFER_FAILED' })} />}
    </View>
  );
  if (!can('getDeliveryDestination')) return <Notice>Ask your dispatcher to verify access to the destination.</Notice>;
  return <Destination {...props} />;
}

function Destination({ job, duty, can, run, refresh }: Props) {
  const [panel, setPanel] = useState<'transfer' | 'failure'>();
  const [entry, setEntry] = useState('');
  const target = entry.trim();
  const { data, error, isPending, refetch } = useGetDeliveryDestination({ id: job.id }, {
    poll: { kind: 'runner', terminal: () => false },
  });
  useEffect(() => {
    if (error instanceof ApiError && ['UNAUTHENTICATED', 'FORBIDDEN', 'EXPIRED'].includes(error.code)) {
      void duty.lock('reassigned');
    }
  }, [error, duty]);
  if (isPending) return <Notice>Verifying desk details…</Notice>;
  if (!data || data.id !== job.id || data.outletId !== duty.scope.resource || data.version !== job.version) {
    return <Issue error={error} retry={() => {
      if (!duty.isCurrent()) return;
      void refetch().catch(() => {});
      refresh();
    }} />;
  }
  const unpicked = job.state === 'ASSIGNED';
  const desk = data.desk.trim();
  return (
    <View style={s.card}>
      <View style={s.textBlock}>
        <Text style={s.eyebrow}>{unpicked ? 'Collect at ' + data.outletId :
          job.state === 'HANDOVER_FAILED' ? 'Handover still open' : 'On the way'}</Text>
        <Heading key={panel ? 'editing' : 'route'} focus={!panel}>Order {data.orderId}</Heading>
        <Text style={s.label}>Delivery {job.id} · Version {job.version}</Text>
      </View>
      <View style={s.destination}>
        <View style={s.destinationHeader}>
          <MapPin aria-hidden size={22} strokeWidth={stroke.icon} color={colors.lime} />
          <Text style={s.destinationLabel}>Destination</Text>
        </View>
        <Text style={s.stop}>{/^desk\b/i.test(desk) ? desk : 'Desk ' + desk}</Text>
        <Text style={s.floor}>{data.tower} · Floor {data.floor}</Text>
      </View>
      {unpicked ? (
        <>
          <Text style={s.body}>Match the order at the outlet before confirming pickup.</Text>
          {can('pickUpDelivery') && <SpecularButton label="Confirm pickup" onPress={() => run({ operation: 'pickUpDelivery' })} />}
          {can('releaseDelivery') && <SpecularButton tone="secondary" label="Release job"
            onPress={() => run({ operation: 'releaseDelivery' })} />}
        </>
      ) : (
        <>
          {!panel && <>
            <Text style={s.body}>Tap Delivered once you have handed over the order.</Text>
            {can('completeDelivery') && <SpecularButton label="Delivered"
              onPress={() => run({ operation: 'completeDelivery', orderId: data.orderId })} />}
            {can('reportDeliveryFailure') && <SpecularButton label="Report a problem" tone="secondary"
              onPress={() => setPanel('failure')} />}
            {can('offerDeliveryTransfer') && <SpecularButton label="Transfer to a runner" tone="secondary"
              onPress={() => setPanel('transfer')} />}
          </>}
          {panel === 'failure' && (
            <View style={s.divider}>
              <Heading>Why is it still open?</Heading>
              <Text style={s.body}>Choose a reason to notify dispatch. Keep the order with you.</Text>
              {(Object.keys(reasons) as Reason[]).map(reason => <SpecularButton key={reason} label={reasons[reason]}
                tone="secondary" onPress={() => run({ operation: 'reportDeliveryFailure', reason })} />)}
            </View>
          )}
          {panel === 'transfer' && (
            <View style={s.divider}>
              <Heading>Offer a handover</Heading>
              <Text style={s.body}>Ask the incoming runner to sign in and share the shift ID shown on their phone.
                They must accept custody after you hand them the order.</Text>
              <CampusField label="Incoming shift ID" value={entry} onChangeText={setEntry}
                autoCapitalize="none" autoCorrect={false} autoComplete="off" maxLength={128} />
              {target === duty.shiftId && <Notice>Choose another runner’s shift.</Notice>}
              <SpecularButton label="Offer transfer" disabled={target === duty.shiftId || !id.safeParse(target).success}
                onPress={() => run({ operation: 'offerDeliveryTransfer', incomingShiftId: target })} />
            </View>
          )}
          {panel && <SpecularButton label="Cancel" tone="secondary" onPress={() => { setPanel(undefined); setEntry(''); }} />}
        </>
      )}
    </View>
  );
}
