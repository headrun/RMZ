import { FlashList } from '@shopify/flash-list';
import { useContext, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { operations, type Output } from '@rmz/contracts';
import { useOperationalAuthority } from '@rmz/mobile-auth-session';
import { useAcceptItemCustody, useGetItemClaim, useGetWorkplaceItem, useListItemClaims, useListWorkplaceItems,
  useOfferItemCustody, useRecordItemReturn, useReviewItemClaim } from '@rmz/query-hooks';
import { DeskMessage, submit, useActions } from './actions';
import { DeviceContext, useDesk } from './runtime';
import { Choice, ReadState, styles, usePages } from './ui';

type Claim = Output<'getItemClaim'>;
type Item = Output<'getWorkplaceItem'>;
type Selection = { itemId: string; claimId?: string };
type Decision = 'VERIFY' | 'DENY' | 'RETURN';
const decisions = { VERIFY: 'Verify ownership', DENY: 'Deny claim', RETURN: 'Record return' };
const states = { SUBMITTED: 'Needs review', DENIED: 'Denied', VERIFIED: 'Verified', RETURNED: 'Returned' };

function DecisionForm({ claim, item }: { claim: Claim; item: Item }) {
  const shift = useDesk();
  const { busy, run } = useActions();
  const { permissions } = useOperationalAuthority();
  const evidence = useContext(DeviceContext)?.claimEvidence;
  const review = useReviewItemClaim();
  const record = useRecordItemReturn();
  const [choice, choose] = useState<Decision>();
  const canReview = claim.state === 'SUBMITTED' && permissions.includes(operations.reviewItemClaim.permission);
  const canReturn = claim.state === 'VERIFIED' && permissions.includes(operations.recordItemReturn.permission);
  if (!canReview && !canReturn) return null;
  if (!evidence || item.state !== 'HELD' || item.kind !== 'FOUND') {
    return <Text style={styles.warn}>Review requires the held item and an approved evidence source. Keep custody.</Text>;
  }
  const options: Decision[] = canReturn ? ['RETURN'] : ['VERIFY', 'DENY'];
  async function decide(action: Decision) {
    choose(undefined);
    const ref = await evidence?.(claim.id, action, shift.signal);
    if (!ref || !shift.isCurrent()) throw new DeskMessage('Evidence unavailable. Keep custody.');
    const version = { id: claim.id, expectedVersion: claim.version };
    const confirmed = (result: Output<'reviewItemClaim'>) => result.id === claim.id &&
      result.itemId === item.id && result.version > claim.version;
    if (action === 'RETURN') {
      await submit(shift, 'recordItemReturn', claim.id, { ...version, expectedItemVersion: item.version,
        receiptRef: ref }, record, value => confirmed(value) && value.state === 'RETURNED');
      return 'Return recorded. The claim is closed.';
    }
    await submit(shift, 'reviewItemClaim', claim.id, { ...version, decision: action, decisionRef: ref },
      review, value => confirmed(value) && value.state === (action === 'VERIFY' ? 'VERIFIED' : 'DENIED'));
    return action === 'VERIFY' ? 'Ownership verified. Record return separately.' : 'Claim denied. Keep the item at the desk.';
  }
  return <>
    <Text style={styles.muted}>{canReturn ? 'Confirm the recipient and the item before recording the handover.'
      : 'Compare the ownership details with the item in your custody.'}</Text>
    <View style={styles.row}>
      {choice ? <>
        <Choice label={'Confirm · ' + decisions[choice]} disabled={busy} onPress={() => run(() => decide(choice))} />
        <Choice label="Cancel" disabled={busy} onPress={() => choose(undefined)} />
      </> : options.map(action => <Choice key={action} label={decisions[action]} disabled={busy} onPress={() => choose(action)} />)}
    </View>
  </>;
}

function Detail({ selected, close, inventory }: {
  selected: Selection; close(): void; inventory?: Output<'listWorkplaceItems'>;
}) {
  const shift = useDesk();
  const { busy, run } = useActions();
  const { permissions } = useOperationalAuthority();
  const device = useContext(DeviceContext);
  const preview = device?.previewPhoto;
  const incoming = device?.replacement?.();
  const itemQuery = useGetWorkplaceItem({ id: selected.itemId });
  const claimQuery = useGetItemClaim({ id: selected.claimId ?? selected.itemId }, { enabled: !!selected.claimId });
  const accept = useAcceptItemCustody();
  const offer = useOfferItemCustody();
  const [offering, setOffering] = useState<number>();
  const item = itemQuery.data;
  const claim = claimQuery.data;
  const row = inventory?.items.find(entry => entry.id === selected.itemId && entry.version === item?.version);
  const held = device?.replacement ? row?.mine === true : row?.mine !== false;
  return <ScrollView nestedScrollEnabled>
    <View style={styles.card}>
      <Choice label="Back to lost & found" onPress={close} disabled={busy} />
      <ReadState query={itemQuery}>
        {item && item.id === selected.itemId && <>
          <Text style={styles.heading}>{item.category} · {item.locationId}</Text>
          <Text style={styles.text}>{item.description}</Text>
          <Text style={styles.muted}>{item.kind} · {item.state.replaceAll('_', ' ')}</Text>
          {item.photoRef && preview?.(item.photoRef)}
          {item.state === 'HELD' && !held && <Text style={styles.muted}>Only the current custodian can return or transfer this item.</Text>}
          {!selected.claimId && item.kind === 'FOUND' && item.state === 'HELD' && held && incoming &&
            permissions.includes(operations.offerItemCustody.permission) &&
            (offering === item.version ? <>
              <Text style={styles.warn}>Keep custody until {incoming.label} signs in and accepts this item.</Text>
              <Choice label="Send item handover" disabled={busy} onPress={() => run(async () => {
                await submit(shift, 'offerItemCustody', item.id, {
                  id: item.id, expectedVersion: item.version, recipientId: incoming.id,
                }, offer, value => value.id === item.id && value.version > item.version && value.state === 'TRANSFER_PENDING');
                return 'Handover offered. Wait for acceptance.';
              })} />
              <Choice label="Cancel" disabled={busy} onPress={() => setOffering(undefined)} />
            </> : <Choice label={'Offer item to ' + incoming.label} disabled={busy} onPress={() => setOffering(item.version)} />)}
          {item.kind === 'FOUND' && (item.state === 'REPORTED' || (item.state === 'TRANSFER_PENDING' && row?.awaitingMe)) &&
            permissions.includes(operations.acceptItemCustody.permission) &&
            <Choice label="Accept item custody" disabled={busy} onPress={() => run(async () => {
              await submit(shift, 'acceptItemCustody', item.id, { id: item.id, expectedVersion: item.version },
                accept, value => value.id === item.id && value.version > item.version && value.state === 'HELD');
              return 'Custody accepted. Keep the item at this desk.';
            })} />}
          {selected.claimId && <ReadState query={claimQuery}>
            {claim?.id === selected.claimId && claim.itemId === item.id && <>
              <Text style={styles.heading}>Claim · {states[claim.state]}</Text>
              <Text style={styles.text}>{claim.ownership}</Text>
              {claim.evidenceRef && preview?.(claim.evidenceRef)}
              {itemQuery.isFetchedAfterMount && claimQuery.isFetchedAfterMount && (claim.state !== 'VERIFIED' || held) &&
                <DecisionForm key={claim.version + '/' + item.version} item={item} claim={claim} />}
            </>}
          </ReadState>}
        </>}
      </ReadState>
    </View>
  </ScrollView>;
}

export function Claims() {
  const { busy, dismiss } = useActions();
  const [mode, change] = useState<'Claims' | 'Items'>('Claims');
  const [selected, select] = useState<Selection>();
  const claims = usePages();
  const items = usePages();
  const list = useListItemClaims({ cursor: claims.cursor }, { enabled: mode === 'Claims' && !selected });
  const inventory = useListWorkplaceItems({ cursor: items.cursor }, { enabled: mode === 'Items' || !!selected,
    poll: { kind: 'handover', terminal: () => false } });
  if (selected) return <Detail selected={selected} inventory={inventory.data} close={() => { dismiss(); select(undefined); }} />;
  return <>
    <View style={styles.row}>
      {(['Claims', 'Items'] as const).map(label =>
        <Choice key={label} label={label} selected={mode === label} disabled={busy} onPress={() => change(label)} />)}
      <Choice label="Refresh list" disabled={busy}
        onPress={() => void (mode === 'Claims' ? list : inventory).refetch().catch(() => {})} />
    </View>
    {mode === 'Claims' ?
      <ReadState query={list} empty={list.data?.claims.length ? undefined : 'No claims at this desk.'}>
        <FlashList nestedScrollEnabled data={list.data?.claims ?? []} keyExtractor={row => row.id}
          renderItem={({ item }) => <View key={item.id} style={styles.card}>
            <Text style={styles.heading}>{states[item.state]}</Text>
            <Text selectable style={styles.muted}>Claim {item.id}</Text>
            <Choice label="View claim" name={'View claim ' + item.id} disabled={busy}
              onPress={() => select({ claimId: item.id, itemId: item.itemId })} />
          </View>} ListFooterComponent={claims.controls(list.data?.nextCursor)} />
      </ReadState> :
      <ReadState query={inventory} empty={inventory.data?.items.length ? undefined : 'No items at this desk.'}>
        <FlashList nestedScrollEnabled data={inventory.data?.items ?? []} keyExtractor={row => row.id}
          renderItem={({ item }) => <View key={item.id} style={styles.card}>
            <Text style={styles.heading}>{item.category} · {item.locationId}</Text>
            <Text style={styles.muted}>{item.kind} · {item.state.replaceAll('_', ' ')}</Text>
            {item.awaitingMe && <Text style={styles.warn}>Awaiting your acceptance</Text>}
            {item.mine && <Text style={styles.ok}>In your custody</Text>}
            <Choice label="View item" name={'View item ' + item.id} disabled={busy}
              onPress={() => select({ itemId: item.id })} />
          </View>} ListFooterComponent={items.controls(inventory.data?.nextCursor)} />
      </ReadState>}
  </>;
}
