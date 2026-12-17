import type { Authority, Input, OperationName, Output } from '@rmz/contracts';
import type { Pool } from '../../../packages/db-core/src/index.ts';
import type { ServiceName, ServiceOptions } from '../../../packages/platform-runtime/src/index.ts';
import type { PersistenceOptions } from '../../../packages/service-runtime/src/index.ts';

import type { MemberIdentity } from '../auth/store.ts';
import type { AdminFactors, FirstAdministrator } from '../identity/index.ts';
import type { StaffDuty } from '../staff/index.ts';
import type { GuestLinkAssignment, PilotOutstanding, PilotVisit, ReceptionVisit } from '../visits/index.ts';

export type CampusOptions = { [S in ServiceName]: ServiceOptions<S> };
export type CampusPersistence = { [S in ServiceName]: Pick<PersistenceOptions, 'pool' | 'key'> };

// Server-only, entity-scoped controls. No browser route accepts a provider outcome.
export interface TestScenarios {
  campaign?: CampusOptions['access-and-safety']['campaign'];
  pos(orderId: string): 'NO_REPLY' | 'REJECT' | 'UNRESOLVED' | 'READY' | undefined;
  payment(obligationId: string): 'CAPTURED' | 'DECLINED' | 'PENDING' | 'FAILED' | 'REPLAY' | undefined;
}

export interface FixtureContext {
  readonly testScenarios?: TestScenarios;
  readonly visitor?: PilotVisit;
  readonly receptionVisits?: readonly ReceptionVisit[];
  readonly vehiclePasses?: readonly NonNullable<ReturnType<NonNullable<CampusOptions['access-and-safety']['vehiclePresentation']>>>[];
  readVehiclePasses?(actor: Authority): Promise<FixtureContext['vehiclePasses']>;
  visitorAuthority?(): Authority | undefined;
  readonly remaining?: PilotOutstanding;
  readonly sessionExpiresAtMs?: number;
  resolveVisitorValidation?: CampusOptions['visitors-and-parcels']['resolveVisitorValidation'];
  verifyParkingPass?(authority: Authority, validationId: string):
    Promise<{ holder: string; employmentId: string; expiresAt: string } | undefined>;
  verifyRecipient?: CampusOptions['visitors-and-parcels']['verifyRecipient'];
  verifyEventPass?: CampusOptions['events']['verifyPass'];
  resolveOutstanding?: CampusOptions['visitors-and-parcels']['resolveOutstanding'];
  /** Selected read-only owner projections within the current authenticated request. */
  readForMember?<K extends OperationName>(actor: Authority, resource: string, operation: K,
    input: Input<K>): Promise<Output<K> | undefined>;
  currentDuty?(duty: Omit<Authority, 'sessionId' | 'permissions'>, permission: string): boolean;
  /** Only the authenticated grant active on this request. */
  current(actor: Authority): boolean;
  /** Owner projections can check an assignment, never use this as a session check. */
  assigned(origin: Omit<Authority, 'permissions' | 'sessionId'>, permission?: string): boolean;
  /** Trusted owner lookup, scoped to this request. Omitting resource selects the primary employment. */
  employee?(principal: string, resource?: string): Omit<Authority, 'sessionId'> | undefined;
  /** S04 inventory only. An employee sees their own binding, staff need an active parking duty. */
  employees?(): Omit<Authority, 'sessionId'>[];
  /** Resolve a fixed server-side slot to the active operator, without a session credential. */
  duty?(slotId: string): Omit<Authority, 'sessionId'> | undefined;
  dutyWindow?(slotId: string): { startsAtMs: number; endsAtMs: number } | undefined;
}

export interface CampusSession {
  readonly sessionId: string;
  /** From the host writer. Legacy test fixtures use the original S01 binding by session ID. */
  readonly principal?: string;
  readonly tenant?: string;
  readonly campus?: string;
  readonly role?: string;
  readonly evaluator?: true;
  readonly staff?: StaffDuty;
  readonly guestLink?: GuestLinkAssignment;
  readonly portal: string;
  readonly expiresAtMs: number;
  readonly mfaVerified: boolean;
}

export interface CampusConfiguration {
  testScenarios?: TestScenarios;
  admin?: AdminFactors;
  firstAdministrator?: FirstAdministrator;
  memberDomain?: 'headrun.com';
  staffDirectory?(directory: Awaited<ReturnType<MemberIdentity['directory']>>, signal: AbortSignal): Promise<StaffDuty[]>;
  pool(service: ServiceName): Promise<Pool> | Pool;
  key(service: ServiceName): Uint8Array;
  /** Recheck the original, server-side portal binding against the active session writer. */
  current(session: CampusSession, signal: AbortSignal): Promise<boolean>;
  /** Atomically select the first authenticated practice duty. A different operator needs a new login. */
  bindDuty?(session: CampusSession, grantId: string, signal?: AbortSignal): Promise<boolean>;
}

export interface CampusRequest {
  method: 'GET' | 'POST';
  path: string;
  headers: Readonly<Record<string, string>>;
  body?: string;
  signal?: AbortSignal;
}

export interface CampusResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}
