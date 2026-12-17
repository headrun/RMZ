import type { Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { campusTheme, SpecularButton, SpringPressable } from '@rmz/mobile-design-system';
import { Bell, Check, LockKeyhole, Mail, MessageCircle, MessageSquare, Smartphone } from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Status, Step } from '../commerce/presentation';
import { Read } from '../commerce/shared';
import { Body, Link, Note, Stack } from '../ui';
import { Row } from '../widgets';
import { useSubmission } from './submission';

type PreferencesSnapshot = Output<'getNotificationPreferences'>;
type Setting = PreferencesSnapshot['settings'][number];
type Topic = Setting['topic'];
type Channel = Setting['channel'];
type Props = { employee: Employee; back: () => void };
const topics = {
  ORDERS: 'Order updates', VISITS: 'Visits & parcels', BOOKINGS: 'Bookings', SERVICES: 'Service requests',
  COMMUNITY: 'Community', SAFETY: 'Safety', SECURITY: 'Security',
};
const channels = {
  IN_APP: ['In app', Smartphone], PUSH: ['Push notifications', Bell], SMS: ['SMS', MessageSquare],
  EMAIL: ['Email', Mail], WHATSAPP: ['WhatsApp', MessageCircle],
} as const;
const { colors, spacing, type, target, stroke, radii } = campusTheme;

function ChannelSwitch({ setting, disabled, toggle }: { setting: Setting; disabled: boolean; toggle: () => void }) {
  const { topic, channel, enabled, locked } = setting;
  const [name, Icon] = channels[channel];
  return (
    <SpringPressable accessibilityRole="switch" accessibilityLabel={topics[topic] + ', ' + name}
      accessibilityState={{ checked: enabled }} accessibilityHint={locked ? 'Required for this topic.' : undefined}
      disabled={disabled || locked} onPress={toggle} style={styles.row} radius={radii.small}>
      <Icon aria-hidden color={colors.ink} size={24} strokeWidth={stroke.icon} />
      <View style={styles.copy}>
        <Text style={styles.name}>{name}</Text>
        {locked && <Note>Required</Note>}
      </View>
      <View aria-hidden style={[styles.track, enabled && styles.enabled]}>
        <View style={styles.thumb}>
          {locked ? <LockKeyhole size={15} color={colors.ink} /> : enabled && <Check size={16} color={colors.ink} />}
        </View>
      </View>
    </SpringPressable>
  );
}

function Edit({ employee, back, topic, snapshot, reload }: Props & {
  topic: Topic; snapshot: PreferencesSnapshot; reload: () => void;
}) {
  const [saved, confirm] = useState<PreferencesSnapshot>();
  const [draft, edit] = useState<Partial<Record<Channel, boolean>>>({});
  const action = useSubmission(employee);
  const { settings, version } = saved ?? snapshot;
  const rows = settings.filter(item => item.topic === topic);
  const changes = rows.flatMap(({ channel, enabled, locked }) => {
    const next = draft[channel];
    return !locked && next !== undefined && next !== enabled ? [{ topic, channel, enabled: next }] : [];
  });
  function save() {
    if (!changes.length) return;
    action.submit(() => employee.notifications.update({ expectedVersion: version, changes }), receipt => {
      edit({});
      confirm(receipt);
    });
  }
  return (
    <Stack>
      <Note>The pilot saves your preferences. Only in-app alerts are available here.</Note>
      {!action.blocked && <View>
        {rows.map(item => {
          const enabled = draft[item.channel] ?? item.enabled;
          return <ChannelSwitch key={item.channel} setting={{ ...item, enabled }} disabled={action.blocked}
            toggle={() => edit(previous => ({ ...previous, [item.channel]: !enabled }))} />;
        })}
      </View>}
      {saved && !changes.length && <Status positive>Alert settings saved</Status>}
      {action.notice}
      {action.blocked ? !action.sending && <SpecularButton label="Reload settings" onPress={reload} /> :
        rows.some(row => !row.locked) && <SpecularButton label="Save changes" disabled={!changes.length} onPress={save} />}
      <Link label="All topics" go={back} />
    </Stack>
  );
}

export function Preferences({ employee, back }: Props) {
  const [topic, setTopic] = useState<Topic>();
  const allTopics = () => setTopic(undefined);
  return (
    <Stack>
      <Step title={topic ? topics[topic] : 'Alert settings'} back={topic ? allTopics : back} />
      <Read key={topic} employee={employee} read={employee.notifications.preferences}>
        {(snapshot, refresh) => {
          const items = [...new Set(snapshot.settings.map(row => row.topic))];
          if (topic) return items.includes(topic) ? (
            <Edit employee={employee} topic={topic} snapshot={snapshot} reload={refresh} back={allTopics} />
          ) : (
            <Stack>
              <Body>This topic is no longer available.</Body>
              <Link label="All topics" go={allTopics} />
            </Stack>
          );
          return (
            <Stack>
              <Body>Choose channels for each topic. Safety and security alerts stay on.</Body>
              <Note>This pilot only delivers alerts in the app.</Note>
              <View>
                {!items.length && <Body>No alert settings are available.</Body>}
                {items.map(item => {
                  const group = snapshot.settings.filter(row => row.topic === item);
                  const active = group.filter(row => row.enabled).map(row => channels[row.channel][0]);
                  const detail = group.every(row => row.locked) ? 'Required' : active.join(', ') || 'Off';
                  return <Row key={item} title={topics[item]} detail={detail} go={() => setTopic(item)} />;
                })}
              </View>
              <Link label="Refresh settings" go={refresh} />
            </Stack>
          );
        }}
      </Read>
    </Stack>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md,
    minHeight: target.standard, borderBottomWidth: stroke.rule, borderColor: colors.rule,
  },
  copy: { flex: 1 },
  name: { ...type.label, color: colors.ink },
  track: {
    width: target.standard, height: 30, borderRadius: radii.pill, backgroundColor: colors.border,
    padding: 3, justifyContent: 'center', alignItems: 'flex-start',
  },
  enabled: { backgroundColor: colors.ink, alignItems: 'flex-end' },
  thumb: {
    width: 24, height: 24, borderRadius: radii.pill, backgroundColor: colors.white,
    alignItems: 'center', justifyContent: 'center',
  },
});
