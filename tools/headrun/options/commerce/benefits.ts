import type { Input } from '@rmz/contracts';

type Offer = Input<'issueVoucher'>;
function offer(useFor: 'FOOD' | 'BOOKING' | 'PARKING', free: boolean, campaign: 'welcome' | 'tenant',
  beneficiaryId = 'pilot-employee'): Offer {
  const scheduleId = 'pilot-' + campaign + '-' + useFor.toLowerCase() + (free ? '-free' : '-20');
  // Keep existing pilot allocations on their original keys after an upgrade.
  const suffix = beneficiaryId === 'pilot-employee' ? '' : '-' + beneficiaryId;
  return {
    scheduleId, beneficiaryId, issuanceId: 'issue-' + scheduleId + suffix,
    useFor, resourceId: useFor === 'FOOD' ? 'outlet-a' : useFor === 'PARKING' ? 'parking-a' : 'tower-a',
    validFrom: '2025-01-01T00:00:00.000Z', expiresAt: '2030-01-01T00:00:00.000Z',
    maxUses: free ? 2 : 5, benefit: free ? { kind: 'FREE_USE' } : { kind: 'DISCOUNT', basisPoints: 2000 },
  };
}

// Fixed, non-renewing synthetic grants. Even a new command key cannot replenish
// an exhausted campaign, since its server-approved issuance ID cannot change.
export function tenantOffers(beneficiaryId: string) {
  const offers = [offer('FOOD', false, 'tenant', beneficiaryId), offer('BOOKING', true, 'tenant', beneficiaryId)];
  if (process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1') {
    for (const use of ['FOOD', 'PARKING'] as const) {
      offers.push({ ...offer(use, true, 'tenant', beneficiaryId), maxUses: 1 });
    }
  }
  return offers;
}
export const pilotOffers = tenantOffers('pilot-employee');
export const welcomeOffers = [offer('FOOD', false, 'welcome'), offer('FOOD', true, 'welcome'),
  offer('BOOKING', false, 'welcome'), offer('BOOKING', true, 'welcome')];
