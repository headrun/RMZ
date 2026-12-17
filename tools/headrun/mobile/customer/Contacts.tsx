import { campusTheme, SpecularButton } from '@rmz/mobile-design-system';
import { Phone, PhoneOff } from 'lucide-react-native';
import { useLayoutEffect, useRef, useState, type ComponentRef } from 'react';
import { AccessibilityInfo, Linking, Platform, StyleSheet, View } from 'react-native';

import { Body, Heading, Note } from './ui';

type Desk = 'security' | 'reception';

// Release-owned public site contacts only. Do not take a phone number from a
// URL, a notice, an outgoing user's cache or a personal contact. No verified
// phone numbers have been supplied for the Headrun test campus.
const headrunContacts: Readonly<Partial<Record<Desk, string>>> = Object.freeze({});

const scripts = {
  reception: [
    ['My pass is offline', '“My pass is offline. Where can I go for an in-person identity check?”'],
    ['I need directions', '“I’m at the main entrance. Can you direct me to the nearest staffed reception desk?”'],
  ],
  security: [
    ['Share a landmark', '“I need help at the sample lobby, on the ground floor by the lifts.”'],
    ['My alert is unconfirmed', '“I’m at the sample lobby. I need help and I can’t confirm my alert.”'],
  ],
} as const;

// No provider, microphone, input, stored contact, incident command or network
// dependency. Keep the offline rehearsal separate from the approved tel link.
function PracticeCall({ desk }: { desk: Desk }) {
  const [step, change] = useState<'idle' | 'choose' | 'ended' | number>('idle');
  const area = useRef<ComponentRef<typeof View>>(null);
  const message = useRef<ComponentRef<typeof View>>(null);
  const active = step === 'choose' || typeof step === 'number';
  useLayoutEffect(() => {
    if (step === 'idle') return;
    if (Platform.OS !== 'web') {
      if (message.current) AccessibilityInfo.sendAccessibilityEvent(message.current, 'focus');
      return;
    }
    if (typeof HTMLElement === 'undefined' || !(area.current instanceof HTMLElement)) return;
    const focus = step === 'ended' ? area.current.querySelector<HTMLElement>('[role="button"]') : area.current;
    focus?.focus();
  }, [step]);
  return (
    <View ref={area} tabIndex={-1} style={styles.group} accessibilityLiveRegion="polite">
      {active ? (
        <View style={styles.practice}>
          <View ref={step === 'choose' ? message : undefined} accessible>
            <Heading>{desk === 'reception' ? 'Reception' : 'Security'} · Test call</Heading>
            <Note>Practice only. No call is placed. Nothing is recorded or sent.</Note>
          </View>
          {typeof step === 'number' ? (
            <>
              <View ref={message} accessible>
                <Note>Sample script</Note>
                <Body>{scripts[desk][step][1]}</Body>
              </View>
              <SpecularButton compact tone="secondary" label="Try another prompt" onPress={() => change('choose')} />
            </>
          ) : (
            <>
              <Body>What would you say?</Body>
              {scripts[desk].map(([label], index) => (
                <SpecularButton key={label} compact tone="secondary" label={label} onPress={() => change(index)} />
              ))}
            </>
          )}
          <SpecularButton compact label="End test call" onPress={() => change('ended')}
            icon={<PhoneOff aria-hidden size={20} color={campusTheme.colors.onInk} />} />
        </View>
      ) : (
        <>
          <SpecularButton compact tone="secondary" label={'Test call to ' + desk}
            icon={<Phone aria-hidden size={20} color={campusTheme.colors.ink} />} onPress={() => change('choose')} />
          {step === 'ended' && <View ref={message} accessible><Note>Test call ended. Nobody was contacted.</Note></View>}
        </>
      )}
    </View>
  );
}

export function CampusContact({ desk }: { desk: Desk }) {
  const number = headrunContacts[desk];
  const [failed, setFailed] = useState(false);
  return (
    <View style={styles.group}>
      {number && /^\+[1-9]\d{7,14}$/.test(number) ? (
        <SpecularButton tone="secondary" label={'Call ' + desk}
          icon={<Phone aria-hidden size={22} color={campusTheme.colors.ink} />}
          onPress={() => {
            setFailed(false);
            void Linking.openURL('tel:' + number).catch(() => setFailed(true));
          }} />
      ) : <Note>Use the {desk} number posted on campus. This pilot has no verified {desk} number.</Note>}
      {failed && <View accessibilityLiveRegion="polite"><Body>Can’t open the phone app. Call {number} directly.</Body></View>}
      <PracticeCall desk={desk} />
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: campusTheme.spacing.sm },
  practice: {
    gap: campusTheme.spacing.md, backgroundColor: campusTheme.colors.subtle,
    borderRadius: campusTheme.radii.card, padding: campusTheme.spacing.md,
  },
});
