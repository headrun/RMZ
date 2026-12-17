import { describe, expect, it, vi } from 'vitest';
import { createService, type BigQueryAdapter, type Report } from '../src/index.ts';
import { actor, benefits, benefitsInput, benefitView, claim, fixture, initial, ref, request, scope, selection, start } from './fixtures.ts';

describe('PRD-40 report boundary', () => {
  const cases: [string, Report['result'], string?][] = [
    ['tenant-admin', { type: 'TENANT_USAGE', fixedBaysUsed: 5, flexibleBaysUsed: 2,
      visitorArrivals: 4, voucherRedemptions: 2, confirmedBookings: 3 }],
    ['supervisor', { type: 'SECURITY_DAILY', staffedGates: 2, guardsOnDuty: 4,
      roundsCompleted: 8, incidents: 0, responses: 0, medianResponseMs: null }],
    ['content', { type: 'CONTENT_ENGAGEMENT', publicationId: 'news1', views: 10, taps: 3, redemptions: 1 }, 'news1'],
    ['finance', { type: 'FINANCE_DAILY', reconciliationId: 'ledger1', collectionsPaise: 20000, refundsPaise: 1000,
      payoutsPaise: 15000, retainedPaise: 3000, disputedPaise: 500, carryForwardPaise: 500, unexplainedItems: 0 }],
    ['outlet', initial.result],
    ['organiser', { type: 'ORGANISER_SALES', eventId: 'show1', bookings: 2, admissions: 1, salesPaise: 20000,
      refundsPaise: 0, settlements: [{ termsVersion: 3, payoutPaise: 17000, dueOn: '2026-12-18', paidOn: null }] }, 'show1'],
  ];
  it.each(cases)('reads and exports only the assigned %s summary', async (role, result, itemId) => {
    const { call, row, service } = fixture();
    row.role = role;
    row.report.result = result;
    const input = { type: result.type, day: selection.day, itemId };
    await expect(call('getScopedReport', input, { role })).resolves.toEqual(row.report);
    await expect(call('getScopedReport', input, { role: 'site-admin' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await call('requestReportExport', { ...request, ...input }, { role });
    await service.processExport(ref);
    const { downloadId } = await call('claimReportDownload', claim, { role }) as { downloadId: string };
    const { csv } = await call('downloadReportExport', { exportId: request.exportId, downloadId }, { role }) as { csv: string };
    expect(csv.split('\r\n')).toHaveLength(3);
    expect(csv).toContain(selection.day);
    if (role === 'organiser') expect(csv).toContain('""payoutPaise"":17000');
  });

  it('requires authorised scopes, approved item filters, an active writer and a bounded reader', async () => {
    const read = vi.fn<BigQueryAdapter['read']>();
    const { call } = fixture({ bigQuery: { read }, canAccessReport: async (_, q) => q.itemId !== 'other' });
    await expect(call('getScopedReport', { ...selection, itemId: 'forged' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const input = { type: 'CONTENT_ENGAGEMENT', day: selection.day };
    await expect(call('getScopedReport', input, { role: 'content' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(call('getScopedReport', { ...input, itemId: 'other' }, { role: 'content' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call('getScopedReport', selection, { permissions: [] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call('getScopedReport', { ...selection, resource: 'x' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(read).not.toHaveBeenCalled();
    for (const options of [{ canAccessReport: undefined }, { canAccessReport: async () => { throw new Error(); } },
      { maximumBytesBilled: 0 }, { bigQuery: undefined }, { bigQuery: { read: async () => null } }]) {
      await expect(fixture(options).call('getScopedReport', selection)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
    await expect(createService().dispatch({
      domain: 'reporting', operation: 'getScopedReport', authority: actor, tenant: 'other', campus: actor.campus,
      correlationId: 'trace', input: selection,
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('checks returned scope, shape, dates, nested identity and a revocation during a query', async () => {
    for (const overrides of [{ campus: 'c2' }, { tenant: 't2' }, { resource: 'outlet-2' }, { role: 'organiser' }]) {
      const { call, row } = fixture();
      Object.assign(row, overrides);
      await expect(call('getScopedReport', selection)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    const { call, row } = fixture();
    row.report.day = '2026-12-14';
    await expect(call('getScopedReport', selection)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    row.report.day = 'wrong';
    await expect(call('getScopedReport', selection)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    row.report = { ...initial, result: cases[5][1] };
    row.role = 'organiser';
    await expect(call('getScopedReport', { ...selection, type: 'ORGANISER_SALES', itemId: 'other' },
      { role: 'organiser' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    let active = true;
    const reader = fixture({
      canAccessReport: async () => active,
      bigQuery: { read: async query => {
        expect(query).toEqual({ ...scope, ...selection, role: 'outlet', maximumBytesBilled: 1024, snapshotVersion: undefined });
        active = false;
        return { ...query, bytesProcessed: 20, report: initial };
      } },
    });
    await expect(reader.call('getScopedReport', selection)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('authorised exports and access accounting', () => {
  it('pins a complete snapshot and refuses stale, incomplete and changed snapshots', async () => {
    const { call, row, service, status } = fixture();
    await expect(call('requestReportExport', { ...request, snapshotVersion: 8 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    for (const freshness of ['DELAYED', 'GAP'] as const) {
      row.report.freshness = freshness;
      await expect(call('getScopedReport', selection)).resolves.toMatchObject({ freshness });
      await expect(call('requestReportExport', request)).rejects.toMatchObject({ code: 'CONFLICT' });
    }
    row.report.freshness = 'CURRENT';
    await call('requestReportExport', request);
    row.report.version++;
    await service.processExport(ref);
    await expect(status()).resolves.toMatchObject({ state: { status: 'FAILED', reason: 'SOURCE_GAP' } });
  });

  it('recovers lost replies, rejects changed keys and serialises workers, claims and file reads', async () => {
    const { call, service, status } = fixture();
    const key = 'one-command-key-for-create';
    const create = () => call('requestReportExport', request, {}, key);
    const receipt = { exportId: ref.exportId, version: 1, snapshotVersion: 11, state: { status: 'QUEUED' } };
    expect(await Promise.all([create(), create()])).toEqual([receipt, receipt]);
    await expect(status()).resolves.toEqual(receipt);
    await expect(call('requestReportExport', { ...request, exportId: 'other' }, {}, key))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(call('requestReportExport', request)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(call('claimReportDownload', { ...claim, expectedVersion: 1 })).rejects.toMatchObject({ code: 'CONFLICT' });
    await Promise.all([service.processExport(ref), service.processExport(ref)]);
    await expect(create()).resolves.toEqual(receipt);
    await expect(status()).resolves.toMatchObject({ version: 3, state: { status: 'READY' } });
    const claims = await Promise.allSettled([call('claimReportDownload', claim), call('claimReportDownload', claim)]);
    expect(claims.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(claims).toContainEqual(expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'VERSION_CONFLICT' }) }));
    const { state } = await status() as { state: { downloadId: string } };
    const file = { exportId: ref.exportId, downloadId: state.downloadId };
    await expect(call('downloadReportExport', { ...file, downloadId: 'guessed' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const downloads = await Promise.allSettled([call('downloadReportExport', file), call('downloadReportExport', file)]);
    expect(downloads.filter(x => x.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: {
      exportId: ref.exportId, version: 5, contentType: 'text/csv',
      csv: 'day,orders,salesPaise,refundsPaise,payoutsPaise,ratings,ratingSum\r\n2026-12-15,3,22000,1000,20000,2,9\r\n',
    } }]);
    await expect(status()).resolves.toMatchObject({ version: 5, state: { status: 'ACCESSED' } });
    await expect(call('downloadReportExport', file)).rejects.toMatchObject({ code: 'EXPIRED' });
  });

  it('denies a copied export on each owner dimension and isolates instances', async () => {
    const { call, ready } = fixture();
    await ready();
    const { downloadId } = await call('claimReportDownload', claim) as { downloadId: string };
    for (const change of [{ tenant: 't2' }, { campus: 'c2' }, { principal: 'p2' }, { role: 'organiser' },
      { resource: 'outlet-2' }, { grantId: 'g2' }, { grantVersion: 6 }, { shiftId: 's2' }]) {
      await expect(call('getReportExport', { exportId: ref.exportId }, change)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(call('downloadReportExport', { exportId: ref.exportId, downloadId }, change)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(fixture().service.processExport(ref)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call('requestReportExport', request, { principal: 'p2' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call('downloadReportExport', { exportId: ref.exportId, downloadId })).resolves.toHaveProperty('csv');
  });

  it('recovers by status in a fresh session, rechecks before access and expires a short claim', async () => {
    let current = true;
    const { ready, call, advance, status } = fixture({ canAccessReport: async () => current });
    await ready();
    const key = 'synthetic-claim-operation-key';
    const { downloadId } = await call('claimReportDownload', claim, {}, key) as { downloadId: string };
    const renewed = { sessionId: 'renewed' };
    await expect(call('claimReportDownload', claim, renewed, key)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call('getReportExport', { exportId: ref.exportId }, renewed))
      .resolves.toMatchObject({ state: { status: 'CLAIMED', downloadId } });
    current = false;
    await expect(call('downloadReportExport', { exportId: ref.exportId, downloadId }, renewed))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    current = true;
    advance(120_000);
    await expect(status()).resolves.toMatchObject({ state: { status: 'EXPIRED' } });
  });

  it('reserves a business key once across operation keys and leaves a failed request uncommitted', async () => {
    const { call, status } = fixture();
    await expect(call('requestReportExport', { ...request, snapshotVersion: 10 }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(status()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const attempts = await Promise.allSettled([
      call('requestReportExport', request), call('requestReportExport', request),
    ]);
    expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(attempts).toContainEqual(expect.objectContaining({
      status: 'rejected', reason: expect.objectContaining({ code: 'CONFLICT' }),
    }));
    await expect(status()).resolves.toMatchObject({ version: 1, state: { status: 'QUEUED' } });
  });

  it('expires the file or shorter claim exactly on the server deadline', async () => {
    const { ready, advance, call, status, service } = fixture();
    await ready();
    advance(14 * 60_000);
    const receipt = await call('claimReportDownload', claim) as { downloadId: string; expiresAt: string };
    expect(receipt.expiresAt).toBe(new Date(start + 15 * 60_000).toISOString());
    advance(60_000);
    service.sweepExpiredExports();
    await expect(status()).resolves.toMatchObject({ state: { status: 'EXPIRED' } });
    await expect(call('claimReportDownload', claim)).rejects.toMatchObject({ code: 'EXPIRED' });
    await expect(call('downloadReportExport', { exportId: ref.exportId, downloadId: receipt.downloadId }))
      .rejects.toMatchObject({ code: 'EXPIRED' });
  });

  it('keeps jobs private during work and fails closed on revocation, scan limit and timeout', async () => {
    for (const cause of ['revoked', 'limit', 'timeout']) {
      let permitted = true;
      let running!: () => void;
      const paused = new Promise<void>(resolve => { running = resolve; });
      const { service, call, status } = fixture({
        canAccessReport: async () => permitted,
        bigQuery: { read: async query => {
          if (query.snapshotVersion) {
            await paused;
            if (cause === 'timeout') throw new Error('provider timeout');
            if (cause === 'revoked') permitted = false;
          }
          return { ...query, report: initial, bytesProcessed: cause === 'limit' && query.snapshotVersion ? 2048 : 512 };
        } },
      });
      await call('requestReportExport', request);
      const worker = service.processExport(ref);
      await expect(status()).resolves.toMatchObject({ state: { status: 'RUNNING' } });
      running();
      await worker;
      if (!permitted) await expect(status()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      permitted = true;
      await expect(status()).resolves.toMatchObject({ state: cause === 'revoked' ? { status: 'EXPIRED' } :
        { status: 'FAILED', reason: cause === 'limit' ? 'LIMIT' : 'UNAVAILABLE' } });
    }
  });
});

describe('W-23 outlet benefit summary', () => {
  function setup() {
    const row = { ...scope, role: actor.role, report: structuredClone(initial), bytesProcessed: 10 };
    const readOutletBenefits = vi.fn<NonNullable<BigQueryAdapter['readOutletBenefits']>>(async () => benefitView);
    const { call } = fixture({ bigQuery: { read: async () => row, readOutletBenefits } });
    return { call, row, readOutletBenefits };
  }

  it('nets confirmed components once and excludes pending, disputed and fully reversed vouchers', async () => {
    const { call, readOutletBenefits } = setup();
    await expect(call('getOutletBenefits', benefitsInput)).resolves.toEqual(benefits);
    expect(readOutletBenefits).toHaveBeenCalledWith({
      ...scope, role: 'outlet', day: initial.day, snapshotVersion: initial.version, asOf: initial.asOf, maximumBytesBilled: 1024,
    });
  });

  it('fails closed on another outlet or role, stale snapshots, inconsistent digests and mismatched clocks', async () => {
    const { call, row, readOutletBenefits } = setup();
    await expect(call('getOutletBenefits', benefitsInput, { role: 'organiser' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call('getOutletBenefits', { ...benefitsInput, id: 'foreign' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call('getOutletBenefits', { ...benefitsInput, snapshotVersion: 3 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    row.report.freshness = 'DELAYED';
    await expect(call('getOutletBenefits', benefitsInput)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(readOutletBenefits).not.toHaveBeenCalled();
    row.report.freshness = 'CURRENT';
    for (const [changes, code] of [
      [{ asOf: '2026-12-15T18:29:59Z' }, 'UNAVAILABLE'], [{ day: '2026-12-16' }, 'UNAVAILABLE'],
      [{ resource: 'wrong' }, 'FORBIDDEN'], [{ bytesProcessed: 1500 }, 'RATE_LIMITED'],
      [{ components: [benefitView.components[0], { ...benefitView.components[0], kind: 'VOUCHER' }] }, 'UNAVAILABLE'],
      [{ components: [{ ...benefitView.components[0], reversedPaise: 600 }] }, 'UNAVAILABLE'],
    ] as const) {
      readOutletBenefits.mockResolvedValueOnce({ ...benefitView, ...changes });
      await expect(call('getOutletBenefits', benefitsInput)).rejects.toMatchObject({ code });
    }
    await expect(fixture().call('getOutletBenefits', benefitsInput)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});
