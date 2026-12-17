import { z } from 'zod';
import { id, instant, revision } from '@rmz/contracts/core';

// Internal S02 adapter boundary. Only the adapter resolves the vault references.
// No destination, sender, free text, credentials or provider errors on this port.
export const apps = [
  'employee', 'security', 'parking-valet', 'delivery-runner', 'facilities', 'front-office',
] as const;

const template = { contactRef: id, payloadRef: id };
export const binding = z.strictObject({
  bindingId: id, version: revision, app: z.enum(apps), platform: z.enum(['ANDROID', 'IOS']),
});
export const target = z.discriminatedUnion('channel', [
  z.strictObject({
    channel: z.literal('SMS'), ...template,
    kind: z.enum(['otp', 'pass', 'alert', 'pickup', 'orderUpdate']),
  }),
  z.strictObject({
    channel: z.literal('EMAIL'), ...template,
    kind: z.enum(['welcome', 'otp', 'verification', 'pass', 'receipt']),
  }),
  z.strictObject({
    channel: z.literal('WHATSAPP'), ...template, language: id,
    kind: z.enum(['invitation', 'update', 'pass', 'pickup', 'orderUpdate']),
  }),
  z.strictObject({
    channel: z.literal('PUSH'), binding,
    // Only this opaque hint crosses into the device data payload.
    data: z.strictObject({ hintId: id }),
  }),
]);

export const route = z.strictObject({
  tenant: id, campus: id, resource: id, accountRef: id, interfaceVersion: id,
  environment: z.enum(['SIMULATION', 'SANDBOX', 'LIVE']),
});
export const attempt = route.extend({ intentId: id, attemptId: id, providerKey: id });
export const submission = attempt.extend({
  recipientRef: id, templateRef: id, templateVersion: revision.positive(), expiresAt: instant, target,
});
export type Attempt = z.infer<typeof attempt>;
export type Submission = z.infer<typeof submission>;

export const submissionResult = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('ACCEPTED') }),
  z.strictObject({ outcome: z.literal('UNKNOWN') }),
  z.strictObject({ outcome: z.literal('RETRYABLE_FAILURE'), reason: z.literal('CONFIRMED_NOT_SENT') }),
  z.strictObject({
    outcome: z.literal('PERMANENT_FAILURE'), reason: z.enum(['TEMPLATE_REJECTED', 'UNREGISTERED', 'REJECTED']),
  }),
]);
export const evidence = z.union([
  submissionResult,
  z.strictObject({ outcome: z.literal('DELIVERED') }),
  z.strictObject({ outcome: z.literal('PERMANENT_FAILURE'), reason: z.literal('BOUNCE') }),
]);
export type SubmissionResult = z.infer<typeof submissionResult>;
export type Evidence = z.infer<typeof evidence>;

// The verifier authenticates the original bytes against the configured account.
// Derive scope and attempt from the stored correlation, never from the callback.
export const receipt = attempt.extend({ receiptId: id, observedAt: instant, evidence });
export type Receipt = z.infer<typeof receipt>;
export interface MessagingProvider {
  submit(command: Submission): Promise<SubmissionResult>;
  lookup(reference: Attempt): Promise<Evidence>;
  verifyReceipt(body: Uint8Array, headers: Readonly<Record<string, string>>): Promise<Receipt | null>;
}
