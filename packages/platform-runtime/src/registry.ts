import { types } from 'node:util';
import { domains } from '@rmz/contracts';
import type { PersistenceOptions, Service } from '@rmz/service-runtime';

export type ServiceName = (typeof domains)[number]['name'];

// Static module specifiers let a service image include only its own implementation.
// Never derive an import path from inbound traffic or deployment configuration.
const modules = {
  'access-and-safety': () => import('@rmz/access-and-safety'),
  bookings: () => import('@rmz/bookings'),
  'content-and-community': () => import('@rmz/content-and-community'),
  events: () => import('@rmz/events'),
  'food-ordering': () => import('@rmz/food-ordering'),
  'identity-and-tenancy': () => import('@rmz/identity-and-tenancy'),
  mobility: () => import('@rmz/mobility'),
  notifications: () => import('@rmz/notifications'),
  'payments-and-finance': () => import('@rmz/payments-and-finance'),
  reporting: () => import('@rmz/reporting'),
  'runner-delivery': () => import('@rmz/runner-delivery'),
  'visitors-and-parcels': () => import('@rmz/visitors-and-parcels'),
  'workplace-services': () => import('@rmz/workplace-services'),
} satisfies Record<ServiceName, () => Promise<{
  createPostgresService: (options: never, persistence: PersistenceOptions) => Service;
}>>;

type Options<K extends ServiceName> =
  Parameters<Awaited<ReturnType<(typeof modules)[K]>>['createPostgresService']>[0];

type Callback<T> = {
  [P in keyof T]-?: NonNullable<T[P]> extends (...args: never[]) => unknown ? P : never;
}[keyof T];

// Option bags also serve local unit tests. A deployed service needs explicit
// policy/provider decisions. Disabled features supply a denying adapter.
export const requiredCallbacks = {
  'access-and-safety': ['active', 'onDuty', 'entitlement', 'eligible', 'provision', 'vehiclePresentation',
    'verifyScan', 'passage', 'verifyCheckpoint', 'campaign', 'successor'],
  bookings: ['checkGrant', 'lookupFunding'],
  'content-and-community': ['publisherActive', 'referencesAllowed', 'activities', 'evidence', 'target'],
  events: ['isCurrent', 'approveEvent', 'termsAt', 'eligibility', 'funding', 'verifyPass', 'canReconcile'],
  'food-ordering': ['isCurrent', 'allowedOutlets', 'visit', 'destinationAllowed', 'eligible',
    'getFunding', 'recordFundingDecision', 'verifyDelivery', 'offboardedGrants', 'canReconcile'],
  'identity-and-tenancy': ['sendOtp', 'onSession', 'visitorActive', 'employeeResources'],
  mobility: ['current', 'visitorAccess', 'eligible', 'identify', 'assignment', 'deliverPin', 'quote', 'slotAvailable',
    'meter', 'canRecover', 'verifiedMissing'],
  notifications: ['active', 'verifyRegistration', 'resolveIntent', 'isEligible', 'resolveHostAlert'],
  'payments-and-finance': ['source', 'visitorPayment', 'approveVoucher', 'onSchedule', 'approveTerms', 'refundDue',
    'verifySuccessor', 'verifyDay', 'verifyEvidence', 'checkoutHandle'],
  reporting: ['canAccessReport', 'permitsInteraction'],
  'runner-delivery': ['isCurrent', 'loadOrder', 'loadDestination', 'loadShift', 'offboardedGrants', 'canReconcile'],
  'visitors-and-parcels': ['active', 'assignedResource', 'isHostActive', 'revokedGrants', 'resolveMeetingPlace',
    'resolveGuest', 'invitationDelivery', 'resolveVisitorValidation', 'resolveOutstanding', 'verifyBooking',
    'resolveLocation', 'isRecipientActive', 'resolveAssignment', 'verifyRecipient', 'sealPickupCode',
    'successor', 'reconcileMissing'],
  'workplace-services': ['isCurrent', 'offboardedGrants',
    'visitorAccess', 'targetMinutes', 'eligibleStaff', 'evidence', 'matchedItem'],
} as const satisfies { [K in ServiceName]: readonly Callback<Options<K>>[] };

// These decisions consume local, verified projections inside synchronous
// authorization code. A promise cannot stand in for the owner's decision.
const synchronous: { [K in ServiceName]?: readonly (typeof requiredCallbacks)[K][number][] } = {
  'identity-and-tenancy': ['employeeResources', 'visitorActive'],
  mobility: ['visitorAccess'],
  'payments-and-finance': ['source'],
};

type Needed<K extends ServiceName> = (typeof requiredCallbacks)[K][number] |
  (K extends 'reporting' ? 'bigQuery' | 'maximumBytesBilled' : never);

export type ServiceOptions<K extends ServiceName> = Options<K> &
  Required<Pick<Options<K>, Extract<Needed<K>, keyof Options<K>>>> & { syntheticDirectEntry?: never };

type Factory<K extends ServiceName> = {
  createPostgresService(options: ServiceOptions<K>, persistence: PersistenceOptions): Service;
};

const loaders: { [K in ServiceName]: () => Promise<Factory<K>> } = modules;

export const serviceNames: readonly ServiceName[] = Object.freeze(domains.map(d => d.name));

export function isServiceName(value: unknown): value is ServiceName {
  return typeof value === 'string' && Object.hasOwn(loaders, value);
}

export async function instantiate<K extends ServiceName>(
  service: K, options: ServiceOptions<K>, persistence: PersistenceOptions,
) {
  if (!isServiceName(service) || !options || typeof options !== 'object' || Array.isArray(options)
      || 'syntheticDirectEntry' in options
      || requiredCallbacks[service].some(key => {
        const callback = Reflect.get(options, key);
        return typeof callback !== 'function' || types.isGeneratorFunction(callback) ||
          (synchronous[service]?.includes(key) && types.isAsyncFunction(callback));
      })) {
    throw new TypeError('Missing or invalid service capabilities');
  }
  if (service === 'reporting') {
    if (!('bigQuery' in options) || typeof options.bigQuery?.read !== 'function' ||
        typeof options.maximumBytesBilled !== 'number' || !Number.isSafeInteger(options.maximumBytesBilled) ||
        options.maximumBytesBilled < 1) {
      throw new TypeError('Invalid reporting capability or scan ceiling');
    }
  }
  const module = await loaders[service]();
  return module.createPostgresService(options, persistence);
}
