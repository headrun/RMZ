import type { Output } from '@rmz/contracts';
import { CampusSearch, SpecularButton } from '@rmz/mobile-design-system';
import { Backpack } from 'lucide-react-native';
import { useState } from 'react';
import { when } from '../commerce/shared';
import { Body, Card, Field, Heading, Note, Stack } from '../ui';
import { Detail, Link, Page, Status, useService, useSubpage, words } from './controls';
import { Evidence } from './evidence';
import type { OpenDirections } from './visitors';

type Item = Output<'listWorkplaceItems'>['items'][number];
type Claim = Output<'listItemClaims'>['claims'][number];

function ClaimCard({ claim }: { claim: Claim }) {
  return (
    <Card>
      <Status>{words(claim.state)}</Status>
      <Body>Item {claim.itemId.slice(-8)}</Body>
      <Note>Updated {when(claim.updatedAt)}</Note>
      {claim.state === 'SUBMITTED' && <Note>Reception will verify your claim before collection.</Note>}
      {claim.state === 'VERIFIED' && <Note>Visit reception with identifying details to complete the handover.</Note>}
    </Card>
  );
}

function ClaimItem({ item, open, done }: { item: Item; open?: OpenDirections; done: () => void }) {
  const { employee, busy, run, updated } = useService();
  const [mark, setMark] = useState('');
  const ownership = mark.trim();
  return (
    <Stack>
      <Heading>{item.category}</Heading>
      <Detail label="Held by reception" icon={Backpack} value={words(item.locationId)} />
      <Field label="How can we identify yours?" value={mark} onChangeText={setMark}
        multiline maxLength={1000} editable={!busy} placeholder="Describe a unique mark or feature" />
      <Note>Use a sample description only. Leave out personal details. Reception will verify ownership before collection.</Note>
      <SpecularButton label="Submit claim" disabled={busy || !ownership}
        onPress={() => run(() => employee.workplace.found.claim({ itemId: item.id, ownership }), result => {
          updated('Claim recorded · ' + words(result.state));
          done();
        })} />
      {open && <Link label="Contact reception" onPress={() => open('help')} />}
    </Stack>
  );
}

export function FoundItems({ open, done }: { open?: OpenDirections; done: () => void }) {
  const { employee } = useService();
  const [search, setSearch] = useState('');
  const [selected, select] = useState<Item>();
  const query = search.trim().toLowerCase();
  useSubpage(selected ? 'Claim an item' : undefined, () => select(undefined));

  if (selected) return (
    <Stack>
      <Link label="All found items" onPress={() => select(undefined)} />
      <Page key={selected.id} read={() => employee.workplace.found.claimFor(selected.id)} refreshLabel="Refresh claim status">
        {prior => prior ? <ClaimCard claim={prior} /> : <ClaimItem item={selected} open={open} done={done} />}
      </Page>
    </Stack>
  );

  return (
    <Stack>
      <CampusSearch label="Search by item" autoComplete="off" value={search} onChangeText={setSearch} maxLength={120} />
      <Note>Only items matched to you and held at reception appear here. Identifying details stay private.</Note>
      <Page read={cursor => employee.workplace.found.items({ cursor })} next={page => page.nextCursor}
        refreshLabel="Refresh found items">
        {({ items, nextCursor }) => {
          const results = items.filter(item => item.matched && item.kind === 'FOUND' && item.state === 'HELD' &&
            item.category.toLowerCase().includes(query));
          if (!results.length) return <Note>{nextCursor ? 'No matches on this page.' : 'No matching items here.'}</Note>;
          return results.map(item => (
            <Detail key={item.id} icon={Backpack} label={item.category} value={words(item.locationId)}
              name={'Claim ' + item.category} onPress={() => select(item)} />
          ));
        }}
      </Page>
    </Stack>
  );
}

export function ItemList() {
  const { employee } = useService();
  const [report, setReport] = useState('');
  useSubpage(report ? 'My report' : undefined, () => setReport(''));
  if (report) return (
    <Stack>
      <Link label="All reports" onPress={() => setReport('')} />
      <Page key={report} read={() => employee.workplace.item(report)} refreshLabel="Refresh report">
        {item => <Stack>
          <Heading>{item.category}</Heading>
          <Note>{words(item.kind)} · {words(item.state)} · {words(item.locationId)}</Note>
          <Body>{item.description}</Body>
          <Evidence reference={item.photoRef} purpose="item" />
        </Stack>}
      </Page>
    </Stack>
  );
  return (
    <Stack>
      <Heading>My reports</Heading>
      <Page read={cursor => employee.workplace.items({ cursor })} next={page => page.nextCursor}
        refreshLabel="Refresh reports">
        {({ items }) => items.length ? items.map(item => (
          <Detail key={item.id} icon={Backpack} label={words(item.kind) + ' · ' + words(item.state)}
            name={'View report for ' + item.category} onPress={() => setReport(item.id)}
            value={item.category + ' · ' + words(item.locationId)} />
        )) : <Note>No lost or found items reported.</Note>}
      </Page>
      <Heading>My claims</Heading>
      <Page read={cursor => employee.workplace.found.claims({ cursor })} next={page => page.nextCursor}
        refreshLabel="Refresh reception claims">
        {({ claims }) => claims.length ? claims.map(claim => <ClaimCard key={claim.id} claim={claim} />) :
          <Note>No reception claims recorded.</Note>}
      </Page>
      <Page read={cursor => employee.workplace.claims({ cursor })} next={page => page.nextCursor}
        refreshLabel="Refresh tower claims">
        {({ claims }) => claims.length ? claims.map(claim => <ClaimCard key={claim.id} claim={claim} />) :
          <Note>No tower claims recorded.</Note>}
      </Page>
    </Stack>
  );
}
