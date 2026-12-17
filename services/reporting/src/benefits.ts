import type { Output } from '@rmz/contracts';
import { id, paise, revision } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/reporting';
import { ServiceError } from '@rmz/service-runtime';
import type { Origin, Resource } from './scope.ts';
import type { Report } from './bigquery.ts';

export type Benefits = Output<'getOutletBenefits'>;
export type BenefitComponent = {
  // A single stable ledger allocation. Split a partial dispute into confirmed and held portions upstream.
  componentId: string;
  kind: 'DISCOUNT' | 'VOUCHER' | 'POINTS';
  state: 'CONFIRMED' | 'DISPUTED' | 'PENDING';
  paise: number;
  reversedPaise: number;
  points?: number;
  reversedPoints?: number;
};
export type BenefitQuery = Resource & {
  role: 'outlet'; day: string; snapshotVersion: number; asOf: string; maximumBytesBilled: number;
};
export type BenefitView = Resource & {
  role: string; day: string; version: number; asOf: string; bytesProcessed: number;
  components: readonly BenefitComponent[];
};
export type CachedBenefits = (owner: Origin, snapshot: Report) => Promise<unknown>;

function requireValid(valid: unknown): asserts valid {
  if (!valid) throw new ServiceError('UNAVAILABLE');
}

export function netBenefits(query: BenefitQuery, view: BenefitView): Benefits {
  if (query.resource !== view.resource || query.tenant !== view.tenant ||
      query.campus !== view.campus || query.role !== view.role) throw new ServiceError('FORBIDDEN');
  requireValid(view.version === query.snapshotVersion && view.asOf === query.asOf && view.day === query.day);
  if (!revision.safeParse(view.bytesProcessed).success || view.bytesProcessed > query.maximumBytesBilled) {
    throw new ServiceError('RATE_LIMITED');
  }
  const totals: Benefits = {
    outletId: query.resource, day: query.day, version: query.snapshotVersion, asOf: query.asOf,
    discountPaise: 0, voucherRedemptions: 0, voucherPaise: 0, pointsRedeemed: 0, pointsValuePaise: 0,
  };
  const seen = new Map<string, string>();
  requireValid(Array.isArray(view.components));
  for (const component of view.components) {
    const { componentId, kind, state, points = 0, reversedPoints = 0 } = component;
    requireValid(id.safeParse(componentId).success && ['DISCOUNT','VOUCHER','POINTS'].includes(kind) &&
      ['CONFIRMED','DISPUTED','PENDING'].includes(state) && paise.safeParse(component.paise).success &&
      paise.safeParse(component.reversedPaise).success && component.reversedPaise <= component.paise &&
      revision.safeParse(points).success && revision.safeParse(reversedPoints).success && reversedPoints <= points &&
      (kind === 'POINTS' ? points > 0 : points === 0));
    const identity = JSON.stringify([kind, state, component.paise, component.reversedPaise, points, reversedPoints]);
    if (seen.has(componentId)) {
      requireValid(seen.get(componentId) === identity);
      continue;
    }
    seen.set(componentId, identity);
    if (state !== 'CONFIRMED') continue;
    const amount = component.paise - component.reversedPaise;
    if (kind === 'DISCOUNT') totals.discountPaise += amount;
    if (kind === 'VOUCHER' && amount > 0) {
      totals.voucherRedemptions++;
      totals.voucherPaise += amount;
    }
    if (kind === 'POINTS') {
      totals.pointsRedeemed += points - reversedPoints;
      totals.pointsValuePaise += amount;
    }
  }
  return validateBenefits(query, totals);
}

export function validateBenefits(query: BenefitQuery, raw: unknown) {
  const parsed = domain.operations.getOutletBenefits.output.safeParse(raw);
  requireValid(parsed.success && parsed.data.outletId === query.resource && parsed.data.day === query.day &&
    parsed.data.version === query.snapshotVersion && parsed.data.asOf === query.asOf);
  return parsed.data;
}
