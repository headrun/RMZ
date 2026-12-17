import { VisitorClient } from '../src/connected';

export const dynamic = 'force-dynamic';

export default function Page() {
  return <VisitorClient>
    {process.env.NODE_ENV === 'development' && <a href="/preview">Explore a synthetic visit</a>}
  </VisitorClient>;
}
