// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient, type ApiTransport } from '@rmz/api-clients';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { ConnectedPortal, openWorkspace, type PortalAccess } from '../src/live';
import { workspaces, type Role } from '../src/model';
import { Preview } from '../src/preview';
import Layout from '../app/layout';
import Home from '../app/page';
import PreviewPage from '../app/preview/page';

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
async function mount(view: ReactNode) {
  await act(async () => root.render(view));
}
function button(text: string) {
  const control = Array.from(host.querySelectorAll('button')).find(item =>
    (item.getAttribute('aria-label') ?? item.textContent)?.trim() === text);
  if (!control) throw new Error('Missing button ' + text + ' in ' + host.textContent);
  return control;
}
async function click(text: string) {
  await act(async () => button(text).click());
}
async function fill(selector: string, value: string) {
  const field = host.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(selector);
  if (!field) throw new Error('No field ' + selector);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
}
const input = (name: string, text: string) => fill('input[name="' + name + '"]', text);

describe('Separate development preview', () => {
  it('keeps the unauthenticated entry locked and the sample route development only', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const html = renderToStaticMarkup(<Layout><Home /></Layout>);
    expect(html).toContain('Staff access required');
    expect(html).not.toContain('/preview');
    expect(() => PreviewPage()).toThrow();
    vi.stubEnv('NODE_ENV', 'development');
    expect(renderToStaticMarkup(<Home />)).toContain('/preview');
    expect(renderToStaticMarkup(<PreviewPage />)).toContain('Synthetic data');
  });
  for (const role of Object.keys(workspaces) as Role[]) {
    it('SSR renders only the selected workspace for ' + role, () => {
      const html = renderToStaticMarkup(<Preview initial={role} />);
      expect(html).toContain('Synthetic data');
      expect(html).toContain('<h1>' + workspaces[role][0] + '</h1>');
      expect(html.includes('Review-024')).toBe(role === 'site-admin');
      expect(html.includes('Sale-14')).toBe(role === 'finance');
      expect(html.includes('Guest-11')).toBe(role === 'reception');
      expect(html.includes('SOS-17')).toBe(role === 'supervisor');
    });
  }

  it('W-11 decides exceptions and resets all forms and feedback on a workspace change', async () => {
    await mount(<Preview />);
    await input('tenant', 'private-unsaved');
    await click('Approve Review-024');
    expect(host.textContent).toContain('Review-024 · Approved');
    await click('Reject Review-025');
    await click('Confirm rejection of Review-025');
    expect(host.textContent).toContain('No sign-ups need review');
    await fill('select', 'finance');
    expect(host.innerHTML).not.toContain('Review-025');
    await fill('select', 'site-admin');
    expect(host.querySelector<HTMLInputElement>('[name=tenant]')?.value).toBe('');
    expect(button('Approve Review-024')).toBeTruthy();
  });

  it('W-11 registers a tenant and rejects an inverted gate duty window', async () => {
    await mount(<Preview />);
    await input('tenant', 'Registration-7');
    await input('admin', 'Admin-1');
    await click('Register tenant');
    expect(host.textContent).toContain('Tenant Registration-7 registered');
    await input('roster', 'Roster-1');
    await input('guard', 'Guard-3');
    await input('gate', 'Gate-2');
    await input('start', '2027-01-05T12:00');
    await input('end', '2027-01-05T11:00');
    await click('Assign guard');
    expect(host.querySelector('[role=alert]')?.textContent).toContain('end time');
    await input('end', '2027-01-05T16:00');
    await click('Assign guard');
    expect(host.textContent).toContain('Guard assigned to Gate-2');
  });

  it('W-12 assigns an overdue issue and keeps the legacy reservation visible', async () => {
    await mount(<Preview initial="lobby-manager" />);
    expect(host.textContent).toContain('Overdue');
    await input('assignee', 'Facilities-4');
    await click('Assign request');
    expect(host.textContent).toContain('Assigned');
    expect(host.textContent).toContain('Meeting room 5C');
    await click('View feedback');
    expect(host.textContent).toContain('4.0 out of 5');
    expect(host.querySelector('[name=assignee]')).toBeNull();
  });

  it('W-13 confirms one member, ends entry and collects only the approved parcel', async () => {
    await mount(<Preview initial="reception" />);
    await click('Scan pass for Guest-11');
    expect(host.textContent).toContain('2 of 2 arrived');
    expect(host.textContent).toContain('tracked separately');
    await click('Check out Guest-11');
    expect(host.textContent).toContain('Checkout ends entry access for Guest-11 immediately');
    await click('Confirm checkout of Guest-11');
    expect(host.textContent).toContain('Entry access has ended');
    expect(host.querySelectorAll('[name=code]')).toHaveLength(1);
    await input('code', '999999');
    await click('Verify recipient and collect');
    expect(host.textContent).toContain('Incorrect pickup code');
    expect(host.querySelector<HTMLInputElement>('[name=code]')?.value).toBe('');
    await input('code', '032189');
    await click('Verify recipient and collect');
    expect(host.textContent).toContain('Collection-2 confirmed');
    expect(host.querySelector('[name=code]')).toBeNull();
  });

  it('W-15 and W-16 display response time, fallback and a versioned escalation', async () => {
    await mount(<Preview initial="supervisor" />);
    expect(host.textContent).toContain('40 seconds');
    expect(host.textContent).toContain('Median response');
    expect(host.textContent).toContain('North lift lobby');
    await click('Escalate SOS-17');
    expect(host.textContent).toContain('Escalation recorded at level 1');
    expect(host.textContent).toContain('Escalated');
    expect(host.textContent).toContain('entries denied');
  });

  it('W-21 previews to the scoped tenant and schedules then withdraws a notice', async () => {
    await mount(<Preview initial="content" />);
    await fill('input', 'Service window');
    await fill('textarea', 'Use the east entrance');
    expect(host.textContent).toContain('Unsaved preview');
    await click('Save draft');
    await input('start', '2027-01-05T12:00');
    await input('end', '2027-01-05T16:00');
    await click('Schedule announcement');
    expect(host.textContent).toContain('Scheduled');
    expect(host.textContent).toContain('Redemptions');
    await click('Withdraw announcement');
    expect(host.textContent).toContain('Announcement withdrawn');
  });

  it('W-22 requires evidence, keeps the disputed amount separate and confirms closure', async () => {
    await mount(<Preview initial="finance" />);
    expect(button('Close day').disabled).toBe(true);
    expect(host.textContent).toContain('34,700.00');
    await click('Trace payment');
    expect(host.textContent).toContain('Payment-14');
    expect(host.textContent).toContain('500.00');
    await input('evidence', 'Review-1');
    await input('owner', 'Reviewer-5');
    await input('review', '2027-01-06T11:00');
    await click('Document exception');
    await click('Close day');
    await click('Confirm closure');
    expect(host.textContent).toContain('Day closed');
  });
});

function authority(): Authority {
  return {
    tenant: 'tenant-1', campus: 'campus-1', role: 'site-admin', resource: 'site-1', principal: 'operator-1',
    sessionId: 'session-1', grantId: 'grant-1', grantVersion: 3,
    permissions: [operations.listVerificationCases.permission, operations.decideVerification.permission],
  };
}
function access(person: Authority, transport: ApiTransport): PortalAccess {
  return {
    authority: person, api: createApiClient({ authority: person, transport }), administratorMfa: true,
    businessDay: '2027-01-05', window: { from: '2027-01-04T18:30:00Z', until: '2027-01-05T18:30:00Z' },
  };
}

