import type { Input } from '@rmz/contracts';
import { check, type Context } from './scope.ts';

export function visitors(ctx: Context) {
  async function permits(input: Input<'listVehiclePreapprovals'> = {}) {
    const result = await ctx.read('listVehiclePreapprovals', input);
    const gate = ctx.resourceFor('listVehiclePreapprovals');
    check(result.permits.every(row => row.gateId === gate));
    return { ...result, permits: result.permits.filter(row => row.state === 'APPROVED' && Date.parse(row.endsAt) > ctx.now()) };
  }
  const vehicles = {
    permits,
    approve(input: Input<'preapproveVehicleVisit'>) {
      const { bookingId, kind, gateId, startsAt, endsAt } = input;
      return ctx.exclusive('vehicle:' + bookingId, () => {
        check(Date.parse(endsAt) > ctx.now() && Date.parse(endsAt) > Date.parse(startsAt), 'INVALID_INPUT');
        check(ctx.resourceFor('preapproveVehicleVisit') === gateId);
        return ctx.withReference('preapproveVehicleVisit', bookingId, input, permit => {
          check(permit.kind === kind && permit.gateId === gateId && permit.state === 'APPROVED' &&
            permit.startsAt === startsAt && permit.endsAt === endsAt);
          return permit;
        });
      });
    },
    revoke({ id, expectedVersion }: Input<'revokeVehiclePreapproval'>) {
      return ctx.exclusive('vehicle:' + id, () =>
        ctx.withReference('revokeVehiclePreapproval', id, { id, expectedVersion }, permit => {
          check(permit.id === id && permit.gateId === ctx.resourceFor('revokeVehiclePreapproval') &&
            permit.state === 'REVOKED' && permit.version > expectedVersion);
          return permit;
        }));
    },
  };

  return {
    vehicles,
    recent: (page: Input<'listRecentGuests'> = {}) => ctx.read('listRecentGuests', page),
    locations: (page: Input<'listWayfindingLocations'> = {}) => ctx.read('listWayfindingLocations', page),
    resolve: (input: Input<'resolveGuestContacts'>) => ctx.submit('resolveGuestContacts', input),
    async list(input: Input<'listExpectedVisitors'>) {
      const { visitId } = input;
      const result = await ctx.read('listExpectedVisitors', input);
      check(!visitId || result.visits.every(row => row.id === visitId));
      return result;
    },
    revoke({ id, memberId, expectedVersion }: Input<'revokeVisitMember'>) {
      return ctx.exclusive('visit-member:' + memberId, () =>
        ctx.withReference('revokeVisitMember', memberId, { id, memberId, expectedVersion }, receipt => {
          check(receipt.id === id && receipt.memberId === memberId);
          return receipt;
        }));
    },
    reissue({ id, memberId, expectedVersion, channel }: Input<'reissueVisitMember'>) {
      return ctx.exclusive('visit-member:' + memberId, () =>
        ctx.withReference('reissueVisitMember', memberId, { id, memberId, expectedVersion, channel }, receipt => {
          check(receipt.memberId === memberId && receipt.channel === channel &&
            receipt.version > expectedVersion && receipt.state === 'EXPECTED');
          return receipt;
        }));
    },
    // Capture the reviewed roster. Only Identity accepts the original contact rows.
    review(input: Omit<Input<'createVisit'>, 'invitationId'>) {
      const guests = input.guests.map(({ guestId, channel }) => ({ guestId, channel }));
      const planned = { guests, startsAt: input.startsAt, endsAt: input.endsAt, meetingPlaceId: input.meetingPlaceId,
        groupLabel: input.groupLabel, invitationId: ctx.id() };
      return ctx.exclusive('review', async () => {
        const { issues } = await ctx.submit('reviewVisitRoster', { guests });
        if (issues.length) return { state: 'CORRECT' as const, issues };
        let attempted = false;
        return {
          state: 'REVIEWED' as const, invitationId: planned.invitationId,
          async send() {
            ctx.assertActive();
            check(!attempted, 'CONFLICT');
            check(ctx.resourceFor('reviewVisitRoster') === ctx.resourceFor('createVisit'));
            attempted = true;
            return ctx.withReference('createVisit', planned.invitationId, planned, receipt => {
              const ids = new Set(receipt.members.map(member => member.guestId));
              check(receipt.members.length === guests.length && ids.size === guests.length &&
                guests.every(g => ids.has(g.guestId)));
              return receipt;
            });
          },
        };
      });
    },
  };
}

export function parcels(ctx: Context) {
  async function list(input: Input<'listParcels'> = {}) {
    const { parcelId } = input;
    const result = await ctx.read('listParcels', input);
    check(result.parcels.every(row => row.state !== 'DRAFT' && (!parcelId || row.id === parcelId)));
    return result;
  }
  async function detail(id: string) {
    const result = await list({ parcelId: id });
    check(result.parcels.length === 1 && !result.nextCursor, 'NOT_FOUND');
    return result.parcels[0];
  }
  async function held(id: string, version: number) {
    const record = await detail(id);
    check(record.state === 'HELD', 'CONFLICT');
    check(record.version === version, 'VERSION_CONFLICT');
    return record;
  }
  return {
    list, detail,
    pickupCode(id: string) {
      return ctx.exclusive('parcel:' + id, async () => {
        check(ctx.resourceFor('listParcels') === ctx.resourceFor('getParcelPickupCode'));
        const current = await detail(id);
        check(current.state === 'HELD' && current.release === 'APPROVED' &&
          current.custody.state === 'ACCEPTED', 'CONFLICT');
        const code = await ctx.read('getParcelPickupCode', { id });
        check(code.id === id && code.version === current.version);
        check(Date.parse(code.expiresAt) > ctx.now(), 'EXPIRED');
        return code;
      });
    },
    decide({ id, expectedVersion, decision }: Input<'decideParcelRelease'>) {
      return ctx.exclusive('parcel:' + id, async () => {
        check(ctx.resourceFor('listParcels') === ctx.resourceFor('decideParcelRelease'));
        const current = await held(id, expectedVersion);
        check(current.release !== decision, 'CONFLICT');
        return ctx.withReference('decideParcelRelease', id, { id, expectedVersion, decision }, receipt => {
          check(receipt.id === id && receipt.state === 'HELD' && receipt.release === decision && receipt.version > expectedVersion);
          return receipt;
        });
      });
    },
    requestCode({ id, expectedVersion, reason }: Input<'requestParcelPickupCode'>) {
      return ctx.exclusive('parcel:' + id, async () => {
        check(ctx.resourceFor('listParcels') === ctx.resourceFor('requestParcelPickupCode'));
        const current = await held(id, expectedVersion);
        check(current.release === 'APPROVED', 'CONFLICT');
        return ctx.withReference('requestParcelPickupCode', id, { id, expectedVersion, reason }, receipt => {
          // The service sends the challenge separately. A queued intent is not delivery or collection.
          check(receipt.id === id && receipt.version > expectedVersion && Date.parse(receipt.expiresAt) > ctx.now());
          return receipt;
        });
      });
    },
  };
}
