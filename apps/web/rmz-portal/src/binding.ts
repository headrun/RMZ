import { ApiError, type ApiClient } from '@rmz/api-clients';
import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import { createQuerySession, InactiveSessionError, type Command, type MutationName, type QueryName } from '@rmz/query-hooks';
import { workspaces, type Role, type Site } from './model';

// Installed only by a trusted session owner, never constructed from route parameters or client storage.
export interface PortalAccess {
  authority: Authority;
  api: ApiClient;
  administratorMfa: boolean;
  /** A session host can revoke access and send the operator back to its own sign-in. */
  onLock?: () => void;
  /** A multi-workspace host can revalidate the selected assignment in place. */
  onRefresh?: () => void;
  businessDay: string;
  window: Pick<Input<'listExpectedVisitors'>, 'from' | 'until'>;
  publicationId?: string;
  practice?: Site['practice'];
  siteSetup?: Site['siteSetup'];
  reader?: {
    /** A trusted reader can supply an already verified service reference. */
    scanValidation?: () => Promise<string>;
    recipientProof?: (parcelId: string) => Promise<string>;
    /** Unverified presentations always go through the shared access command. */
    presentation?: (parcelId?: string) => Promise<Input<'validateCampusPass'>>;
  };
  onVisitChanged?: () => void;
  journal?: {
    reserve: (action: MutationName) => Promise<string>;
    acknowledge: (reference: string, expected?: 'CONFIRMED' | 'REJECTED') => Promise<void>;
    review: () => Promise<'RESOLVED' | 'PENDING'>;
  };
}

const needs: Record<Role, OperationName[]> = {
  'site-admin': ['listVerificationCases'],
  'lobby-manager': ['listServiceRequests', 'listTowerBookings'],
  reception: ['listExpectedVisitors', 'listParcels'],
  supervisor: ['getSecurityOverview'],
  content: ['previewPublication'],
  finance: ['getDailyReconciliation', 'getReconciliationExceptions'],
};

export function permitted(binding: PortalAccess, key: OperationName) {
  return binding.authority.permissions.includes(operations[key].permission);
}

export function openWorkspace(access: PortalAccess) {
  const { authority, api } = access;
  if (!api.matches(authority) || !Object.hasOwn(workspaces, authority.role)) return null;
  const role = authority.role as Role;
  if (role === 'site-admin' && !access.administratorMfa) return null;
  if (['reception', 'lobby-manager', 'supervisor'].includes(role) && !authority.shiftId) return null;
  const campusOnly = role === 'site-admin' && authority.resource === authority.campus &&
    !permitted(access, 'listVerificationCases');
  if (campusOnly ? !permitted(access, 'getEmergencyBroadcast') : !needs[role].every(op => permitted(access, op))) return null;
  const session = createQuerySession(authority, api);
  return { ...access, session, role };
}
export type Binding = NonNullable<ReturnType<typeof openWorkspace>>;
export type Props = { binding: Binding };

export function command<K extends MutationName>(
  binding: Binding, operation: K, mutation: { mutateAsync: (command: Command<K>) => Promise<Output<K>> },
  ...invalidation: QueryName[]
) {
  const { session, journal } = binding;
  if (!journal || !permitted(binding, operation)) return undefined;
  const current = session.guard(() => true);
  return async (input: Input<K>) => {
    if (!current()) throw new InactiveSessionError();
    // Invalid forms have no effect and must never create a pending operation.
    if (!operations[operation].input.safeParse(input).success) throw new ApiError('INVALID_INPUT', 'local');
    const idempotencyKey = await journal.reserve(operation);
    if (!current()) throw new InactiveSessionError();
    let result: Output<K>;
    try {
      result = await mutation.mutateAsync({ input, idempotencyKey });
    } catch (error) {
      // Ask the journal to independently verify a correlated refusal. It
      // preserves an unresolved reference if no matching decision is found.
      if (current() && error instanceof ApiError && error.status < 500 &&
          error.code !== 'UNAUTHENTICATED' && error.code !== 'IDEMPOTENCY_CONFLICT') {
        await journal.acknowledge(idempotencyKey, 'REJECTED');
      }
      throw error;
    }
    // A recorded denial by an administrator is still a confirmed command.
    // REJECTED describes refusal of the command itself, never its decision.
    await journal.acknowledge(idempotencyKey, 'CONFIRMED');
    if (!current()) throw new InactiveSessionError();
    await Promise.all(invalidation.map(key => session.invalidate(key)));
    if (!current()) throw new InactiveSessionError();
    return result;
  };
}