describe('Connected boundary', () => {
  it('never substitutes a preview for missing authority or wrong tenant, campus, resource, role or MFA', () => {
    const source = access(authority(), async () => { throw new Error('No wire call permitted'); });
    for (const change of [
      { tenant: 'tenant-2' }, { campus: 'campus-2' }, { resource: 'outlet-1' },
      { role: 'finance' }, { principal: 'other' }, { grantVersion: 4 },
    ]) expect(openWorkspace({ ...source, authority: { ...authority(), ...change } })).toBeNull();
    expect(openWorkspace({ ...source, administratorMfa: false })).toBeNull();
    for (const role of ['outlet', 'organiser', 'guard', 'visitor', 'tenant-admin']) {
      const other = access({ ...authority(), role }, async () => { throw new Error('Unexpected call'); });
      expect(openWorkspace(other)).toBeNull();
      other.api.close();
    }
    const html = renderToStaticMarkup(<ConnectedPortal binding={null} />);
    expect(html).toContain('Staff access required');
    expect(html).not.toContain('Sample Park');
    source.api.close();
  });

  it('keeps SSR request records private and rejects stale delayed responses on disconnect', async () => {
    let reply!: () => void;
    const source = access(authority(), async ({ headers }) => {
      await new Promise<void>(done => { reply = done; });
      return { status: 200, headers, body: operations.listVerificationCases.example.output };
    });
    const binding = openWorkspace(source)!;
    const markup = renderToStaticMarkup(<ConnectedPortal binding={binding} />);
    expect(markup).not.toContain('session-1');
    expect(markup).not.toContain('review-a');
    await mount(<ConnectedPortal binding={binding} />);
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      // Restore the browser signal while the query provider is still mounted.
      window.dispatchEvent(new Event('online'));
      reply();
    });
    expect(host.textContent).toContain('Staff access required');
    expect(host.innerHTML).not.toContain('review-a');
    expect(() => binding.session.read('listVerificationCases', {})).toThrow();
  });

  it('blocks the wrong duty and offers no simulated scan when a trusted reader is absent', async () => {
    const duty = { ...authority(), role: 'reception', permissions: [
      operations.listExpectedVisitors.permission, operations.listParcels.permission, operations.checkInVisitor.permission,
    ] };
    const transport: ApiTransport = async ({ path, headers }) => ({
      status: 200, headers, body: path.includes('parcels') ? operations.listParcels.example.output : operations.listExpectedVisitors.example.output,
    });
    const unassigned = access(duty, transport);
    expect(openWorkspace(unassigned)).toBeNull();
    unassigned.api.close();
    const binding = openWorkspace(access({ ...duty, shiftId: 'shift-1' }, transport))!;
    await mount(<ConnectedPortal binding={binding} />);
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(host.querySelector('fieldset'), host.textContent ?? '').toBeTruthy();
    });
    expect(host.textContent).toContain('authorised reception reader');
    expect(host.textContent).not.toContain('Synthetic code');
    await act(async () => binding.session.close());
  });

  it('sends a typed decision once and keeps unknown outcomes blocked pending secure review', async () => {
    const posts: string[] = [];
    const source = access(authority(), async ({ method, headers, body }) => {
      if (method === 'POST') {
        posts.push(body ?? '');
        throw new Error('Reply lost');
      }
      return { status: 200, headers, body: operations.listVerificationCases.example.output };
    });
    const review = vi.fn(async () => 'PENDING' as const);
    const journal = { reserve: async () => crypto.randomUUID(), acknowledge: vi.fn(), review };
    const binding = openWorkspace({ ...source, journal })!;
    await mount(<ConnectedPortal binding={binding} />);
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(host.querySelector('fieldset'), host.textContent ?? '').toBeTruthy();
    });
    await click('Approve review-a');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0])).toMatchObject({ decision: 'APPROVE', expectedVersion: 1 });
    expect(host.textContent).toContain('Result unknown');
    await click('Check submission status');
    expect(host.textContent).toContain('Still unresolved');
    expect(review).toHaveBeenCalledOnce();
    expect(journal.acknowledge).not.toHaveBeenCalled();
    expect(posts).toHaveLength(1);
    await act(async () => binding.session.close());
  });
});

async function visible(text: string) {
  await vi.waitFor(async () => {
    await act(async () => { await Promise.resolve(); });
    expect(host.textContent).toContain(text);
  });
}

describe('Connected duties and request replacement', () => {
  const readCases: { role: Role; keys: OperationName[]; witness: string; resource?: string }[] = [
    { role: 'lobby-manager', keys: ['listServiceRequests', 'listTowerBookings'], witness: 'Light flickering', resource: 'tower-b' },
    { role: 'supervisor', keys: ['getSecurityOverview', 'getIncident'], witness: 'Response history' },
    { role: 'finance', keys: ['getDailyReconciliation', 'getReconciliationExceptions'], witness: 'case-8' },
    { role: 'content', keys: ['previewPublication'], witness: 'Morning special' },
  ];
  for (const { role, keys, witness, resource } of readCases) {
    it('loads only the permitted ' + role + ' data and fences the old session on replacement', async () => {
      const used = new Set<string>();
      const person = { ...authority(), role, resource: resource ?? 'site-1', shiftId: 'shift-7',
        permissions: keys.map(key => operations[key].permission) };
      const source = access(person, async ({ path, method, headers }) => {
        const key = keys.find(key => {
          const match = operations[key].path.replace('{id}', role === 'content' ? 'deal-1' : resource ?? 'sos1');
          return path.split('?')[0] === match;
        });
        if (!key || method !== 'GET') throw new Error('Unexpected request');
        used.add(key);
        return { status: 200, headers, body: operations[key].example.output };
      });
      const binding = openWorkspace({ ...source, publicationId: 'deal-1',
        businessDay: role === 'supervisor' ? operations.getSecurityOverview.example.output.day : '2026-12-15' })!;
      await mount(<ConnectedPortal binding={binding} />);
      await visible(witness);
      expect(used).toEqual(new Set(keys));
      expect(host.textContent).not.toContain('Sample Park');
      expect(host.textContent).not.toContain('Withdraw announcement');
      expect(host.textContent).not.toContain('Close day');
      await mount(<ConnectedPortal binding={null} />);
      expect(host.textContent).toContain('Staff access required');
      expect(host.textContent).not.toContain(witness);
      expect(source.api.matches(person)).toBe(false);
    });
  }

  it('rejects a report for a different outlet publication before exposing even a count', async () => {
    const person = { ...authority(), role: 'content', resource: 'outlet-2',
      permissions: [operations.previewPublication.permission, operations.getScopedReport.permission] };
    const source = access(person, async ({ path, headers }) => ({
      status: 200, headers, body: path.includes('reports') ? {
        day: '2027-01-05', asOf: '2027-01-05T04:00:00Z', version: 1, freshness: 'CURRENT',
        result: { type: 'CONTENT_ENGAGEMENT', publicationId: 'foreign', views: 99071, taps: 0, redemptions: 0 },
      } : operations.previewPublication.example.output,
    }));
    await mount(<ConnectedPortal binding={openWorkspace({ ...source, publicationId: 'deal-1' })} />);
    await visible('Staff access required');
    expect(host.textContent).not.toContain('99071');
  });

  it('acknowledges one operation and refreshes the verification queue from its owner', async () => {
    let committed = false;
    const source = access(authority(), async ({ method, headers }) => {
      if (method === 'POST') {
        committed = true;
        return { status: 200, headers, body: operations.decideVerification.example.output };
      }
      return { status: 200, headers, body: committed ? { cases: [] } : operations.listVerificationCases.example.output };
    });
    const reference = crypto.randomUUID();
    const journal = { reserve: vi.fn(async () => reference), acknowledge: vi.fn(), review: vi.fn() };
    const binding = openWorkspace({ ...source, journal })!;
    await mount(<ConnectedPortal binding={binding} />);
    await visible('review-a');
    await act(async () => {
      const approve = button('Approve review-a');
      approve.click();
      approve.click();
    });
    await visible('No sign-ups need review');
    expect(journal.reserve).toHaveBeenCalledOnce();
    expect(journal.acknowledge).toHaveBeenCalledWith(reference, 'CONFIRMED');
    expect(journal.review).not.toHaveBeenCalled();
  });
});

