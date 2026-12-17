import type { Input, Output } from '@rmz/contracts';
import { permitted, type Binding } from './binding';
import type { Desk } from './model';

type Validate = (input: Input<'validateCampusPass'>) => Promise<Output<'validateCampusPass'>>;

// A decoded presentation is never a check-in or collection proof on its own.
// Retain it only for this command and leave recipient and custody checks to S05.
export function deskProofs(binding: Binding, validate?: Validate): Pick<Desk, 'scan' | 'recipient'> {
  const { reader, session, authority } = binding;
  if (!reader || !binding.journal || binding.role !== 'reception') return {};
  const presentation = reader.presentation;
  const verify = presentation && validate ? async (parcelId?: string) => {
    const input = await presentation(parcelId);
    if (input.readerId !== authority.resource) throw new Error('WRONG_READER');
    const proof = await validate(input);
    if (proof.purpose !== 'RECEPTION' || proof.kind !== (parcelId ? 'EMPLOYEE' : 'VISITOR') ||
        Date.parse(proof.expiresAt) <= Date.now()) throw new Error('INVALID_PROOF');
    return proof;
  } : undefined;
  const scan = permitted(binding, 'resolveVisitorScan') && (verify || reader.scanValidation)
    ? async () => {
      const proof = await verify?.();
      const validationId = proof?.validationId ?? await reader.scanValidation!();
      const { target } = await session.read('resolveVisitorScan', { id: validationId });
      if (proof && Date.parse(proof.expiresAt) <= Date.now()) throw new Error('INVALID_PROOF');
      return { validationId, target };
    } : undefined;
  const recipient = verify ? async (id: string) => (await verify(id)).validationId : reader.recipientProof;
  return { scan, recipient };
}
