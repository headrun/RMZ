import { notFound } from 'next/navigation';

export const dynamic = 'force-dynamic';

export default async function PreviewPage() {
  if (process.env.NODE_ENV !== 'development') notFound();
  const { PartnerPreview } = await import('../../src/sample-workspace');
  return <PartnerPreview />;
}
