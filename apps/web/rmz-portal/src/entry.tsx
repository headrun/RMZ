import { Card, PortalShell, Status } from '@rmz/web-ui';

export function PortalEntry({ previewLink = false }: { previewLink?: boolean }) {
  return <PortalShell className="operations" eyebrow="Staff portal" title="Campus operations"
    description="Use your assigned campus and duty to open your workspace.">
    <Card title="Staff access required">
      <Status state="locked">No verified session. Sign in through your RMZ staff access page.</Status>
      <p>If your shift or assignment changed, ask your site administrator to confirm your access.</p>
      {previewLink && <a className="ops-header-link" href="/preview">Explore a sample campus with synthetic data</a>}
    </Card>
  </PortalShell>;
}
