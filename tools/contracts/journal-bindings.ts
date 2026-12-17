// Compile the actual browser adapter against each consuming host. This file
// has no emitted runtime imports and never mounts one portal inside another.
import type { BrowserJournal, bindTenantJournal } from '../../packages/api-clients/src/browser-journal.ts';
import type { PortalAccess } from '../../apps/web/rmz-portal/src/binding.ts';
import type { bindTenant } from '../../apps/web/tenant-portal/src/connected.tsx';
import type { bindPartner } from '../../apps/web/partner-portal/src/connected.tsx';
import type { bindVisitor } from '../../apps/web/visitor/src/connected.tsx';

type Implements<Required, Actual extends NonNullable<Required>> = Actual;
type Tenant = ReturnType<typeof bindTenantJournal>;
type Partner = Parameters<typeof bindPartner>[0];

export type JournalBindings = {
  operations: Implements<PortalAccess['journal'], BrowserJournal['portal']>;
  tenant: Implements<Parameters<typeof bindTenant>[3], Tenant['reserve']>;
  tenantClient: Implements<Parameters<typeof bindTenant>[0], Tenant['api']>;
  partner: Implements<Partner['journal'], Awaited<ReturnType<BrowserJournal['partner']>>>;
  visitor: Implements<Parameters<typeof bindVisitor>[4], BrowserJournal>;
};
