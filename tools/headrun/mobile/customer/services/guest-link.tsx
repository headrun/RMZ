import { SpecularButton, campusTheme } from '@rmz/mobile-design-system';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState, Platform, Share, Text, View } from 'react-native';
import { useCustomerScope } from '../Scope';
import { useExpired, when } from '../commerce/shared';
import { Note, Stack } from '../ui';
import { Link, useService } from './controls';

type Props = { id: string; memberId: string; label: string };
type Issue = NonNullable<ReturnType<typeof useCustomerScope>['issueGuestLink']>;

// Keep an issued bearer link only in this foreground panel. A host explicitly
// chooses whether to copy or share it. Neither gesture sends an invitation.
export function GuestLink(props: Props) {
  const { issueGuestLink } = useCustomerScope();
  const { active } = useService();
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden);
  useEffect(() => {
    if (typeof document !== 'undefined') {
      const check = () => setVisible(!document.hidden);
      document.addEventListener('visibilitychange', check);
      return () => document.removeEventListener('visibilitychange', check);
    }
    const subscription = AppState.addEventListener('change', state => setVisible(state === 'active'));
    return () => subscription.remove();
  }, []);
  if (!visible || !active || !issueGuestLink) return null;
  return <PrivateLink {...props} issue={issueGuestLink} />;
}

function PrivateLink({ id, memberId, label, issue }: Props & { issue: Issue }) {
  const { busy, run } = useService();
  const [confirm, setConfirm] = useState(false);
  const [link, setLink] = useState<Awaited<ReturnType<Issue>>>();
  const [manual, setManual] = useState(false);
  const [notice, setNotice] = useState('');
  const pending = useRef<AbortController | undefined>(undefined);
  const expired = useExpired(link?.expiresAt);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  function close() {
    pending.current?.abort();
    setLink(undefined);
    setManual(false);
    setConfirm(false);
    setNotice('');
  }
  // A timer retires the local secret. The independent deadline check also
  // hides the panel immediately when a suspended device resumes after expiry.
  useEffect(() => {
    if (!link) return;
    const timer = setTimeout(close, Math.max(0, Date.parse(link.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [link]);
  if (!confirm) return <Link label="Guest link" name={'Guest link for ' + label} onPress={() => setConfirm(true)} />;
  const web = Platform.OS === 'web';
  async function share(url: string) {
    if (pending.current?.signal.aborted || !link || Date.parse(link.expiresAt) <= Date.now()) return;
    try {
      if (web) {
        await navigator.clipboard.writeText(url);
        setNotice('Link copied. Send it privately to this guest.');
      } else {
        await Share.share({ message: url });
      }
    } catch {
      setManual(true);
      setNotice('Select the link below to copy it manually.');
    }
  }
  return (
    <Stack>
      {link && !expired ? <>
        <Note>One use · Valid during the visit until {when(link.expiresAt)}. Share only with {label}.</Note>
        <SpecularButton compact label={web ? 'Copy guest link' : 'Share guest link'} disabled={busy}
          onPress={() => { void share(link.url); }} />
        {manual && <Text selectable style={{ ...campusTheme.type.detail, color: campusTheme.colors.ink }}>{link.url}</Text>}
      </> : <>
        <Note>A new link replaces any previous link and ends any open guest session for {label}.</Note>
        <SpecularButton compact label="Create one-use link" disabled={busy} onPress={() => {
          setNotice('');
          const lifetime = new AbortController();
          pending.current = lifetime;
          run(async () => {
            try { return await issue({ id, memberId }, lifetime.signal); }
            catch { return undefined; }
          }, result => {
            if (lifetime.signal.aborted) return;
            if (result) setLink(result);
            else setNotice('Link unconfirmed. Refresh this visit before creating a replacement.');
          });
        }} />
      </>}
      {!!notice && <View accessibilityLiveRegion="polite"><Note>{notice}</Note></View>}
      <Link label={link ? 'Hide guest link' : 'Cancel'} onPress={close} />
    </Stack>
  );
}
