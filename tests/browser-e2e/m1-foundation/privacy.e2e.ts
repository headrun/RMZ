import { operations } from '@rmz/contracts';
import { invite, issueLink, redeem } from '../m4-guest-analytics-ui-audit/invitation.ts';
import { expect, test } from '../world.ts';
import { button, click, submit } from './actors.ts';

test.use({ members: true });

test('PRD-04 · Employee changes one consent and requests deletion while a visitor retains only guest support @phone',
  async ({ world }) => {
    const admin = await world.admin();
    const employee = await world.employee(admin, 'synthetic-privacy@headrun.com');
    const s01 = world.db.inspect('identity-and-tenancy');
    async function rows(collection: string) {
      const { rows } = await s01.query(`SELECT count(*)::int AS count FROM rmz_records
        WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND collection=$1`, [collection]);
      return rows[0].count as number;
    }
    const before = await rows('audit');
    await click(employee, 'Review privacy choices');
    const purpose = 'indoor-location';
    await click(employee, 'Indoor location, No choice yet · Notice 1');
    const accepted = await submit(employee, 'Accept', 'setConsentChoice', purpose);
    expect(accepted).toMatchObject({ decision: 'ACCEPTED', noticeVersion: 1, version: 1, purposeId: purpose });
    await click(employee, 'Back to choices');
    await click(employee, 'Indoor location, Accepted · Notice 1');
    await click(employee, 'Withdraw consent');
    await click(employee, 'Keep current choice');
    expect(await rows('choiceHistory')).toBe(1);
    await click(employee, 'Withdraw consent');
    const withdrawn = await submit(employee, 'Confirm withdrawal', 'setConsentChoice', purpose);
    expect(withdrawn).toMatchObject({ decision: 'WITHDRAWN', noticeVersion: 1, version: 2, purposeId: purpose });
    await click(employee, 'Back to choices');
    await expect(button(employee, 'Indoor location, Withdrawn · Notice 1')).toBeVisible();
    await expect(button(employee, 'Personalised offers, No choice yet · Notice 1')).toBeVisible();
    await click(employee, 'Request deletion');
    const request = await submit(employee, 'Submit deletion request', 'requestIdentityPrivacy');
    expect(request.state).toBe('REQUESTED');
    expect(request.pendingAcknowledgements).toBeGreaterThan(0);
    await expect(employee.getByText(request.requestId, { exact: true })).toBeVisible();
    expect(await rows('choiceHistory')).toBe(2);
    expect(await rows('audit')).toBeGreaterThanOrEqual(before + 3);
    await employee.reload();
    await click(employee, 'Review privacy choices');
    await expect(button(employee, 'Indoor location, Withdrawn · Notice 1')).toBeVisible();
    await employee.keyboard.press('Escape');
    await submit(employee, 'Show pass', 'issueCampusCredential');
    await expect(employee.getByTestId('campus-pass-qr')).toBeVisible();

    // This pilot issues a visit grant without S01 personal-privacy rights.
    // It must neither leak the employee's decisions nor offer an inert switch.
    await employee.keyboard.press('Escape');
    const hosted = await invite(employee);
    const { guest, itinerary } = await redeem(world, await issueLink(employee));
    expect(itinerary).toMatchObject({ id: hosted.id, memberId: hosted.members[0].memberId });
    const visit = await world.context(guest, 'visitor');
    await click(guest, 'Privacy');
    await expect(guest.getByText(/Ask the pilot administrator about access, deletion or consent choices/)).toBeVisible();
    expect(visit.authorities.every(a => a.role === 'visitor' &&
      !a.permissions.includes(operations.setConsentChoice.permission))).toBe(true);
    await expect(guest.locator('body')).not.toContainText(request.requestId);
    await expect(button(guest, /Withdraw|Submit deletion/)).toHaveCount(0);
    await click(guest, 'Campus pass');
    await expect(guest.getByRole('img', { name: 'Visitor QR for the Headrun test reader' })).toBeVisible();
  });