describe('Guided local operations', () => {
  it('confirms a scoped duty revocation separately from legacy denial and policy changes', async () => {
    await mount(<Preview />);
    await input('roster', 'Roster-3');
    await input('guard', 'Guard-1');
    await input('gate', 'Gate-2');
    await input('start', '2027-01-05T09:00');
    await input('end', '2027-01-05T18:00');
    await click('Assign guard');
    await click('Revoke duty');
    await click('Keep assignment');
    await click('Revoke duty');
    await click('Confirm revocation of Duty-27');
    expect(host.textContent).toContain('Local access Denied · Legacy denial Pending');
    expect(host.textContent).not.toContain('Revoke duty');
    await input('policyVersion', '2');
    await input('permission', 'identity-and-tenancy.getIdentitySession');
    await click('Apply employee rule');
    expect(host.textContent).toContain('Policy version 3 applied');
  });

  it('reviews the exact alert template and counts pilot, legacy and visitor outcomes separately', async () => {
    await mount(<Preview />);
    await input('campaign', 'Drill-1');
    await input('template', 'Notice-1');
    await input('templateVersion', '2');
    await click('Review alert');
    expect(host.textContent).toContain('Notice-1 version 2');
    expect(host.textContent).not.toContain('Alert-19');
    await click('Confirm drill');
    await click('Check delivery');
    expect(host.textContent).toContain('Alert-19 · Drill · Partial failure');
    expect(host.textContent).toContain('LegacyIntended5Delivered2Pending2Failed1');
    expect(host.textContent).toContain('Active visitorIntended3Delivered3Pending0Failed0');
    await click('Review another campaign');
    expect(host.textContent).not.toContain('Alert-19');
  });

  it('answers support once and resolves the same conversation with history intact', async () => {
    await mount(<Preview initial="lobby-manager" />);
    await click('Read Help-23');
    await fill('[name=reply]', 'Open from eight.');
    await click('Send response');
    expect(host.textContent).toContain('Open from eight.');
    await fill('[name=reply]', 'Hours confirmed');
    await fill('[name=intent]', 'resolve');
    await click('Send response');
    expect(host.textContent).toContain('Help-23 · Resolved');
    expect(host.textContent).toContain('Open from eight.');
    expect(host.querySelector('[name=reply]')).toBeNull();
  });

  it('hides approved collection until incoming custody is accepted', async () => {
    await mount(<Preview initial="reception" />);
    await input('incoming', 'Duty-9');
    await click('Offer transfer of Parcel-31');
    expect(host.querySelector('[name=code]')).toBeNull();
    await click('Accept custody of Parcel-31');
    expect(host.querySelectorAll('[name=code]')).toHaveLength(1);
    expect(host.textContent).toContain('Parcel-31 · Custody Accepted');
  });

  it('separates offer, guard acceptance, round status and the current security report', async () => {
    await mount(<Preview initial="supervisor" />);
    await click('Inspect North-round');
    expect(host.textContent).toContain('Remaining checkpoints · Lift-2');
    await fill('[name=duty]', 'Guard-3');
    await click('Offer SOS-17');
    expect(host.textContent).toContain('Await guard acceptance');
    expect(host.textContent).toContain('Incident count agrees');
    expect(host.textContent).toContain('4 of 4');
  });

  it('retains original terms for an audited sale and holds only the contested amount', async () => {
    await mount(<Preview initial="finance" />);
    await input('partner', 'Partner-2');
    await click('Open account');
    await input('approval', 'Approval-2');
    await input('rules', 'Rules-4');
    await input('effective', '2027-02-01T10:00');
    await click('Confirm approved terms');
    await click('Inspect sale terms');
    expect(host.textContent).toContain('Sale terms version 2');
    expect(host.textContent).toContain('Terms-8 · Version 3');
    await input('amount', '50000');
    await input('disputeEvidence', 'Item-9');
    await click('Open dispute');
    expect(host.textContent).toContain('Available to instruct₹34,700.00');
    expect(host.textContent).toContain('Hold-8 · Held · ₹500.00');
    await fill('[name=resolution]', 'ADJUST');
    await input('decision', 'Evidence-3');
    await click('Confirm dispute resolution');
    expect(host.textContent).toContain('Hold-8 · Adjusted');
    expect(host.textContent).toContain('Payable₹34,700.00');
    await input('refund', 'Refund-5');
    await click('Check refund');
    expect(host.textContent).toContain('Refund-5 · Reversed');
    expect(host.textContent).toContain('Change-5');
  });

  const formats = [
    ['BANNER', { asset0: 'Picture-1', alt0: 'Foyer' }, 'Picture-1 · Foyer'],
    ['GALLERY', { event: 'Concert', asset0: 'Picture-1', alt0: 'Foyer' }, 'Event Concert'],
    ['OFFER', { sponsor: 'Sponsor-1', sponsorType: 'BRAND', copy: 'One per person' }, 'Brand · Sponsor-1'],
    ['PAID_PLACEMENT', { campaign: 'Paid-2', asset0: 'Image', alt0: 'Programme', sponsor: 'Cafe' }, 'Campaign Paid-2'],
    ['LISTING', { outlet: 'Cafe', place: 'Atrium', where: 'Level 2', open: '2027-02-02T08:00', close: '2027-02-02T18:00' }, 'Level 2'],
    ['POLL', { prompt0: 'Choose lunch', choices0: 'Wrap\nRice' }, 'Choose lunch'],
    ['SURVEY', { prompt0: 'How was lunch?', choices0: 'Good\nGreat' }, 'How was lunch?'],
    ['NEWS', { copy: 'Campus news' }, 'Campus news'],
    ['HOME', { copy: 'Member welcome' }, 'Member welcome'],
  ] as const;
  for (const [kind, fields, copy] of formats) it('composes and revises a ' + kind + ' draft', async () => {
    await mount(<Preview initial="content" />);
    await input('title', 'Morning update');
    await fill('[name=formatType]', kind);
    if (kind === 'SURVEY') {
      await click('Add question');
      await click('Remove last');
    }
    for (const [name, value] of Object.entries(fields)) await fill('[name=' + name + ']', value);
    await click('Save draft');
    expect(host.textContent).toContain(copy);
    await input('headline', 'Final headline');
    await click('Save revision');
    expect(host.textContent).toContain('Revision saved · Version 2');
    expect(host.textContent).toContain('Final headline');
    expect(host.textContent).toContain(copy);
  });

  it('requires more than one choice per poll prompt', async () => {
    await mount(<Preview initial="content" />);
    await input('title', 'Activity');
    await fill('[name=formatType]', 'POLL');
    await input('prompt0', 'Choose a sport');
    await fill('[name=choices0]', 'One');
    await click('Save draft');
    expect(host.textContent).toContain('Enter 2 to 12 choices');
    expect(host.textContent).not.toContain('Schedule poll');
  });
});

