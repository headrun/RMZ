import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { domain } from '@rmz/contracts/content-and-community';
import type { Pool } from '@rmz/db-core';
import type { Authority } from '@rmz/contracts/core';
import { createPostgresService, schedulePermission, type ContentOptions } from '../src/index.ts';

const editor: Authority = {
  tenant: 'T', campus: 'C', principal: 'editor', grantId: 'g', grantVersion: 1, resource: 'marketing',
  role: 'content', sessionId: 'session', permissions: Object.values(domain.operations).map(op => op.permission),
};
const employee = { ...editor, principal: 'employee-a', role: 'employee' };
const worker = { ...editor, role: 'content-scheduler', permissions: [schedulePermission] };
const current = Date.parse('2027-01-02T12:00:00Z');
const poll = {
  kind: 'POLL', question: {
    questionId: 'q', prompt: 'Preferred day?',
    choices: [{ choiceId: 'm', label: 'Monday' }, { choiceId: 'f', label: 'Friday' }],
  },
};
const row = {
  id: 'post', title: 'Vote', state: 'LIVE', content: poll, version: '2',
  owner_role: editor.role, owner_resource_id: editor.resource, publisher_id: editor.principal,
  publisher_shift_id: null, grant_id: editor.grantId, grant_version: '1',
  starts_at: new Date(current - 1_000), ends_at: new Date(current + 60_000),
  correlation_id: 'request', cause_id: randomUUID(),
};

// Script SQL results only. The integration suite runs the same service against PG16.
function fixture(options: ContentOptions = {}, posts = [row], writes = 1) {
  let tx = 'I';
  const query = vi.fn(async (sql: string, _args: unknown[] = []) => {
    if (sql === 'BEGIN') tx = 'T';
    if (sql === 'ROLLBACK' || sql === 'COMMIT') tx = 'I';
    if (sql.includes('FROM rmz_records') || sql.includes('FROM idempotency')) return { rows: [], rowCount: 0 };
    if (sql.includes('INSERT INTO content_') || sql.includes('UPDATE content_')) return { rows: [], rowCount: writes };
    if (sql.includes('FROM content_publications')) return { rows: posts, rowCount: posts.length };
    if (sql.includes('FROM content_responses')) return { rows: [{ id: 'response', answers: [{ questionId: 'q', choiceId: 'm' }] }] };
    if (sql.includes('FROM content_ratings')) return { rows: [{ count: '1', sum: '4' }] };
    return { command: sql, rows: [], rowCount: 1 };
  });
  const release = vi.fn();
  const connect = vi.fn(async () => ({ query, release, getTransactionStatus: () => tx }));
  const service = createPostgresService({ now: () => current, ...options }, {
    pool: { connect } as unknown as Pool, key: Buffer.alloc(32, 40), verify: () => true,
  });
  const call = (authority: Authority, operation: keyof typeof domain.operations, input: Record<string, unknown>) =>
    service.dispatch({
      domain: domain.name, authority, operation, input, campus: authority.campus, tenant: authority.tenant,
      correlationId: 'test', operationId: randomUUID(),
    });
  return { call, service, query, release, connect };
}

it('loads each publication with its votes and rejects a missing compare-and-set update', async () => {
  const { call, query } = fixture();
  expect(await call(editor, 'getSurveyResults', { id: row.id })).toMatchObject({ responses: 1 });
  expect(query.mock.calls.find(([sql]) => sql.includes('FROM content_responses'))?.[1]).toEqual(['T', 'C', row.id]);
  const vote = { id: row.id, expectedVersion: 2, answers: [{ questionId: 'q', choiceId: 'm' }] };
  await call(employee, 'submitSurveyResponse', vote);
  expect(query.mock.calls.find(([sql]) => sql.includes('INSERT INTO content_responses'))?.[1]?.[3]).toBe(employee.principal);
  const draft = { content: poll, title: 'Edited' };
  expect(await call(editor, 'revisePublication', { id: row.id, draft, expectedVersion: 2 })).toMatchObject({ version: 3 });
  const denied = fixture({}, [row], 0);
  await expect(denied.call(editor, 'withdrawPublication', { id: row.id, expectedVersion: 2 }))
    .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(denied.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO outbox_events'))).toBe(false);
  await expect(denied.call(employee, 'submitSurveyResponse', vote)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(denied.call(editor, 'createPublication', { publicationKey: 'one', draft })).rejects.toMatchObject({ code: 'CONFLICT' });
});

it('binds worker loading to the verified actor and persists an expiry before its single outbox intent', async () => {
  const { service, query, connect } = fixture({}, [{ ...row, ends_at: new Date(current) }]);
  await expect(service.run(worker, 'other-permission', instance => instance.runDue(worker))).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(connect).not.toHaveBeenCalled();
  await expect(service.run(worker, schedulePermission, instance => instance.runDue({ ...worker, campus: 'D' })))
    .rejects.toMatchObject({ code: 'FORBIDDEN' });
  const result = await service.run(worker, schedulePermission, instance => instance.runDue(worker));
  expect(result.blocked).toEqual([]);
  const writes = query.mock.calls.filter(([sql]) => /UPDATE content_publications|INSERT INTO outbox_events/.test(sql));
  expect(writes).toHaveLength(2);
  expect(writes[0][1]).toEqual(['T', 'C', row.id, 2, 'WITHDRAWN']);
  expect(JSON.parse(String(writes[1][1]?.[1]))).toMatchObject({ type: 'content.withdrawn', subject: row.id, entityversion: 3 });
});

it('rolls back a scheduled release when the originating grant changes after the worker read', async () => {
  const publisherActive = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const { service, query } = fixture({ publisherActive }, [{ ...row, state: 'SCHEDULED' }]);
  await expect(service.run(worker, schedulePermission, instance => instance.runDue(worker)))
    .rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(publisherActive).toHaveBeenCalledTimes(2);
  expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
});

it('rolls back stale rating recipients and limits service feedback to a current tower assignment', async () => {
  let lookups = 0;
  const { call, query } = fixture({
    evidence: (site, kind, evidenceId) => ({ ...site, kind, evidenceId, subjectId: evidenceId, status: 'CLOSED', requester: employee.principal }),
    target: (site, kind, id) => ({ ...site, kind, id, recipient: 'team', lobbyTower: ++lookups === 1 ? 'old' : 'current' }),
  });
  await expect(call(employee, 'submitRating', { evidenceId: 'request', kind: 'SERVICE', score: 5 }))
    .rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  const lobby = { ...editor, role: 'lobby-manager', resource: 'current', shiftId: 'shift' };
  expect(await call(lobby, 'getRatingSummary', { kind: 'SERVICE', id: 'request' })).toEqual({
    kind: 'SERVICE', id: 'request', count: 1, scoreSum: 4,
  });
  expect(query.mock.calls.find(([sql]) => sql.includes('FROM content_ratings'))?.[1])
    .toEqual(['T', 'C', 'SERVICE', 'request', true, 'current']);
});
