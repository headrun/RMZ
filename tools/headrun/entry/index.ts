export { entryCss } from './styles.ts';

// The host supplies the authorised slugs. Only fixed labels and local destinations
// from this server-only catalogue may reach the launchpad.
const portals = [
  ['customer', 'Customer', 'Campus pass and services', 'M3 5h18v14H3z M14 10h4m-4 4h3 M6 15q2-4 5 0 M10 10a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0'],
  ['security', 'Security', 'Entry and incidents', 'M12 2q4 3 8 3v6q0 7-8 11-8-4-8-11V5q4 0 8-3Z M8.5 11.5l2.5 2.5 5-5'],
  ['parking-valet', 'Parking &amp; Valet', 'Bays and vehicle handover', 'M3 11h18v7H3z M4 11l2-6h12l2 6 M5 18v2m14-2v2 M6 14.5h2m8 0h2'],
  ['delivery-runner', 'Delivery Runner', 'Pickups and deliveries', 'M12 2 3 7v10l9 5 9-5V7L12 2ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5'],
  ['facilities', 'Facilities', 'Repairs and assigned jobs', 'M21 8a6 6 0 0 1-8 6L6 21a2.2 2.2 0 0 1-3-3l7-7a6 6 0 0 1 7-8l-4 4 4 4 4-4Z'],
  ['front-office', 'Front Office', 'Reception and check-in', 'M2 19h20M4 16a8 8 0 0 1 16 0ZM12 8V5m-2 0h4'],
  ['admin', 'RMZ Admin', 'Campus administration', 'M4 4h6v6H4ZM14 4h6v6h-6ZM4 14h6v6H4ZM14 14h6v6h-6Z'],
  ['tenant', 'Tenant', 'Teams and access', 'M4 21V3h11v18m0-12h5v12M2 21h20 M8 7h3m-3 4h3m-3 4h3'],
  ['partner', 'Partner', 'Outlets and events', 'M3 10l2-6h14l2 6v1a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0Z M5 14v6h14v-6M10 20v-4h4v4'],
  ['visitor', 'Visitor', 'Visits and guest passes', 'M3 5h18v4a3 3 0 0 0 0 6v4H3v-4a3 3 0 0 0 0-6ZM14 5v2m0 4v2m0 4v2'],
] as const;

const icon = (path: string) => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
const arrow = icon('M4 12h16m-7-7 7 7-7 7');
const brand = '<strong class="brand">RMZ</strong>';
const feedback = '<p id="status" role="status"></p><p id="error" role="alert"></p>';

function pilotGuidance(customer: boolean) {
  return `<div class="pilot">${icon('M5 10h14v11H5ZM8 10V7a4 4 0 0 1 8 0v3m-4 5v2')}
        <div><strong>Headrun pilot</strong><p>${customer ? 'Only approved accounts can access campus services.' : 'Only assigned accounts can use this portal.'}</p></div>
      </div>
      <details>
        <summary>Access review &amp; support</summary>
        <p>Waiting for an email? Check your spam folder and the work email you entered.</p>
        ${customer ? '<p>You can use an employer code once within 10 minutes of issue. Ask your employer for a new one if it expires. A company ID only identifies your employer for email registration.</p>' : ''}
        <p>Ask your ${customer ? 'RMZ site administrator about registration and campus access' : 'pilot administrator to review your portal assignment'}. Until you verify your email, we can’t show your approval status here. Never share a password or one-time code.</p>
        ${customer ? '<p>After sign-in, open <strong>Me</strong> to check if you can request a pilot QR. It cannot open physical gates.</p>' : ''}
      </details>
      <details>
        <summary>Read privacy notice</summary>
        ${customer ? '<p>With an employer code, you sign in without providing an email address or phone number.</p>' : ''}
        <p>${customer ? 'We verify your work email with a one-time code. If your employer hasn’t listed you, an RMZ site administrator reviews your request.' : 'For email access, we check your assignment and send a one-time code to your work email.'} A secure cookie keeps you signed in on this browser.</p>
        <p>Use sample data only. Staff with the right permissions can see requests related to their work.</p>
        ${customer ? '<p>After sign-in, go to <strong>Me → Privacy &amp; data</strong> to review how your data is used.</p>' : ''}
      </details>`;
}