type SampleReply = (key: OperationName, path: string, body: Record<string, unknown>) => unknown;
const primary: Record<Role, OperationName[]> = {
  'site-admin': ['listVerificationCases'], supervisor: ['getSecurityOverview'], content: ['previewPublication'],
  reception: ['listParcels', 'listExpectedVisitors'], 'lobby-manager': ['listServiceRequests', 'listTowerBookings'],
  finance: ['getDailyReconciliation', 'getReconciliationExceptions'],
};

// Only tests supply a transport. Match exact method and gateway path so an accidental
// operation with a valid response shape cannot silently stand in for another one.
async function connect(role: Role, keys: OperationName[], reply?: SampleReply, resource = 'campus-1') {
  const allowed = [...primary[role], ...keys];
  const person = { ...authority(), role, resource, shiftId: 'shift-1', permissions: allowed.map(key => operations[key].permission) };
  const requests: { key: OperationName; path: string; body: Record<string, unknown> }[] = [];
  const transport: ApiTransport = async ({ method, path, headers, body: raw }) => {
    const key = allowed.find(name => {
      const route = operations[name];
      const parts = route.path.split('/');
      const current = path.split('?')[0].split('/');
      return route.method === method && parts.length === current.length &&
        parts.every((part, index) => part.startsWith('{') || current[index] === part);
    });
    if (!key) throw new Error('Request outside the test assignment');
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ key, path, body });
    return { status: 200, headers, body: reply?.(key, path, body) ?? operations[key].example.output };
  };
  const journal = { reserve: vi.fn(async () => crypto.randomUUID()), acknowledge: vi.fn(), review: vi.fn() };
  const binding = openWorkspace({ ...access(person, transport), journal, businessDay: role === 'supervisor' ? '2026-12-16' : '2026-12-15',
    publicationId: role === 'content' || keys.includes('previewPublication') ? 'deal-1' : undefined });
  expect(binding).toBeTruthy();
  await mount(<ConnectedPortal binding={binding} />);
  await vi.waitFor(async () => {
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector('fieldset'), host.textContent ?? '').toBeTruthy();
  });
  return { calls: (key: OperationName) => requests.filter(row => row.key === key), journal };
}

const financeReport = {
  day: '2026-12-15', freshness: 'CURRENT', asOf: '2026-12-15T18:29:00Z', version: 7,
  result: { type: 'FINANCE_DAILY', reconciliationId: 'snapshot-1', collectionsPaise: 4000000, refundsPaise: 0, payoutsPaise: 3470000,
    retainedPaise: 480000, disputedPaise: 50000, carryForwardPaise: 50000, unexplainedItems: 0 },
};
const exportKeys: OperationName[] = ['getScopedReport', 'requestReportExport', 'getReportExport', 'claimReportDownload', 'downloadReportExport'];

