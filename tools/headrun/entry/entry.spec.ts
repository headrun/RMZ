import { expect, it } from 'vitest';

import { webTheme } from '../../../packages/web-ui/src/theme.ts';
import { entryCss, renderLaunchpad, renderSignIn } from './index.ts';

it('renders a closed registration form and a server-selected verification step', () => {
  const customer = renderSignIn('customer');
  expect(customer).toContain('value="register" checked');
  expect(customer).toContain('value="login"');
  expect(customer).toContain('<fieldset id="request" disabled>');
  expect(customer).toContain('<fieldset id="verify" hidden disabled>');
  expect(customer).toContain('autocomplete="one-time-code"');
  expect(customer).toContain('<div id="employer" hidden>');
  expect(customer).toMatch(/<input id="company" [^>]*required disabled>/);
  expect(customer).toContain('aria-expanded="false" aria-controls="employer"');
  expect(customer).toContain('your own headrun.com work email');
  expect(customer).toContain('<fieldset id="review" hidden disabled>');
  expect(customer).toContain('<code id="reference"></code>');
  expect(customer).not.toContain('current-password');
  expect(renderSignIn('partner')).toContain('href="/customer"');
  expect(renderSignIn('tenant', true)).toContain('autocomplete="current-password"');
  expect(renderSignIn('admin', true)).toContain('id="totp"');
  expect(() => renderSignIn('"><script>')).toThrow(/Unknown/);
});

it('offers private, local help on every portal without disclosing account or employer status', () => {
  for (const portal of ['customer', 'security', 'parking-valet', 'delivery-runner', 'facilities',
    'front-office', 'admin', 'tenant', 'partner', 'visitor']) {
    const html = renderSignIn(portal, ['admin', 'tenant'].includes(portal));
    expect(html).toContain('Access review &amp; support');
    expect(html).toContain('Read privacy notice');
    expect(html).toContain('we can’t show your approval status here');
    expect(html).not.toMatch(/mailto:|tel:|https?:|HEADRUN|@/);
    if (portal === 'customer') {
      expect(html).toContain('Me → Privacy &amp; data');
      expect(html).toContain('It cannot open physical gates.');
    } else {
      expect(html).not.toMatch(/company ID|employer code|id="company"|aria-controls="employer"|id="employer-code"|id="review"/i);
    }
  }
});

it('keeps the single-use employer credential separate from email registration and the optional company ID', () => {
  const html = renderSignIn('customer');
  expect(html).toContain('Add company ID');
  expect(html).toContain('Use an employer code');
  const step = html.match(/<fieldset id="employer-access" hidden disabled>([\s\S]*?)<\/fieldset>/)?.[1];
  expect(step).toBeDefined();
  expect(step?.match(/<input [^>]+>/g)).toHaveLength(1);
  expect(step).toContain('id="employer-code" type="password" autocomplete="one-time-code"');
  expect(step).toContain('No email or phone needed.');
  expect(step).not.toMatch(/ name=| value=|type="email"|type="tel"|href=/);
});

it('renders a hidden launchpad restricted to known, unique server grants', () => {
  const pad = renderLaunchpad(['partner', 'partner', '"><script>', '/other', 'https://other.invalid']);
  expect(pad).toContain('id="protected" hidden');
  expect(pad.match(/<a href="[^"]+"/g)).toEqual(['<a href="/partner"']);
  expect(pad).not.toMatch(/<script>|other|href="\/admin"/);
  expect(renderLaunchpad([])).toContain('No portals are assigned');
});

it('keeps evaluator material server-side and filters each exercise to its participating grants', () => {
  const grants = ['customer', 'front-office', 'facilities'];
  const member = renderLaunchpad(['customer']);
  expect(member.match(/<a href="[^"]+"/g)).toEqual(['<a href="/customer"']);
  for (const output of [member, renderLaunchpad(grants), renderSignIn('customer'), renderSignIn('admin')]) {
    expect(output).not.toMatch(/data-evaluator|Synthetic personas|Evaluation workspace|Repair a light|Tower A technician/);
  }
  const tester = renderLaunchpad([...grants, 'facilities', '"><script>'], true);
  expect(tester).toContain('id="protected" hidden data-evaluator');
  expect(tester).toContain('Repair a light');
  expect(tester).toContain('Choose Lobby manager');
  expect(tester).not.toMatch(/<script>|Delivery Runner|valet|desk order|RMZ Admin|Gate officer/);
  expect(tester.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(3);
  expect(renderLaunchpad(['customer', 'facilities'], true)).not.toMatch(/Front Office|Guided exercises|Repair a light/);
});

it('uses the active web theme and only local assets', () => {
  for (const [name, value] of Object.entries(webTheme)) {
    if (name.startsWith('--rmz-')) expect(entryCss).toContain(`${name}:${value};`);
  }
  expect(entryCss).not.toMatch(/@import|https?:/);
  expect(entryCss).toContain("url('/_entry/campus.jpg')");
});