function page(title: string, content: string) {
  return `<!doctype html>
<html lang="en-IN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="robots" content="noindex,nofollow,noarchive">
  <meta name="referrer" content="no-referrer">
  <title>${title} · RMZ Campus</title>
  <link rel="stylesheet" href="/_entry/style.css">
  <script defer src="/_entry/login.js"></script>
</head>
<body>
  <noscript>Enable JavaScript and reload to use RMZ Campus.</noscript>
  ${content}
</body>
</html>`;
}

export function renderSignIn(portal: string, requiresMfa = false) {
  if (!portals.some(([slug]) => slug === portal)) throw new Error('Unknown campus portal');
  const customer = portal === 'customer';
  return page(customer ? 'Campus access' : 'Sign in', `
  <main class="entry">
    <header class="campus">${brand}</header>
    <form id="access" data-portal="${portal}" method="post" autocomplete="off" novalidate>
      <fieldset id="request" disabled>
        <h1>${customer ? 'Welcome to campus' : 'Welcome back'}</h1>
        <p id="intro">${customer ? 'Register with your own headrun.com work email. New accounts may need approval.' : 'Use your registered work email to sign in.'}</p>
        ${customer ? `<fieldset class="choice" aria-label="Account access">
          <label><input type="radio" name="intent" value="register" checked><span>Register</span></label>
          <label><input type="radio" name="intent" value="login"><span>Sign in</span></label>
        </fieldset>` : ''}
        <div class="field-heading">
          <label class="field" for="email">Work email</label>
          ${customer ? '<button id="company-toggle" type="button" aria-expanded="false" aria-controls="employer">Add company ID</button>' : ''}
        </div>
        <div class="address">
          ${icon('M3 5h18v14H3Z M3 6l9 7 9-7')}
          <input id="email" type="email" placeholder="Enter your email" maxlength="254" autocomplete="email" autocapitalize="none" spellcheck="false" required>
        </div>
        ${customer ? `<div id="employer" hidden>
          <label class="field" for="company">Company ID</label>
          <input id="company" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="intro" required disabled>
        </div>` : ''}
        <button class="primary" type="submit"><span id="send">Send ${customer ? 'registration' : 'sign-in'} code</span>${arrow}</button>
        ${customer ? `<button id="use-employer" type="button" aria-controls="employer-access" aria-describedby="contact-free" aria-labelledby="employer-action">
          ${icon('M15 3a6 6 0 1 1-2 11.65L10.65 17H8v2H6v2H3v-4l6.35-6.35A6 6 0 0 1 15 3ZM17 7h.01')}
          <span><span id="employer-action">Use an employer code</span><small id="contact-free">No email or phone needed.</small></span>
          ${icon('M9 5l7 7-7 7')}
        </button>` : '<p class="switch">First time here? <a href="/customer">Register first</a></p>'}
      </fieldset>
      ${customer ? `<fieldset id="employer-access" hidden disabled>
        <h1>Employer access</h1>
        <p id="employer-intro">Enter the 43-character code from your employer. It expires in 10 minutes.</p>
        <label class="field" for="employer-code">Employer code</label>
        <input id="employer-code" type="password" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" aria-describedby="employer-intro employer-hint" required>
        <p id="employer-hint">No email or phone needed. <span id="character-count">0 / 43</span></p>
        <button class="primary" type="button">Continue${arrow}</button>
        <button id="use-email" type="button">Use work email</button>
      </fieldset>` : ''}
      <fieldset id="verify" hidden disabled>
        <h1>Check your email</h1>
        <p id="delivery">If you’re eligible, look for a six-digit code in your work email. It expires in 5 minutes.</p>
        <label class="field" for="code">Email code</label>
        <div class="code">
          <div class="digits">
            <input id="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" aria-describedby="delivery" placeholder="6 digits" required>
            <div aria-hidden="true"><span></span><span></span><span></span><span></span><span></span><span></span></div>
          </div>
        </div>
        ${requiresMfa ? `<label class="field" for="password">Portal password</label>
        <input id="password" type="password" autocomplete="current-password" maxlength="512" required>
        <label class="field" for="totp">Authenticator code</label>
        <input id="totp" inputmode="numeric" autocomplete="off" pattern="[0-9]{8}" aria-describedby="mfa-hint" placeholder="8 digits" required>
        <p id="mfa-hint">Enter the current code from your authenticator app.</p>` : ''}
        <button class="primary" type="button"><span id="confirm">Verify and sign in</span>${arrow}</button>
        <div class="options">
          <button type="button" id="edit">${icon('M20 12H4m7-7-7 7 7 7')}Go back</button>
          <button type="button" id="resend" disabled>Resend code</button>
        </div>
        ${customer ? '<p id="hint"></p>' : ''}
      </fieldset>
      ${customer ? `<fieldset id="review" hidden disabled>
        <div class="verified">${icon('M4 12l5 5L20 6')}Email verified</div>
        <h1 id="review-title" tabindex="-1" aria-describedby="review-next">Waiting for approval</h1>
        <p id="review-next">An RMZ site administrator needs to approve your registration before you can use campus services.</p>
        <div class="case"><strong>Review reference</strong><code id="reference"></code></div>
        <p>After approval, choose <strong>Sign in</strong> with the same work email and request a new code.</p>
        <button id="return-to-sign-in" class="primary" type="button">Go to sign in${arrow}</button>
      </fieldset>` : ''}
      <fieldset id="account-switch" hidden disabled>
        <h1 id="switch-title" tabindex="-1" aria-describedby="switch-next">Another account is signed in</h1>
        <p id="switch-next">Sign out of all portals before switching accounts. Then request a new ${customer ? 'email or employer code' : 'email code'}.</p>
        <button class="primary" id="switch-logout" type="button">Sign out of all portals${arrow}</button>
        <p class="switch" id="keep-session"><a href="/">Keep current account</a></p>
      </fieldset>
      ${feedback}
      ${customer ? '<p class="switch" id="check-access" hidden><a href="/customer">Check access</a></p>' : ''}
      ${pilotGuidance(customer)}
    </form>
  </main>`);
}