describe('Scoped reports, access receipts and one-use downloads', () => {
  it('selects the same completed IST day for the ledger, exceptions and report, resetting stale closure confirmations', async () => {
    const { calls } = await connect('finance', ['getScopedReport', 'closeReconciliationDay'], (key, path) => {
      const query = new URL(path, 'https://pilot.invalid').searchParams;
      if (key === 'getDailyReconciliation') return {
        ...operations.getDailyReconciliation.example.output, businessDay: query.get('businessDay'),
      };
      if (key === 'getReconciliationExceptions') return { items: [] };
      if (key === 'getScopedReport') return { ...financeReport, day: query.get('day') };
    });
    expect(button('Close day').disabled).toBe(true);
    await input('businessDay', '2026-12-16');
    await click('View day');
    expect(calls('getDailyReconciliation')).toHaveLength(1);
    for (const day of ['2026-12-14', '2026-12-13']) {
      await input('businessDay', day);
      await click('View day');
      await visible(day + ' · IST');
      await visible('Report and ledger figures agree');
      expect(calls('getDailyReconciliation').at(-1)?.path).toContain('businessDay=' + day);
      expect(calls('getReconciliationExceptions').at(-1)?.path).toContain('businessDay=' + day);
      expect(calls('getScopedReport').at(-1)?.path).toContain('day=' + day);
      expect(host.textContent).not.toContain('Confirm closure');
      expect(button('Close day').disabled).toBe(false);
      await click('Close day');
      await visible('Confirm closure for ' + day);
    }
    expect(calls('closeReconciliationDay')).toHaveLength(0);
  });

  it('checks the authoritative export at every step and never prefetches a claim or downloaded CSV', async () => {
    const createUrl = vi.fn(() => 'blob:local-claim');
    const revoke = vi.fn();
    const linkClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL = createUrl;
      static override revokeObjectURL = revoke;
    });
    let exportId = '';
    let downloaded = false;
    const { calls, journal } = await connect('finance', exportKeys, (key, _path, body) => {
      if (key === 'getScopedReport') return financeReport;
      if (key === 'requestReportExport') {
        exportId = String(body.exportId);
        return { ...operations.requestReportExport.example.output, exportId };
      }
      if (key === 'getReportExport') return downloaded
        ? { exportId, version: 5, snapshotVersion: 7, state: { status: 'ACCESSED', accessedAt: '2026-12-15T18:48:00Z' } }
        : { ...operations.getReportExport.example.output, exportId };
      if (key === 'claimReportDownload') return { ...operations.claimReportDownload.example.output, exportId };
      if (key === 'downloadReportExport') {
        downloaded = true;
        return { ...operations.downloadReportExport.example.output, exportId, csv: 'day,disputedPaise\r\n2026-12-15,50000\r\n' };
      }
    });
    await visible('Report and ledger figures agree');
    await click('Request CSV');
    await visible('Export requested');
    expect(calls('requestReportExport')[0].body).toEqual({ exportId, day: '2026-12-15', type: 'FINANCE_DAILY', snapshotVersion: 7 });
    expect(calls('getReportExport')).toHaveLength(0);
    await click('Check export');
    await visible('Claim download');
    expect(calls('claimReportDownload')).toHaveLength(0);
    await click('Claim download');
    await visible('Download CSV once');
    expect(calls('downloadReportExport')).toHaveLength(0);
    await act(async () => {
      const save = button('Download CSV once');
      save.click();
      save.click();
    });
    await visible('Download sent to this browser');
    expect(calls('downloadReportExport')).toHaveLength(1);
    expect(calls('downloadReportExport')[0].path).toContain('/' + exportId + '/downloads/download_demo_01');
    expect(createUrl).toHaveBeenCalledOnce();
    expect(linkClick).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledWith('blob:local-claim');
    linkClick.mockRestore();
    await click('Check export');
    await visible('Accessed');
    expect(host.innerHTML).not.toContain('download_demo_01');
    expect(host.innerHTML).not.toContain('disputedPaise');
    expect(journal.acknowledge).toHaveBeenCalledTimes(2);
  });

  it('keeps a delayed mismatch visible without offering export or ledger closure', async () => {
    const { calls } = await connect('finance', exportKeys, key => key === 'getScopedReport'
      ? { ...financeReport, freshness: 'DELAYED', result: { ...financeReport.result, collectionsPaise: 3900000 } } : undefined);
    await visible('Figures differ');
    expect(host.textContent).toContain('Wait for current figures');
    expect(host.textContent).not.toContain('Close day');
    expect(host.textContent).not.toContain('Request CSV');
    expect(calls('requestReportExport')).toHaveLength(0);
  });

  it('rejects a finance snapshot from another day before exposing its totals', async () => {
    const person = { ...authority(), role: 'finance', permissions: [...primary.finance, ...exportKeys].map(key => operations[key].permission) };
    const source = access(person, async ({ path, headers }) => ({
      status: 200, headers, body: path.includes('/reports/') ? { ...financeReport, day: '2026-12-14' }
        : path.includes('exceptions') ? operations.getReconciliationExceptions.example.output : operations.getDailyReconciliation.example.output,
    }));
    await mount(<ConnectedPortal binding={openWorkspace({ ...source, businessDay: '2026-12-15' })} />);
    await visible('Staff access required');
    expect(host.innerHTML).not.toContain('snapshot-1');
  });

  it('checks the selected publication, distinct counts, survey answers and report scope', async () => {
    const { calls } = await connect('content', ['getScopedReport', 'getSurveyResults'], key => {
      if (key === 'previewPublication') return { ...operations.previewPublication.example.output, draft: {
        title: 'Which class?', content: { kind: 'POLL', question: { questionId: 'q1', prompt: 'Choose an activity',
          choices: [{ choiceId: 'c1', label: 'Cooking' }, { choiceId: 'c2', label: 'Painting' }] } },
      } };
      if (key === 'getSurveyResults') return { ...operations.getSurveyResults.example.output, id: 'deal-1' };
      if (key === 'getScopedReport') return { ...financeReport, result: {
        type: 'CONTENT_ENGAGEMENT', publicationId: 'deal-1', views: 304, taps: 72, redemptions: 11,
      } };
    });
    await visible('Painting · 1');
    expect(host.textContent).toContain('Cooking · 0');
    expect(host.textContent).toContain('Views304Taps72Redemptions11');
    expect(calls('getScopedReport')[0].path).toContain('CONTENT_ENGAGEMENT');
    expect(calls('getScopedReport')[0].path).toContain('itemId=deal-1');
    expect(host.textContent).not.toContain('Request CSV');
  });

  const checks = [
    ['site-admin', 'getIdentityOperation', 'synthetic-operation-ref-001', 'employment-a'],
    ['supervisor', 'getAccessOperationStatus', 'op1', 'decision1'],
    ['lobby-manager', 'getWorkplaceOperation', 'operation-1', 'repair-1'],
    ['reception', 'getVisitorOperationStatus', 'operation-f', 'collection-1'],
    ['finance', 'getFinanceOperation', 'operation-8', 'ob-8'],
    ['content', 'getContentOperation', 'operation-2', 'draft-1'],
  ] as const;
  for (const [role, key, id, result] of checks) it('checks a ' + role + ' operation without resending its command', async () => {
    const extra: OperationName[] = role === 'content' ? [key, 'createPublication'] : [key];
    const { calls, journal } = await connect(role, extra, op => op === 'getContentOperation'
      ? { outcome: { status: 'COMMITTED', id: 'draft-1', version: 1 } } : undefined, role === 'lobby-manager' ? 'tower-b' : 'campus-1');
    await input('reference', id);
    await click('Check receipt');
    await visible('Operation status · Committed · ' + result);
    expect(calls(key)).toHaveLength(1);
    expect(calls(key)[0].path).toContain(id);
    expect(host.querySelector<HTMLInputElement>('[name=reference]')?.value).toBe('');
    expect(journal.reserve).not.toHaveBeenCalled();
  });
});

