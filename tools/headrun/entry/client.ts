// Built separately for the browser. Credentials stay in the current form and
// same-origin POST bodies. The host alone selects the portal and issues cookies.
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const statusLine = get('status');
const errorLine = get('error');

function report(message = '', error = false) {
  statusLine.textContent = error ? '' : message;
  errorLine.textContent = error ? message : '';
}

async function post(path: string, body: object): Promise<number | { caseId: string }> {
  const response = await fetch(path, {
    method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) return response.status;
  const result = await response.json();
  if (path === '/_auth/customer/verify' && response.status === 200 && result?.state === 'REVIEW'
      && Object.keys(result).length === 2 && typeof result.caseId === 'string'
      && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(result.caseId)) return { caseId: result.caseId };
  if (result?.ok !== true || result.state !== undefined) throw new Error('Unconfirmed response');
  return response.status;
}

async function signOutAll(button: HTMLButtonElement, destination: string) {
  button.disabled = true;
  try {
    const channel = new BroadcastChannel('rmz.pilot.all');
    channel.postMessage('lock');
    channel.close();
  } catch { /* The server still revokes all sessions on this browser. */ }
  report('Signing out…');
  try {
    if (await post('/_auth/logout', {}) !== 200) throw new Error('Unconfirmed sign-out');
    location.replace(destination);
  } catch {
    report('Sign-out is unconfirmed. Reconnect and sign out again before leaving this device.', true);
    button.disabled = false;
    button.focus();
  }
}

function signIn(form: HTMLFormElement) {
  const portal = form.dataset.portal!;
  const request = get<HTMLFieldSetElement>('request');
  const verify = get<HTMLFieldSetElement>('verify');
  const review = form.querySelector<HTMLFieldSetElement>('#review');
  const conflict = get<HTMLFieldSetElement>('account-switch');
  const switchLogout = get<HTMLButtonElement>('switch-logout');
  const reference = form.querySelector<HTMLElement>('#reference');
  const intro = get('intro');
  const startCopy = intro.textContent;
  const email = get<HTMLInputElement>('email');
  const code = get<HTMLInputElement>('code');
  const totp = document.querySelector<HTMLInputElement>('#totp');
  const password = document.querySelector<HTMLInputElement>('#password');
  const register = form.querySelector<HTMLInputElement>('input[value="register"]');
  const login = form.querySelector<HTMLInputElement>('input[value="login"]');
  const company = form.querySelector<HTMLInputElement>('#company');
  const toggle = form.querySelector<HTMLButtonElement>('#company-toggle');
  const employer = form.querySelector<HTMLFieldSetElement>('#employer-access');
  const employerCode = form.querySelector<HTMLInputElement>('#employer-code');
  const checkAccess = form.querySelector<HTMLElement>('#check-access');
  const resend = get<HTMLButtonElement>('resend');
  // Resend the exact request that opened verification, even if a browser
  // autofills an inactive field. Discard it on edit or navigation.
  let pendingRequest: object | undefined;
  let busy = false;
  let leaving = false;
  let retryAt = 0;
  let countdown: number | undefined;

  function resetValidation() {
    form.querySelectorAll('[aria-invalid]').forEach(field => {
      field.removeAttribute('aria-invalid');
      field.removeAttribute('aria-errormessage');
    });
  }

  function updateMode(withCompany = false) {
    const registering = portal === 'customer' && register?.checked;
    resetValidation();
    if (toggle && company) {
      toggle.hidden = !registering;
      toggle.setAttribute('aria-expanded', String(withCompany));
      toggle.textContent = withCompany ? 'Remove company ID' : 'Add company ID';
      get('employer').hidden = company.disabled = !withCompany;
      if (!withCompany) company.value = '';
    }
    intro.textContent = withCompany
      ? 'The company ID identifies your employer. We’ll still verify your work email.'
      : registering ? startCopy : 'Use your registered work email to sign in.';
    get('send').textContent = registering ? 'Send registration code' : 'Send sign-in code';
    get('confirm').textContent = registering ? 'Verify and register' : 'Verify and sign in';
    if (register) get('hint').textContent = registering
      ? 'Already registered? Go back and choose Sign in.'
      : 'New here? Go back and choose Register.';
    report();
  }

  function countdownTick() {
    const seconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
    resend.disabled = seconds > 0;
    resend.textContent = seconds ? `Resend in ${seconds}s` : 'Resend code';
    if (!seconds) window.clearInterval(countdown);
  }

  function clearProof() {
    if (employerCode) {
      employerCode.value = '';
      get('character-count').textContent = '0 / 43';
    }
    code.value = '';
    code.classList.remove('plain');
    if (totp) totp.value = '';
    if (password) password.value = '';
  }

  function showStep(next: HTMLFieldSetElement) {
    // Enter uses the first submit button in DOM order, even in a hidden fieldset.
    for (const step of [request, verify, employer, review, conflict]) {
      if (!step) continue;
      step.querySelector<HTMLButtonElement>('.primary')!.type =
        step === next && step !== review && step !== conflict ? 'submit' : 'button';
      step.hidden = step.disabled = step !== next;
    }
    resetValidation();
    clearProof();
    if (reference && next !== review) reference.textContent = '';
    window.clearInterval(countdown);
    if (next === verify) {
      retryAt = Date.now() + 60_000;
      countdown = window.setInterval(countdownTick, 1000);
      countdownTick();
      code.focus();
    } else {
      pendingRequest = undefined;
      if (next === review || next === conflict) {
        email.value = '';
        if (login) login.checked = true;
        updateMode();
        get(next === review ? 'review-title' : 'switch-title').focus();
      } else if (next === employer) {
        email.value = '';
        updateMode();
        employerCode?.focus();
      } else {
        (company && !company.disabled ? company : email).focus();
      }
    }
  }

  function invalid(field: HTMLInputElement, message: string) {
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-errormessage', 'error');
    report(message, true);
    field.focus();
  }

  function uncertainEmployerAccess() {
    report('We couldn’t confirm sign-in. Check access before asking your employer for a new code.', true);
    if (checkAccess) checkAccess.hidden = false;
  }

  async function submit(operation: 'request' | 'verify' | 'employer-code') {
    if (busy || leaving || (review && !review.hidden) || !conflict.hidden) return;
    const sending = operation === 'request';
    const usingEmployer = operation === 'employer-code';
    const resending = sending && !verify.hidden;
    if (resending && Date.now() < retryAt) return;
    if (!navigator.onLine) {
      report('You’re offline. Reconnect and try again.', true);
      return;
    }
    let payload: object;
    if (usingEmployer) {
      if (portal !== 'customer' || !employer || employer.hidden || employer.disabled || !employerCode) return;
      const token = employerCode.value.trim();
      if (!/^[A-Za-z0-9_-]{43}$/.test(token))
        return invalid(employerCode, 'Enter the full 43-character code from your employer.');
      // This credential is never part of an email challenge or its resend state.
      payload = { code: token };
      clearProof();
    } else if (resending) {
      if (!pendingRequest) return;
      payload = pendingRequest;
    } else if (sending) {
      const registering = portal === 'customer' && register?.checked;
      const withCompany = registering && company && !company.disabled;
      if (withCompany) {
        company.value = company.value.trim();
        if (!company.value || company.value.length > 32)
          return invalid(company, 'Enter your company ID, up to 32 characters.');
      }
      email.value = email.value.trim();
      if (!email.validity.valid) return invalid(email, 'Enter a valid work email address.');
      payload = pendingRequest = {
        email: email.value, intent: registering ? 'register' : 'login',
        ...(withCompany && { companyCode: company.value }),
      };
    } else {
      if (!code.validity.valid) return invalid(code, 'Enter the six digits from your email.');
      if (password && !password.validity.valid) return invalid(password, 'Enter your portal password.');
      if (totp && !totp.validity.valid) return invalid(totp, 'Enter all eight digits from your authenticator app.');
      payload = { code: code.value, ...(totp && password && { totp: totp.value, password: password.value }) };
    }

    busy = request.disabled = verify.disabled = true;
    if (employer) employer.disabled = true;
    report(sending ? 'Requesting your code…' : 'Verifying…');
    try {
      const response = await post(`/_auth/${portal}/${operation}`, payload);
      if (leaving) return;
      if (sending && response === 202) {
        showStep(verify);
        report(resending ? 'New code requested. Use the latest email.' : '');
      } else if (typeof response === 'object') {
        // Email ownership is confirmed. There is no authorised session yet.
        // Retire both the proof and resend request before offering a fresh sign-in.
        if (!review || !reference) throw new Error('Unexpected review');
        reference.textContent = response.caseId;
        showStep(review);
      } else if (!sending && response === 200) {
        leaving = true;
        report('Verified. Opening RMZ Campus…');
        location.replace(location.pathname === '/' ? '/' : `/${portal}`);
      } else if (!sending && response === 409) {
        showStep(conflict);
      } else if (usingEmployer && [400, 401, 403].includes(response)) {
        report('We couldn’t verify this employer code. Check it or ask your employer for a new one.', true);
      } else if (!sending && response === 401) {
        report(totp
          ? 'Check your password and both codes. If you used the authenticator code already, wait for the next one.'
          : 'That code is incorrect or expired. Check your latest email or request another code.', true);
      } else if (response === 429) {
        report('Too many attempts. Wait a minute before trying again.', true);
      } else if (usingEmployer) {
        uncertainEmployerAccess();
      } else {
        report('We couldn’t complete this request. Please try again later.', true);
      }
    } catch {
      if (leaving) return;
      if (usingEmployer) return uncertainEmployerAccess();
      if (sending) showStep(verify);
      report(sending
        ? 'We couldn’t confirm delivery. Enter the code if it arrives, or use Resend code when available.'
        : 'We couldn’t confirm sign-in. Reload to check your session before trying again.', true);
    } finally {
      clearProof();
      busy = false;
      if (verify.hidden || leaving) pendingRequest = undefined;
      if (!leaving) {
        request.disabled = Boolean(request.hidden);
        verify.disabled = Boolean(verify.hidden);
        if (employer) employer.disabled = Boolean(employer.hidden) || checkAccess?.hidden === false;
        if (checkAccess && !checkAccess.hidden) checkAccess.querySelector('a')?.focus();
        else if (errorLine.textContent) (usingEmployer ? employerCode : verify.hidden ? email : code)?.focus();
      }
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    void submit(employer && !employer.hidden ? 'employer-code' : verify.hidden ? 'request' : 'verify');
  });
  form.querySelector('#return-to-sign-in')?.addEventListener('click', () => {
    if (review && !review.hidden && !busy && !leaving) showStep(request);
  });
  switchLogout.addEventListener('click', () => {
    if (conflict.hidden || switchLogout.disabled || leaving) return;
    get('keep-session').hidden = true;
    void signOutAll(switchLogout, location.pathname === '/' ? '/' : `/${portal}`);
  });
  form.querySelector('#use-employer')?.addEventListener('click', () => {
    if (employer && portal === 'customer' && !busy && !leaving) showStep(employer);
  });
  form.querySelector('#use-email')?.addEventListener('click', () => {
    if (busy || leaving) return;
    report();
    showStep(request);
  });
  toggle?.addEventListener('click', () => {
    if (!company || !register?.checked || busy || leaving) return;
    updateMode(company.disabled);
    (company.disabled ? email : company).focus();
  });
  form.addEventListener('input', event => {
    const field = event.target;
    if (!(field instanceof HTMLInputElement)) return;
    if (field.type === 'radio') updateMode();
    if (field === employerCode) get('character-count').textContent = field.value.trim().length + ' / 43';
    if (field.inputMode === 'numeric') field.value = field.value.replace(/[\s-]/g, '');
    // Show unexpected pasted text in full so it can be corrected without truncation.
    if (field === code) code.classList.toggle('plain', !/^[0-9]{0,6}$/.test(code.value));
    field.removeAttribute('aria-invalid');
    field.removeAttribute('aria-errormessage');
    report();
  });
  get('edit').addEventListener('click', () => {
    report();
    showStep(request);
  });
  resend.addEventListener('click', () => void submit('request'));
  window.addEventListener('pagehide', () => {
    leaving = true;
    window.clearInterval(countdown);
    pendingRequest = undefined;
    if (reference) reference.textContent = '';
    if (company) company.value = '';
    email.value = '';
    clearProof();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
  updateMode();
  request.disabled = false;
}

function launchpad() {
  const content = get('protected');
  const retry = get<HTMLButtonElement>('retry');
  const logout = get<HTMLButtonElement>('logout');
  let generation = 0;
  let expiry: number | undefined;
  let checking: AbortController | undefined;
  let resumeFocus: HTMLElement | undefined;
  let signingOut = false;
  let channel: BroadcastChannel | undefined;
  try {
    channel = new BroadcastChannel('rmz.pilot.all');
    channel.onmessage = event => {
      if (event.data !== 'lock' || signingOut) return;
      lock();
      signingOut = logout.disabled = true;
      retry.hidden = true;
      report('Sign-out started in another tab. Reload to check your session.');
    };
  } catch { /* Server checks also apply when tab messaging is unavailable. */ }

  function lock() {
    if (document.activeElement instanceof HTMLElement && content.contains(document.activeElement))
      resumeFocus = document.activeElement;
    content.hidden = true;
    checking?.abort();
    window.clearTimeout(expiry);
    return ++generation;
  }

  async function refresh() {
    if (signingOut || document.hidden) return;
    const turn = lock();
    retry.hidden = true;
    if (!navigator.onLine) {
      report('You’re offline. Reconnect to check your session.', true);
      return;
    }
    report('Checking your session…');
    try {
      checking = new AbortController();
      const response = await fetch('/_auth/session', {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([checking.signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) throw new Error('Unavailable');
      const session = await response.json();
      if (turn !== generation) return;
      if (session?.authenticated === false) {
        location.replace('/');
        return;
      }
      const remaining = Math.min(session?.expiresAtMs, session?.idleUntilMs ?? Infinity) - Date.now();
      if (session?.authenticated !== true || !Number.isFinite(remaining) || remaining <= 0 ||
          !Array.isArray(session.portals)) throw new Error('Invalid session');
      // The host renders only assigned destinations. A different session may now
      // own this tab, so discard the page if even one of those grants changed.
      const links = Array.from(content.querySelectorAll<HTMLAnchorElement>('nav a'));
      if (content.hasAttribute('data-evaluator') !== (session.evaluator === true) ||
          links.some(link => !session.portals.includes(link.pathname.slice(1)))) {
        location.replace('/');
        return;
      }
      report();
      content.hidden = false;
      if (document.activeElement === document.body) resumeFocus?.focus({ preventScroll: true });
      resumeFocus = undefined;
      expiry = window.setTimeout(refresh, remaining);
    } catch {
      if (turn !== generation) return;
      report('We couldn’t check your session. Check your connection and try again.', true);
      retry.hidden = false;
    }
  }

  function signOut() {
    if (logout.disabled) return;
    signingOut = true;
    lock();
    retry.hidden = true;
    void signOutAll(logout, '/');
  }

  logout.addEventListener('click', signOut);
  retry.addEventListener('click', refresh);
  window.addEventListener('offline', refresh);
  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', () => document.hidden ? lock() : void refresh());
  window.addEventListener('pagehide', () => {
    lock();
    channel?.close();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });
  void refresh();
}

const access = document.querySelector<HTMLFormElement>('#access');
if (access) signIn(access);
else launchpad();

export {};
