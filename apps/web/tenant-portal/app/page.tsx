import { TenantPortal } from '../src/connected';

export const dynamic = 'force-dynamic';

export default function Page() {
  // The browser session adapter must verify a grant before binding this route.
  return <TenantPortal />;
}