describe('Connected duty queues and assigned resources', () => {
  it('uses opaque cursors, returns to previous reviews and never offers a site-admin report', async () => {
    const { calls } = await connect('site-admin', exportKeys, (key, path) => {
      if (key !== 'listVerificationCases') return;
      return path.includes('cursor=opaque-page-2')
        ? { cases: [{ ...operations.listVerificationCases.example.output.cases[0], caseId: 'second-review' }] }
        : { ...operations.listVerificationCases.example.output, nextCursor: 'opaque-page-2' };
    });
    await click('Next reviews');
    await visible('second-review');
    expect(host.textContent).not.toContain('review-a');
    expect(host.innerHTML).not.toContain('opaque-page-2');
    await click('Previous reviews');
    await visible('review-a');
    expect(calls('listVerificationCases').some(row => row.path.endsWith('cursor=opaque-page-2'))).toBe(true);
    expect(calls('getScopedReport')).toHaveLength(0);
  });

  it('reads the selected campus roster and reports separate alert cohort outcomes after confirmation', async () => {
    const { calls } = await connect('site-admin', ['createEmergencyBroadcast', 'getEmergencyBroadcast', 'assignOperatorDuty', 'revokeGrant']);
    await input('campaign', 'exercise1');
    await input('template', 'testTemplate');
    await input('templateVersion', '1');
    await click('Review alert');
    await click('Cancel alert');
    expect(calls('createEmergencyBroadcast')).toHaveLength(0);
    await input('campaign', 'exercise1');
    await input('template', 'testTemplate');
    await input('templateVersion', '1');
    await click('Review alert');
    await click('Confirm drill');
    await visible('alert1');
    await click('Check delivery');
    await visible('Partial failure');
    expect(calls('createEmergencyBroadcast')[0].body).toEqual(operations.createEmergencyBroadcast.example.input);
    expect(calls('getEmergencyBroadcast')[0].path).toContain('/alert1');
    await input('guard', 'operator-a');
    await input('roster', 'assignment-a');
    await input('gate', 'gate-2');
    await input('start', '2026-12-16T08:30');
    await input('end', '2026-12-16T16:30');
    await click('Assign guard');
    await visible('Revoke duty');
    await click('Revoke duty');
    await click('Confirm revocation of grant-g');
    await visible('Legacy denial Pending');
    expect(calls('revokeGrant')[0].path).toContain('grant-g');
    expect(calls('revokeGrant')[0].body.expectedVersion).toBe(1);
  });

  it('keeps a resource-specific site grant out of broadcasts and other parking pools', async () => {
    const { calls } = await connect('site-admin', ['getParkingAvailability', 'setParkingAllocation',
      'createEmergencyBroadcast', 'getEmergencyBroadcast'], undefined, 'pool-other');
    await visible('Parking allocation unavailable');
    expect(host.textContent).not.toContain('Update quotas');
    expect(host.textContent).not.toContain('Review alert');
    expect(calls('getEmergencyBroadcast')).toHaveLength(0);
  });

  it('uses the assigned pool version, approved timetable and only read-only retail previews', async () => {
    const { calls } = await connect('site-admin', ['getParkingAvailability', 'setParkingAllocation',
      'listShuttleTimetables', 'publishShuttleTimetable', 'listRetailListings', 'previewPublication'], undefined, 'pool-1');
    await visible('Update quotas');
    await visible('Morning special');
    await visible('Craft stall');
    expect(host.textContent).not.toContain('Revise publication');
    await input('fixed', '2');
    await input('flexible', '1');
    await click('Update quotas');
    await visible('Parking allocation updated');
    expect(calls('setParkingAllocation')[0].body).toMatchObject({ expectedVersion: operations.getParkingAvailability.example.output.version, fixedQuota: 2, flexibleQuota: 1 });
    await input('0-1', '2026-12-15T10:30');
    await click('Publish timetable');
    await visible('East loop published');
    expect(calls('publishShuttleTimetable')[0].body).toMatchObject({ expectedVersion: 2,
      runs: [{ runId: 'run-1', stops: [{ locationId: 'stop-a', departureAt: '2026-12-15T04:30:00.000Z' },
        { locationId: 'stop-b', departureAt: '2026-12-15T05:00:00.000Z' }] }] });
  });

  it('checks the selected booking slot immediately before pausing its availability', async () => {
    const { calls } = await connect('site-admin', ['listBookingSlots', 'getBookingSlot', 'setBookingSlotAvailability'], undefined, 'tower-b');
    await visible('Pause Badminton court 2');
    await click('Pause Badminton court 2');
    await visible('Badminton court 2 · Paused');
    expect(calls('getBookingSlot')).toHaveLength(1);
    expect(calls('setBookingSlotAvailability')[0].body).toMatchObject({ expectedVersion: 4, availability: 'PAUSED' });
  });

  it('offers a responder only from active duties and compares daily counts without double-counting an alert', async () => {
    const { calls } = await connect('supervisor', ['listIncidentAlerts', 'getIncident', 'recordIncidentResponse',
      'getPatrolRound', 'getScopedReport'], key => {
      if (key === 'getScopedReport') return { ...financeReport, day: '2026-12-16', result: {
        type: 'SECURITY_DAILY', staffedGates: 1, guardsOnDuty: 1, roundsCompleted: 0, incidents: 1, responses: 0, medianResponseMs: null,
      } };
      if (key === 'recordIncidentResponse') return { ...operations.listIncidentAlerts.example.output.alerts[0], version: 2 };
    });
    await visible('Incident count agrees');
    await visible('Urgent calls');
    expect(host.querySelectorAll('[name=duty]')).toHaveLength(1);
    await click('Inspect round1');
    await visible('Remaining checkpoints · point1');
    await fill('[name=duty]', 'duty1');
    await click('Offer sos1');
    await visible('Await guard acceptance');
    expect(calls('recordIncidentResponse')[0].body).toMatchObject({ expectedVersion: 1, response: { action: 'OFFER', targetDutyId: 'duty1' } });
    expect(calls('getScopedReport')[0].path).toContain('SECURITY_DAILY');
    expect(host.textContent).not.toContain('Close incident');
  });

  it('limits the lobby to the selected tower and historic help version', async () => {
    const { calls } = await connect('lobby-manager', ['getServiceRequest', 'listHelpCases', 'getHelpHistory',
      'replyToHelpCase', 'resolveHelpCase'], undefined, 'tower-b');
    await click('Inspect repair-1');
    await visible('Inspecting the light');
    await click('Read help-1');
    await visible('When do the lockers open?');
    await fill('[name=reply]', 'The lockers open at 8 am.');
    await click('Send response');
    await visible('Reply recorded');
    expect(calls('replyToHelpCase')[0].body).toMatchObject({ expectedVersion: 1, body: 'The lockers open at 8 am.' });
    expect(calls('resolveHelpCase')).toHaveLength(0);
  });

  it('links a found item to a lost report on the selected page and announces the receipt', async () => {
    const found = operations.reportWorkplaceItem.example.output;
    const lost = { ...found, kind: 'LOST', id: 'lost-1' };
    const { calls, journal } = await connect('reception', ['listWorkplaceItems', 'getWorkplaceItem', 'reportWorkplaceItem'], (key, path) => {
      if (key !== 'listWorkplaceItems') return;
      return path.includes('cursor=more-items')
        ? { items: [{ ...lost, id: 'lost-2' }, found], nextCursor: null }
        : { items: [lost, found], nextCursor: 'more-items' };
    });
    await visible('lost-1');
    const control = () => host.querySelector<HTMLSelectElement>('select[name=matchedLostReportId]')!;
    await act(async () => control().closest('details')!.querySelector('summary')!.click());
    expect(control().labels[0].textContent).toBe('Match a lost report (optional)');
    expect(document.getElementById(control().getAttribute('aria-describedby')!)?.textContent).toContain('Changing pages clears the match');
    expect(control().value).toBe('');
    expect(Array.from(control().options, option => option.text)).toEqual(['No match', 'Bag · room-6b · lost-1']);
    await input('category', 'Bag');
    await input('foundAt', 'room-6b');
    await input('description', 'Blue carry bag');
    await fill('[name=matchedLostReportId]', 'lost-1');
    await click('Next property');
    await visible('lost-2');
    expect(control().value).toBe('');
    expect(host.textContent).not.toContain('lost-1');
    expect(host.innerHTML).not.toContain('more-items');
    await fill('[name=matchedLostReportId]', 'lost-2');
    await click('Report item');
    await visible('item-1 · Reported · Linked to lost report lost-2');
    expect(host.querySelector('[role=status][data-state=success]')?.textContent).toContain('Linked to lost report lost-2');
    expect(calls('reportWorkplaceItem').map(request => request.body)).toEqual([{
      ...operations.reportWorkplaceItem.example.input, reportRef: expect.any(String), matchedLostReportId: 'lost-2',
    }]);
    expect(calls('getWorkplaceItem')).toHaveLength(0);
    expect(journal.acknowledge).toHaveBeenCalledWith(expect.any(String), 'CONFIRMED');
    await visible('lost-1');
    expect(control().value).toBe('');
    expect(host.querySelector<HTMLInputElement>('[name=category]')?.value).toBe('');
  });

  it('discards a lost report selection on duty replacement and refuses references outside the current list', async () => {
    const keys: OperationName[] = ['listWorkplaceItems', 'reportWorkplaceItem'];
    const reports: SampleReply = key => key === 'listWorkplaceItems' ? {
      items: [{ ...operations.reportWorkplaceItem.example.output, kind: 'LOST', id: 'lost-1' }], nextCursor: null,
    } : undefined;
    await connect('reception', keys, reports, 'tower-a');
    await visible('lost-1');
    await fill('[name=matchedLostReportId]', 'lost-1');
    const { calls, journal } = await connect('reception', keys, reports, 'tower-b');
    await visible('lost-1');
    const control = host.querySelector<HTMLSelectElement>('[name=matchedLostReportId]')!;
    expect(control.value).toBe('');
    control.add(new Option('Unlisted', 'other-principal'));
    await fill('[name=matchedLostReportId]', 'other-principal');
    await input('category', 'Bag');
    await input('foundAt', 'room-6b');
    await input('description', 'Blue carry bag');
    await click('Report item');
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Check the supplied details');
    expect(calls('reportWorkplaceItem')).toHaveLength(0);
    expect(journal.reserve).not.toHaveBeenCalled();
  });

  it('requires claim evidence and the held item version for one return', async () => {
    let state = operations.getItemClaim.example.output.state;
    let version = 1;
    const { calls } = await connect('reception', ['listWorkplaceItems', 'getWorkplaceItem', 'listItemClaims', 'getItemClaim',
      'reviewItemClaim', 'recordItemReturn', 'reportWorkplaceItem', 'offerItemCustody'], key => {
      if (key === 'listWorkplaceItems') return { items: [{ ...operations.listWorkplaceItems.example.output.items[0], mine: true }], nextCursor: null };
      if (key === 'listItemClaims') return { claims: [{ ...operations.listItemClaims.example.output.claims[0], version, state }], nextCursor: null };
      if (key === 'getItemClaim') return { ...operations.getItemClaim.example.output, state, version };
      if (key === 'reviewItemClaim') { state = 'VERIFIED'; version = 2; }
      if (key === 'recordItemReturn') { state = 'RETURNED'; version = 3; }
    });
    await visible('Inspect claim-1');
    expect(host.textContent).not.toContain('Confirm return');
    await click('Inspect claim-1');
    await visible('Yellow stitching inside the flap');
    await input('decisionRef', 'Proof-1');
    await fill('[name=decision]', 'VERIFY');
    await click('Record decision');
    await visible('Confirm return');
    await input('receipt', 'Receipt-2');
    await click('Confirm return');
    await visible('claim-1 · Returned');
    expect(calls('recordItemReturn')[0].body).toMatchObject({ expectedVersion: 2, expectedItemVersion: 2, receiptRef: 'Receipt-2' });
    expect(host.querySelector('[name=receipt]')).toBeNull();
    expect(host.querySelector<HTMLSelectElement>('[name=matchedLostReportId]')?.disabled).toBe(true);
    expect(host.textContent).toContain('You can file without a match');
    await input('category', 'Bag');
    await input('foundAt', 'Room-1');
    await input('description', 'Carry bag');
    await click('Report item');
    await visible('item-1 · Reported');
    expect(calls('reportWorkplaceItem')[0].body.kind).toBe('FOUND');
    expect(calls('reportWorkplaceItem')[0].body).not.toHaveProperty('matchedLostReportId');
  });

  it('withholds other operators’ property and parcel actions, including self-acceptance after offering', async () => {
    const { calls } = await connect('reception', ['listWorkplaceItems', 'getWorkplaceItem', 'listItemClaims', 'getItemClaim',
      'reviewItemClaim', 'recordItemReturn', 'offerItemCustody', 'acceptItemCustody', 'acceptParcelHandover', 'offerParcelHandover'], key => {
      if (key === 'listParcels') return { parcels: [
        { ...operations.offerParcelHandover.example.output, mine: true, awaitingMe: false },
        { ...operations.offerParcelHandover.example.output, id: 'incoming-parcel', mine: false, awaitingMe: true },
      ] };
      if (key === 'listWorkplaceItems') {
        const item = operations.listWorkplaceItems.example.output.items[0];
        return { items: [{ ...item, mine: false },
          { ...item, id: 'outgoing-item', state: 'TRANSFER_PENDING', mine: true, awaitingMe: false },
          { ...item, id: 'incoming-item', state: 'TRANSFER_PENDING', mine: false, awaitingMe: true },
        ], nextCursor: null };
      }
    });
    await visible('Accept custody of incoming-parcel');
    await visible('Accept incoming-item');
    await visible('Inspect claim-1');
    expect(host.textContent).not.toContain('Accept custody of parcel-1');
    expect(host.textContent).not.toContain('Accept outgoing-item');
    expect(host.textContent).not.toContain('Offer custody of item-1');
    await click('Inspect claim-1');
    await visible('Open the matching item page and confirm custody');
    expect(host.querySelector('[name=decisionRef],[name=receipt]')).toBeNull();
    expect(calls('recordItemReturn')).toEqual([]);
    expect(calls('acceptParcelHandover')).toEqual([]);
  });

  it('issues and cancels a publication event under the assigned content resource', async () => {
    const { calls } = await connect('content', ['listCampusEvents', 'createCampusEvent', 'cancelCampusEvent']);
    await visible('Evening concert');
    await input('eventRef', 'show-008');
    await input('eventTitle', 'Concert');
    await input('venue', 'hall-7');
    await input('doors', 'door-a, door-b');
    await input('price', '20000');
    await input('capacity', '80');
    for (const [field, value] of Object.entries({ salesOpenAt: '09:00', salesCloseAt: '12:00', admissionOpensAt: '12:05',
      admissionClosesAt: '13:00', startsAt: '12:30', endsAt: '14:00' })) await input(field, '2027-01-15T' + value);
    await click('Publish event');
    await visible('Evening concert · Published');
    expect(calls('createCampusEvent')[0].body).toMatchObject({ doorIds: ['door-a', 'door-b'], capacity: 80,
      startsAt: '2027-01-15T07:00:00.000Z' });
    await click('Cancel Evening concert');
    expect(calls('cancelCampusEvent')).toHaveLength(0);
    await click('Confirm cancellation');
    await visible('Check refunds separately');
    expect(calls('cancelCampusEvent')[0].body.expectedVersion).toBe(1);
  });

  it('updates the authorised payout dispute with the version from its own receipt', async () => {
    const { calls } = await connect('finance', ['getPartnerTerms', 'getPartnerPayouts', 'getRefund', 'openPayoutDispute', 'resolvePayoutDispute'],
      key => key === 'getPartnerPayouts' ? { items: [{ ...operations.getPartnerPayouts.example.output.items[0],
        heldPaise: 0, instructedPaise: 0, settledPaise: 0 }] } : undefined);
    await input('partner', 'organiser-8');
    await click('Open account');
    await visible('Inspect sale terms');
    await click('Inspect sale terms');
    await visible('Sale terms verified');
    await input('amount', '50000');
    await input('disputeEvidence', 'claim-8');
    await click('Open dispute');
    await visible('Confirm dispute resolution');
    await input('decision', 'decision-8');
    await fill('[name=resolution]', 'RELEASE');
    await click('Confirm dispute resolution');
    await visible('dispute-8 · Released');
    expect(calls('openPayoutDispute')[0].body.expectedVersion).toBe(3);
    expect(calls('resolvePayoutDispute')[0].body).toMatchObject({ expectedVersion: 1, resolution: 'RELEASE' });
    await input('refund', 'refund-8');
    await click('Check refund');
    await visible('refund-8 · Reversed');
    expect(host.textContent).toContain('cancel-8');
  });

  it('traces a payout outside the exception list and clears its entries on partner change', async () => {
    const { calls } = await connect('finance', ['getPartnerPayouts', 'getFinanceTrace'], (key, path) => {
      if (key === 'getReconciliationExceptions') return { items: [] };
      if (key === 'getPartnerPayouts') return path.includes('/outlet-b/') ? { items: [] } : {
        items: [{ ...operations.getPartnerPayouts.example.output.items[0], obligationId: 'ob-8' }],
      };
      if (key === 'getFinanceTrace') return { ...operations.getFinanceTrace.example.output,
        entries: [{ ...operations.getFinanceTrace.example.output.entries[0], reverses: { journalId: 'journal-7', legNo: 1 } }] };
    });
    await input('partner', 'organiser-8');
    await click('Open account');
    await visible('Trace payout payout-8');
    expect(calls('getFinanceTrace')).toHaveLength(0);
    await click('Trace payout payout-8');
    await visible('Reverses journal-7');
    expect(host.textContent).toContain('Cash due₹160.00');
    expect(host.textContent).toContain('attempt-8 · Meal card · ₹160.00 · Captured');
    expect(calls('getFinanceTrace')[0].path).toMatch(/obligations\/ob-8\/entries$/);
    await click('Refresh finance records');
    await visible('Finance records refreshed');
    expect(calls('getFinanceTrace')).toHaveLength(2);
    await input('partner', 'outlet-b');
    await click('Open account');
    await visible('No payouts found');
    expect(host.textContent).not.toContain('journal-7');
    expect(host.textContent).not.toContain('receipt-8');
  });

  it('keeps the ledger available while a failed report is retried and withholds export until verified', async () => {
    let ready = false;
    const { calls } = await connect('finance', exportKeys, key =>
      key === 'getScopedReport' ? ready ? financeReport : {} : undefined);
    await visible('Report unavailable');
    expect(host.textContent).toContain('case-8');
    expect(host.textContent).not.toContain('Request CSV');
    ready = true;
    await click('Retry report');
    await visible('Request CSV');
    expect(calls('getScopedReport')).toHaveLength(2);
    expect(calls('getDailyReconciliation')).toHaveLength(1);
  });
});

