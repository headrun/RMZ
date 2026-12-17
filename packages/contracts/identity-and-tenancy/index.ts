import { z } from 'zod';
import { id, instant, revision } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const level = z.union([z.literal(1), z.literal(2), z.literal(3)]);
const duty = z.enum([
  'guard', 'supervisor', 'parking', 'valet', 'runner', 'facilities', 'reception',
  'lobby-manager', 'content', 'finance', 'outlet', 'organiser',
]);
export const role = z.enum([...duty.options, 'employee', 'visitor', 'tenant-admin', 'site-admin']);
const mutation = { id, expectedVersion: revision };
const page = { cursor: id.optional(), limit: z.int().min(1).max(100).optional() };
const count = z.int().nonnegative();
const code = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const otp = { challengeId: id, otp: z.string().regex(/^\d{6}$/) };
const grant = z.strictObject({
  grantId: id, role, resourceId: id, level, version: revision,
  shiftId: id.optional(), startsAt: instant, endsAt: instant.optional(),
});
const session = z.strictObject({ uid: id, sessionId: id, expiresAt: instant, version: revision });
const exampleSession = {
  uid: 'synthetic-person', sessionId: 'session-a', expiresAt: '2026-12-16T11:00:00Z', version: 1,
};
const exampleCode = 'A'.repeat(43);
const employee = z.strictObject({
  employeeNumber: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  workEmail: z.email().max(254),
});
// Accept bounded invalid cells during preview. Only corrected rows pass the full employee schema.
const cell = z.string().max(512).optional();
const preview = z.strictObject({ employeeNumber: cell, name: cell, workEmail: cell });
const batch = z.strictObject({
  importId: id, version: revision, state: z.enum(['REVIEW', 'COMMITTED']),
  ready: count, issues: count, skipped: count,
});
const exampleBatch = {
  importId: 'import-a', version: 1, state: 'REVIEW', ready: 1, issues: 1, skipped: 0,
};
const exampleEmployee = {
  employeeNumber: 'SYN-01', name: 'Synthetic One', workEmail: 'one@example.invalid',
};
const review = z.strictObject({
  caseId: id, version: revision, reason: z.enum(['DOMAIN', 'AMBIGUOUS', 'LEVEL']),
  evidenceRef: id, requestedAt: instant,
});
const denial = z.enum(['PENDING', 'VERIFIED']);
const cleanup = z.enum(['PENDING', 'VERIFIED', 'NOT_APPLICABLE']);
const departure = z.strictObject({
  employmentId: id, version: revision, localAccess: z.literal('DENIED'), legacyDenial: denial,
  cancellations: cleanup, inventoryRestoration: cleanup,
});
const exampleDeparture = {
  employmentId: 'employment-a', version: 4, localAccess: 'DENIED',
  legacyDenial: 'PENDING', cancellations: 'PENDING', inventoryRestoration: 'PENDING',
};
const decision = z.enum(['ACCEPTED', 'DECLINED', 'WITHDRAWN']);
const choice = z.strictObject({
  purposeId: id, noticeVersion: revision, decision, recordedAt: instant, version: revision,
});
const notice = z.strictObject({
  purposeId: id, noticeVersion: revision, title: z.string().min(1).max(120),
  text: z.string().min(1).max(8000), version: revision,
  decision: z.enum([...decision.options, 'UNANSWERED']), recordedAt: instant.optional(),
});
const exampleChoice = {
  purposeId: 'optional-updates', noticeVersion: 2, decision: 'ACCEPTED',
  recordedAt: '2026-12-16T03:01:00Z', version: 1,
};
const accessReview = z.strictObject({
  caseId: id, version: revision, state: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  requestedAt: instant, decidedAt: instant.optional(),
});
const pendingReview = { caseId: 'review-5', version: 1, state: 'PENDING', requestedAt: '2026-12-16T03:00:00Z' };
const privacyCase = z.strictObject({
  requestId: id, version: revision,
  state: z.enum(['REQUESTED', 'PROCESSING', 'RESTRICTED', 'COMPLETED']),
  pendingAcknowledgements: count, resultRef: id.optional(),
});