type Portal = (typeof portals)[number][0];
const personas: Record<Portal, string> = {
  customer: 'Employee',
  security: 'Gate officer',
  'parking-valet': 'Parking attendant or valet',
  'delivery-runner': 'Runner or relief runner',
  facilities: 'Tower A technician',
  'front-office': 'Receptionist or lobby manager',
  admin: 'Site administrator',
  tenant: 'Tenant administrator',
  partner: 'Outlet manager or organiser',
  visitor: 'Invited guest',
};

// Keep the instructions on the server too. Each exercise is shown only when
// every participating portal is available to this evaluator.
const exercises: readonly { title: string; steps: readonly [Portal, string][] }[] = [
  {
    title: 'Repair a light',
    steps: [
      ['customer', 'Go to Campus → Help & support → Repairs. Report a faulty light in Meeting room A.'],
      ['front-office', 'Choose Lobby manager. Assign the request to the Tower A technician.'],
      ['facilities', 'Save progress, attach sample proof and close the repair.'],
      ['customer', 'Check the work photo and rate the repair.'],
    ],
  },
  {
    title: 'Deliver a desk order',
    steps: [
      ['customer', 'Open Food, choose a meal and select Desk delivery. Simulate payment.'],
      ['partner', 'Find the same order in Orders. Check that it’s ready for delivery.'],
      ['delivery-runner', 'Choose Runner. Claim the matching delivery, confirm pickup and mark it delivered.'],
      ['customer', 'Check the delivery status and leave a rating.'],
    ],
  },
  {
    title: 'Return a valet vehicle',
    steps: [
      ['customer', 'Open Travel & parking → Parking & EV. Request a valet drop-off.'],
      ['parking-valet', 'Choose Valet. Check the plate, select a bay and take custody.'],
      ['customer', 'Refresh drop-offs, open the parked vehicle and request its return.'],
      ['parking-valet', 'Retrieve the vehicle and mark it ready.'],
      ['customer', 'Show the return PIN only when the vehicle is ready.'],
      ['parking-valet', 'Verify the PIN and check that the return is confirmed.'],
    ],
  },
];