describe('Stale records and recovery', () => {
  it('moves focus to the next unresolved approval and then the review queue', async () => {
    await mount(<Preview />);
    await click('Approve Review-024');
    expect(document.activeElement).toBe(button('Approve Review-025'));
    await click('Approve Review-025');
    expect(document.activeElement?.textContent).toContain('No sign-ups need review.');
  });

  it('rejects an outlet outside the site assignment and stops a stale slot update before dispatch', async () => {
    const { calls, journal } = await connect('site-admin', ['listCampusOutlets', 'listBookingSlots', 'getBookingSlot',
      'setBookingSlotAvailability'], key => key === 'getBookingSlot'
      ? { ...operations.getBookingSlot.example.output, version: 5 } : undefined, 'tower-b');
    await visible('Outlet assignment changed');
    expect(host.textContent).not.toContain('Cafe A');
    await click('Pause Badminton court 2');
    await visible('This slot changed');
    expect(calls('setBookingSlotAvailability')).toHaveLength(0);
    expect(journal.reserve).not.toHaveBeenCalled();
    expect(host.querySelector('fieldset')?.disabled).toBe(true);
  });

  it('keeps tower requests readable during a booking interruption and retries only that feed', async () => {
    let failed = false;
    const { calls } = await connect('lobby-manager', [], key => {
      if (!failed && key === 'listTowerBookings') {
        failed = true;
        throw new Error('Source unavailable');
      }
    }, 'tower-b');
    await visible('Retry bookings');
    expect(host.textContent).toContain('Light flickering');
    expect(host.textContent).toContain('Incomplete');
    expect(host.textContent).not.toContain('No confirmed bookings');
    await click('Retry bookings');
    await visible('Booking feed refreshed');
    expect(calls('listServiceRequests')).toHaveLength(1);
    expect(calls('listTowerBookings')).toHaveLength(2);
    expect(host.textContent).not.toContain('Incomplete');
  });

  it('keeps a signed-in publisher on a fresh form after withdrawn content expires', async () => {
    let revoked = false;
    const { calls } = await connect('content', ['createPublication', 'withdrawPublication'], key => {
      if (key === 'previewPublication' && revoked) throw new Error('Withdrawn');
      if (key === 'withdrawPublication') revoked = true;
    });
    await visible('Morning special');
    await click('Withdraw offer');
    await visible('Withdrawn · deal-1');
    expect(host.textContent).not.toContain('Morning special');
    expect(host.textContent).toContain('Save draft');
    expect(calls('withdrawPublication')[0].body.expectedVersion).toBe(2);
    await input('publicationId', 'not a reference');
    await click('Open preview');
    expect(host.textContent).toContain('Enter a valid publication reference.');
  });

  it('uses the authorised publication reference and can start another draft without withdrawing it', async () => {
    const { calls } = await connect('content', ['createPublication', 'revisePublication'], (key, path) => {
      if (key === 'previewPublication' && path.includes('notice-2')) return {
        ...operations.previewPublication.example.output, id: 'notice-2', draft: { title: 'Replacement', content: { kind: 'NEWS', body: 'Opening soon' } },
      };
    });
    await input('publicationId', 'notice-2');
    await click('Open preview');
    await visible('Opening soon');
    expect(host.textContent).not.toContain('Morning special');
    await click('Start another draft');
    expect(host.textContent).toContain('New publication');
    expect(calls('withdrawPublication')).toHaveLength(0);
    await input('title', 'News item');
    await fill('[name=copy]', 'Today’s events');
    await click('Save draft');
    await visible('Morning special');
    expect(calls('createPublication')).toHaveLength(1);
  });
});