export const domain = {
  name: 'identity-and-tenancy',
  operations: {
    requestOtp: {
      method: 'POST', path: '/api/v1/auth/otp/request', permission: 'identity-and-tenancy.bootstrap',
      input: z.strictObject({
        target: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('ACCOUNT'), uid: id }),
          z.strictObject({ kind: z.literal('INVITATION'), invitationId: id }),
          z.strictObject({ kind: z.literal('DOMAIN'), workEmail: z.email().max(254) }),
        ]),
      }),
      output: z.strictObject({ challengeId: id }),
      example: { input: { target: { kind: 'ACCOUNT', uid: 'synthetic-person' } }, output: { challengeId: 'challenge-a' } },
    },
    verifySignIn: {
      method: 'POST', path: '/api/v1/auth/verify', permission: 'identity-and-tenancy.bootstrap',
      input: z.strictObject({
        proof: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('OTP'), ...otp }),
          z.strictObject({
            kind: z.literal('ADMIN'), ...otp, password: z.string().min(1).max(512),
            totp: z.string().regex(/^\d{8}$/),
          }),
          z.strictObject({ kind: z.literal('CODE'), code }),
          z.strictObject({ kind: z.literal('VISITOR'), invitationId: id, proof: code }),
        ]),
      }),
      output: z.strictObject({
        result: z.discriminatedUnion('state', [
          session.extend({ state: z.literal('SIGNED_IN') }),
          z.strictObject({ state: z.literal('REVIEW'), caseId: id }),
        ]),
      }),
      example: {
        input: { proof: { kind: 'CODE', code: exampleCode } },
        output: { result: { state: 'SIGNED_IN', ...exampleSession } },
      },
    },
    requestAccessReview: {
      method: 'POST', path: '/api/v1/identity/access-reviews', permission: 'identity-and-tenancy.requestAccessReview',
      input: z.strictObject({}), output: accessReview,
      example: { input: {}, output: pendingReview },
    },
    getMyAccessReview: {
      method: 'GET', path: '/api/v1/identity/access-reviews/current', permission: 'identity-and-tenancy.getMyAccessReview',
      input: z.strictObject({}), output: z.strictObject({ review: accessReview.optional() }),
      example: { input: {}, output: { review: pendingReview } },
    },
    getIdentitySession: {
      method: 'GET', path: '/api/v1/auth/session', permission: 'identity-and-tenancy.getIdentitySession',
      input: z.strictObject(page),
      output: session.extend({ grants: z.array(grant).max(100), nextCursor: id.optional() }),
      example: {
        input: {},
        output: { ...exampleSession, grants: [{
          grantId: 'grant-a', role: 'employee', resourceId: 'employment-a', level: 2,
          startsAt: '2026-12-16T03:00:00Z', version: 1,
        }] },
      },
    },
    revokeIdentitySession: {
      method: 'POST', path: '/api/v1/auth/sessions/{id}/revoke', permission: 'identity-and-tenancy.revokeIdentitySession',
      input: z.strictObject(mutation),
      output: z.strictObject({ sessionId: id, version: revision, bindings: denial }),
      example: {
        input: { id: 'session-a', expectedVersion: 1 },
        output: { sessionId: 'session-a', version: 2, bindings: 'PENDING' },
      },
    },
    resolveGuestContacts: {
      method: 'POST', path: '/api/v1/guests/resolve', permission: 'identity-and-tenancy.resolveGuestContacts',
      input: z.strictObject({
        contacts: z.array(z.union([
          z.strictObject({ rowRef: id, email: z.email().max(254) }),
          z.strictObject({ rowRef: id, phone: z.string().regex(/^\+[1-9]\d{7,14}$/) }),
        ])).min(1).max(100),
      }),
      output: z.strictObject({
        rows: z.array(z.union([
          z.strictObject({ rowRef: id, guestId: id }),
          z.strictObject({ rowRef: id, issue: z.enum(['DUPLICATE', 'REVIEW']) }),
        ])).min(1).max(100),
      }),
      example: {
        input: { contacts: [{ rowRef: 'guest-row-a', email: 'guest@example.invalid' }] },
        output: { rows: [{ rowRef: 'guest-row-a', guestId: 'guest-a' }] },
      },
    },
    listRecentGuests: {
      method: 'GET', path: '/api/v1/guests/recent', permission: 'identity-and-tenancy.listRecentGuests',
      input: z.strictObject(page),
      output: z.strictObject({
        guests: z.array(z.strictObject({ guestId: id, maskedLabel: z.string().min(1).max(120) })).max(100),
        nextCursor: id.optional(),
      }),
      example: { input: {}, output: { guests: [{ guestId: 'guest-a', maskedLabel: 'g***@e***' }] } },
    },
    issueVisitorHandoff: {
      method: 'POST', path: '/api/v1/auth/sessions/{id}/handoff', permission: 'identity-and-tenancy.issueVisitorHandoff',
      input: z.strictObject(mutation),
      output: z.strictObject({ invitationId: id, proof: code, expiresAt: instant, version: revision }),
      example: {
        input: { id: 'visitor-session-a', expectedVersion: 1 },
        output: { invitationId: 'guest-invite-a', proof: 'B'.repeat(43), expiresAt: '2026-12-16T03:02:00Z', version: 2 },
      },
    },
    registerTenant: {
      method: 'POST', path: '/api/v1/tenants', permission: 'identity-and-tenancy.registerTenant',
      input: z.strictObject({ registrationRef: id, firstAdminRef: id }),
      output: z.strictObject({ tenantId: id, campusId: id, appointmentId: id, version: revision }),
      example: {
        input: { registrationRef: 'registration-a', firstAdminRef: 'verified-nominee' },
        output: { tenantId: 'tenant-a', campusId: 'campus-a', appointmentId: 'appointment-a', version: 1 },
      },
    },
    configureCampusAccess: {
      method: 'POST', path: '/api/v1/tenants/{id}/access', permission: 'identity-and-tenancy.configureCampusAccess',
      input: z.strictObject({
        ...mutation, verifiedDomainRef: id.optional(),
        rules: z.array(z.strictObject({ targetRole: role, permission: id, minimumLevel: level })).min(1).max(256),
      }),
      output: z.strictObject({ tenantId: id, campusId: id, version: revision }),
      example: {
        input: {
          id: 'tenant-a', expectedVersion: 1, verifiedDomainRef: 'domain-proof-a',
          rules: [{ targetRole: 'employee', permission: 'identity-and-tenancy.getIdentitySession', minimumLevel: 1 }],
        },
        output: { tenantId: 'tenant-a', campusId: 'campus-a', version: 2 },
      },
    },
    importEmployees: {
      method: 'POST', path: '/api/v1/employees/import', permission: 'identity-and-tenancy.importEmployees',
      input: z.strictObject({
        batchRef: id,
        source: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('INDIVIDUAL'), employee }),
          z.strictObject({ kind: z.literal('BULK'), rows: z.array(preview).min(1).max(4000) }),
          z.strictObject({ kind: z.literal('CODES'), count: z.int().min(1).max(4000) }),
        ]),
      }),
      output: batch,
      example: {
        input: { batchRef: 'sheet-a', source: { kind: 'BULK', rows: [exampleEmployee, { employeeNumber: 'SYN-01' }] } },
        output: exampleBatch,
      },
    },
    getEmployeeImport: {
      method: 'GET', path: '/api/v1/employees/imports/{id}', permission: 'identity-and-tenancy.getEmployeeImport',
      input: z.strictObject({ id, ...page }),
      output: batch.extend({
        rows: z.array(z.strictObject({
          rowId: id, position: z.int().positive(), employmentId: id.optional(), version: revision.optional(),
          issue: z.enum(['INVALID', 'DUPLICATE', 'REVIEW']).optional(), skipped: z.boolean(),
        })).max(100),
        nextCursor: id.optional(),
      }),
      example: {
        input: { id: 'import-a' },
        output: { ...exampleBatch, rows: [
          { rowId: 'row-a', position: 1, skipped: false },
          { rowId: 'row-b', position: 2, issue: 'DUPLICATE', skipped: false },
        ] },
      },
    },
    resolveImportRow: {
      method: 'POST', path: '/api/v1/employees/imports/{id}/resolve', permission: 'identity-and-tenancy.resolveImportRow',
      input: z.strictObject({
        ...mutation, rowId: id,
        resolution: z.discriminatedUnion('action', [
          z.strictObject({ action: z.literal('SKIP') }),
          z.strictObject({ action: z.literal('CORRECT'), employee }),
        ]),
      }),
      output: batch,
      example: {
        input: { id: 'import-a', expectedVersion: 1, rowId: 'row-b', resolution: { action: 'SKIP' } },
        output: { ...exampleBatch, version: 2, issues: 0, skipped: 1 },
      },
    },
    confirmEmployeeImport: {
      method: 'POST', path: '/api/v1/employees/imports/{id}/confirm', permission: 'identity-and-tenancy.confirmEmployeeImport',
      input: z.strictObject(mutation),
      output: batch.extend({ invitationsQueued: count, codesAvailable: count }),
      example: {
        input: { id: 'import-a', expectedVersion: 2 },
        output: { ...exampleBatch, version: 3, state: 'COMMITTED', issues: 0, skipped: 1, invitationsQueued: 1, codesAvailable: 0 },
      },
    },
    issueLoginCode: {
      method: 'POST', path: '/api/v1/employees/{id}/login-code', permission: 'identity-and-tenancy.issueLoginCode',
      input: z.strictObject(mutation),
      output: z.strictObject({ code, expiresAt: instant, version: revision }),
      example: {
        input: { id: 'employment-a', expectedVersion: 1 },
        output: { code: exampleCode, expiresAt: '2026-12-16T03:09:00Z', version: 2 },
      },
    },
    listVerificationCases: {
      method: 'GET', path: '/api/v1/verifications', permission: 'identity-and-tenancy.listVerificationCases',
      input: z.strictObject(page),
      output: z.strictObject({ cases: z.array(review).max(100), nextCursor: id.optional() }),
      example: {
        input: { limit: 20 },
        output: { cases: [{ caseId: 'review-a', version: 1, reason: 'DOMAIN', evidenceRef: 'proof-a', requestedAt: '2026-12-16T03:00:00Z' }] },
      },
    },
    decideVerification: {
      method: 'POST', path: '/api/v1/verifications/{id}/decision', permission: 'identity-and-tenancy.decideVerification',
      input: z.strictObject({
        ...mutation, decision: z.enum(['APPROVE', 'REJECT']), evidenceRef: id,
      }),
      output: z.strictObject({
        caseId: id, state: z.enum(['APPROVED', 'REJECTED']), version: revision,
      }),
      example: {
        input: { id: 'review-a', expectedVersion: 1, decision: 'APPROVE', evidenceRef: 'proof-a' },
        output: { caseId: 'review-a', state: 'APPROVED', version: 2 },
      },
    },
    assignOperatorDuty: {
      method: 'POST', path: '/api/v1/duties', permission: 'identity-and-tenancy.assignOperatorDuty',
      input: z.strictObject({
        assignmentRef: id, operatorRef: id, targetRole: duty, resourceId: id, startsAt: instant, endsAt: instant,
      }),
      output: grant,
      example: {
        input: {
          assignmentRef: 'assignment-a', operatorRef: 'operator-a', targetRole: 'guard', resourceId: 'gate-2',
          startsAt: '2026-12-16T03:00:00Z', endsAt: '2026-12-16T11:00:00Z',
        },
        output: {
          grantId: 'grant-g', role: 'guard', resourceId: 'gate-2', level: 3, shiftId: 'shift-g', version: 1,
          startsAt: '2026-12-16T03:00:00Z', endsAt: '2026-12-16T11:00:00Z',
        },
      },
    },
    revokeGrant: {
      method: 'POST', path: '/api/v1/grants/{id}/revoke', permission: 'identity-and-tenancy.revokeGrant',
      input: z.strictObject(mutation),
      output: z.strictObject({ grantId: id, version: revision, localAccess: z.literal('DENIED'), legacyDenial: denial }),
      example: {
        input: { id: 'grant-g', expectedVersion: 1 },
        output: { grantId: 'grant-g', version: 2, localAccess: 'DENIED', legacyDenial: 'PENDING' },
      },
    },
    offboardEmployee: {
      method: 'POST', path: '/api/v1/employees/{id}/offboard', permission: 'identity-and-tenancy.offboardEmployee',
      input: z.strictObject(mutation), output: departure,
      example: { input: { id: 'employment-a', expectedVersion: 3 }, output: exampleDeparture },
    },
    getEmployeeDeparture: {
      method: 'GET', path: '/api/v1/employees/{id}/departure', permission: 'identity-and-tenancy.getEmployeeDeparture',
      input: z.strictObject({ id }), output: departure,
      example: {
        input: { id: 'employment-a' },
        output: { ...exampleDeparture, version: 5, legacyDenial: 'VERIFIED', cancellations: 'VERIFIED', inventoryRestoration: 'VERIFIED' },
      },
    },
    getConsentChoices: {
      method: 'GET', path: '/api/v1/consents', permission: 'identity-and-tenancy.getConsentChoices',
      input: z.strictObject(page),
      output: z.strictObject({ choices: z.array(notice).max(100), nextCursor: id.optional() }),
      example: { input: {}, output: { choices: [
        { ...exampleChoice, title: 'Campus updates', text: 'Send me occasional campus news.' },
        { purposeId: 'optional-surveys', noticeVersion: 1, version: 0, decision: 'UNANSWERED',
          title: 'Surveys', text: 'Invite me to share feedback.' },
      ] } },
    },
    setConsentChoice: {
      method: 'POST', path: '/api/v1/consents/{id}', permission: 'identity-and-tenancy.setConsentChoice',
      input: z.strictObject({ ...mutation, noticeVersion: revision, decision }),
      output: choice,
      example: {
        input: { id: 'optional-updates', expectedVersion: 1, noticeVersion: 2, decision: 'WITHDRAWN' },
        output: { ...exampleChoice, version: 2, recordedAt: '2026-12-16T03:04:00Z', decision: 'WITHDRAWN' },
      },
    },
    requestIdentityPrivacy: {
      method: 'POST', path: '/api/v1/privacy/requests', permission: 'identity-and-tenancy.requestIdentityPrivacy',
      input: z.strictObject({
        request: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('ACCESS') }),
          z.strictObject({ kind: z.literal('CORRECTION'), evidenceRef: id }),
          z.strictObject({ kind: z.literal('ERASURE') }),
        ]),
      }),
      output: privacyCase,
      example: {
        input: { request: { kind: 'ERASURE' } },
        output: { requestId: 'privacy-a', version: 1, state: 'REQUESTED', pendingAcknowledgements: 2 },
      },
    },
    getIdentityPrivacy: {
      method: 'GET', path: '/api/v1/privacy/requests/{id}', permission: 'identity-and-tenancy.getIdentityPrivacy',
      input: z.strictObject({ id }), output: privacyCase,
      example: {
        input: { id: 'privacy-a' },
        output: { requestId: 'privacy-a', version: 2, state: 'COMPLETED', pendingAcknowledgements: 0, resultRef: 'receipt-a' },
      },
    },
    getIdentityOperation: {
      method: 'GET', path: '/api/v1/identity/operations/{id}', permission: 'identity-and-tenancy.getIdentityOperation',
      input: z.strictObject({ id }),
      output: z.strictObject({
        operationId: id, state: z.enum(['PENDING', 'COMMITTED', 'REJECTED', 'MISSING']),
        resultRef: id.optional(), version: revision,
      }),
      example: {
        input: { id: 'synthetic-operation-ref-001' }, output: { operationId: 'synthetic-operation-ref-001', state: 'COMMITTED', resultRef: 'employment-a', version: 4 },
      },
    },
  },
  emits: {
    'identity.grant.revoked': z.strictObject({ grantId: id, principalId: id }),
    'identity.employee.offboarded': z.strictObject({ employmentId: id, principalId: id }),
  },
  consumes: [],
} as const satisfies Domain;

