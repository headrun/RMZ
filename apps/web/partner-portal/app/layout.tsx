import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import '@rmz/web-ui/src/styles.css';
import './partner.css';

export const metadata: Metadata = {
  title: 'Partner Portal · RMZ Campus',
  description: 'Manage your outlet or campus events.',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en-IN"><body>{children}</body></html>;
}
