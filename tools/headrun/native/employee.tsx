import { campusTheme } from '@rmz/mobile-design-system';
import { QuerySessionProvider } from '@rmz/query-hooks';
import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { DisplayProvider } from '../mobile/customer/Display';
import { CustomerShell } from '../mobile/customer/Shell';
import { bindCustomer, type Customer } from '../mobile/customer/session';
import { Body } from '../mobile/customer/ui';
import { NativeLogin } from './login';
import type { NativePilotSession } from './session';

/** NativeLogin owns expiry, background lock and server revocation. The second
 * check verifies the active employment and each resource before mounting UI. */
function EmployeeSession({ session }: { session: NativePilotSession }) {
  const [customer, setCustomer] = useState<Customer>();
  useEffect(() => {
    let active = true;
    const hide = () => setCustomer(undefined);
    session.signal.addEventListener('abort', hide, { once: true });
    // Skip a render that was immediately retired, including Strict Mode's
    // setup/cleanup probe, before opening any scoped clients.
    void Promise.resolve().then(async () => {
      if (!active || session.signal.aborted) return;
      const verified = await bindCustomer(session, session.close);
      if (active && !session.signal.aborted && !verified.employee.signal.aborted) setCustomer(verified);
    }).catch(() => {
      if (active && !session.signal.aborted) session.close();
    });
    return () => {
      active = false;
      session.signal.removeEventListener('abort', hide);
    };
  }, [session]);

  if (!customer || session.signal.aborted || customer.employee.signal.aborted) {
    return (
      <View style={styles.checking} accessibilityLiveRegion="polite">
        <Body>{session.signal.aborted ? 'Employee session locked.' : 'Checking your campus access…'}</Body>
      </View>
    );
  }

  return (
    <QuerySessionProvider session={customer.observer}>
      <DisplayProvider>
        <CustomerShell customer={customer} signOut={() => { void session.logout().catch(session.close); }} />
      </DisplayProvider>
    </QuerySessionProvider>
  );
}

export default function NativeEmployee() {
  return (
    <NativeLogin portal="customer">
      {session => <EmployeeSession key={session.sessionId} session={session} />}
    </NativeLogin>
  );
}

const styles = StyleSheet.create({
  checking: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: campusTheme.spacing.xxl },
});