// Private pilot host boundary. The host derives every authority field from
// the current session. The browser cannot supply a decision or grant scope.
const reference = z.uuidv4().lowercase();
const attempt = z.strictObject({ operation: z.literal('importEmployees'), id: reference });
const handover = z.strictObject({ caseId: reference });
const entry = handover.extend({
  suffix: z.string().regex(/^[0-9a-f]{8}$/), openedAt: instant,
  receipt: z.enum(['PENDING', 'REJECTED', 'CONFIRMED']),
});

export const importReview = {
  request: attempt,
  requested: attempt.extend(handover.shape),
  handover,
  queue: z.strictObject({
    cases: z.array(entry).max(100),
    accepted: z.array(entry.extend({ acceptedAt: instant })).max(100).optional(),
  }).refine(({ cases, accepted = [] }) =>
    new Set([...cases, ...accepted].map(row => row.caseId)).size === cases.length + accepted.length),
  outcome: z.discriminatedUnion('status', [
    attempt.extend({ status: z.literal('PENDING'), caseId: reference.optional() }),
    attempt.extend({ status: z.literal('REJECTED'), caseId: reference.optional() }),
    attempt.extend({ status: z.literal('CONFIRMED'), importRef: id, caseId: reference.optional() }),
    attempt.extend({ status: z.literal('TRANSFERRED'), caseId: reference, importRef: id.optional() }),
  ]),
};
export type ImportReviewQueue = z.output<typeof importReview.queue>;