describe('Checks before and after dispatch', () => {
  it('leaves no pending journal reference for a locally invalid registration', async () => {
    const { calls, journal } = await connect('site-admin', ['registerTenant']);
    await input('tenant', 'not a valid reference');
    await input('admin', 'admin-1');
    await click('Register tenant');
    await visible('Check the supplied details.');
    expect(calls('registerTenant')).toHaveLength(0);
    expect(journal.reserve).not.toHaveBeenCalled();
  });

  it('consults the access record after an interrupted file response without using the claim twice', async () => {
    let exportId = '';
    let consumed = false;
    const { calls } = await connect('finance', exportKeys, (key, _path, body) => {
      if (key === 'getScopedReport') return financeReport;
      if (key === 'requestReportExport') {
        exportId = String(body.exportId);
        return { ...operations.requestReportExport.example.output, exportId };
      }
      if (key === 'getReportExport') return consumed
        ? { exportId, snapshotVersion: 7, version: 5, state: { status: 'ACCESSED', accessedAt: '2026-12-15T18:48:00Z' } }
        : { ...operations.getReportExport.example.output, exportId };
      if (key === 'claimReportDownload') return { ...operations.claimReportDownload.example.output, exportId };
      if (key === 'downloadReportExport') {
        consumed = true;
        throw new Error('Interrupted after consumption');
      }
    });
    await visible('Request CSV');
    await click('Request CSV');
    await click('Check export');
    await click('Claim download');
    await click('Download CSV once');
    expect(host.textContent).not.toContain('Download CSV once');
    expect(host.textContent).not.toContain('Download sent');
    await click('Check export');
    await visible('Accessed');
    expect(calls('downloadReportExport')).toHaveLength(1);
    expect(calls('claimReportDownload')).toHaveLength(1);
  });
});
