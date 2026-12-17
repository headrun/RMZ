import { ConnectedPortal } from '../src/live';

export const dynamic = 'force-dynamic';

export default function Home() {
  return <ConnectedPortal binding={null} previewLink={process.env.NODE_ENV === 'development'} />;
}