function evaluationWorkspace(authorizedSlugs: readonly string[], links: string) {
  const guides = exercises.filter(({ steps }) => steps.every(([slug]) => authorizedSlugs.includes(slug)))
    .map(({ title, steps }, i) => `<details name="exercise"${i ? '' : ' open'}>
      <summary>${title}</summary>
      <ol>${steps.map(([slug, instruction]) =>
        `<li><strong>${portals.find(([key]) => key === slug)![1]}</strong>${instruction}</li>`).join('')}</ol>
    </details>`).join('');
  return `<div class="welcome">
      <div>
        <div class="private">${icon('M5 10h14v11H5ZM8 10V7a4 4 0 0 1 8 0v3m-4 5v2')}Private pilot</div>
        <h1>Evaluation workspace</h1>
        <p id="opening">Each portal opens in a new tab. Sign in separately with your invited email. Use sample data for exercises.</p>
        ${guides ? '<a class="jump" href="#exercises">Go to guided exercises</a>' : ''}
      </div>
      <div class="campus" aria-hidden="true"></div>
    </div>
    <div class="workspace">
      <section>
        <h2 id="personas" tabindex="-1">Synthetic personas</h2>
        <nav aria-labelledby="personas">${links}</nav>
        <p class="duty">To change duties in the same portal, hand over the shift and sign in again.</p>
      </section>
      ${guides ? `<aside id="exercises" tabindex="-1" aria-labelledby="guide-title">
        <h2 id="guide-title">Guided exercises</h2>
        ${guides}
        <a class="jump" href="#personas">Back to personas</a>
      </aside>` : ''}
    </div>`;
}

/** The host checks the session and supplies both the grants and the tester flag. */
export function renderLaunchpad(authorizedSlugs: readonly string[], evaluator = false) {
  const links = portals.filter(([slug]) => authorizedSlugs.includes(slug)).map(([slug, label, detail, glyph]) =>
    `<a href="/${slug}"${evaluator ? ' target="_blank" rel="noopener noreferrer" aria-describedby="opening"' : ''}>
      ${icon(glyph)}
      <span><strong>${label}</strong>${evaluator ? personas[slug] : detail}</span>
      ${icon(evaluator ? 'M5 19 19 5M6 5h13v13' : 'M9 5l7 7-7 7')}
    </a>`).join('');
  const content = !links ? '<h1>Your portals</h1><p>No portals are assigned. Contact your pilot administrator.</p>'
    : evaluator ? evaluationWorkspace(authorizedSlugs, links)
    : `<h1>Your portals</h1>
       <p>Choose a portal. Each has its own sign-in.</p>
       <div class="campus" aria-hidden="true"></div>
       <nav aria-label="Available portals">${links}</nav>`;
  return page('Your portals', `
  <main class="launchpad">
    <header><div>${brand}<span>Headrun pilot</span></div>
      <button type="button" id="logout">${icon('M10 4H4v16h6M9 12h12m-4-4 4 4-4 4')}<span>Sign out<span> of all portals</span></span></button>
    </header>
    ${feedback}
    <div id="protected" hidden${evaluator ? ' data-evaluator' : ''}>${content}</div>
    <button type="button" id="retry" hidden>Check again</button>
  </main>`);
}
