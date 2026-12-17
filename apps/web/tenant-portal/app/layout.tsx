import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import '@rmz/web-ui/src/styles.css';
import './tenant.css';

export const metadata: Metadata = {
  title: 'Tenant administration · RMZ Campus',
  description: 'Manage your team’s campus access and benefits.',
  referrer: 'no-referrer',
  robots: { index: false, follow: false },
};

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en-IN"><body>{children}</body></html>;
}
