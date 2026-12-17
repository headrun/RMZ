import { PartnerPortal } from '../src/connected';

export const dynamic = 'force-dynamic';

export default function Page() {
  return <PartnerPortal preview={process.env.NODE_ENV === 'development'} />;
}
