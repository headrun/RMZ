import type { Authority } from '@rmz/contracts/core';

export const organiser: Authority = {
  principal: 'operator-a',
  tenant: 'tenant-a',
  campus: 'campus-a',
  resource: 'organiser-a',
  role: 'organiser',
  grantId: 'grant-a',
  grantVersion: 3,
  sessionId: 'session-a',
  shiftId: 'shift-a',
  permissions: ['events.validateEventTicket'],
};
