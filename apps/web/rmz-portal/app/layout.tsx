import type { ReactNode } from 'react';
import '@rmz/web-ui/src/styles.css';
import './portal.css';

export const metadata = {
  title: 'Campus operations · RMZ',
  description: 'RMZ campus operations and administration',
  robots: { index: false, follow: false },
};

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en-IN"><body>{children}</body></html>;
}
