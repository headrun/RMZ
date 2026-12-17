import { campusTheme, SpringPressable } from '@rmz/mobile-design-system';
import { ChevronRight } from 'lucide-react-native';
import type { ReactNode } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import type { Panel, ScreenProps } from '../navigation';

const { colors, type, stroke } = campusTheme;

export function ScreenTitle({ children }: { children: string }) {
  return <Text accessibilityRole="header" style={styles.title}>{children}</Text>;
}

export function SectionTitle({ children }: { children: string }) {
  return <Text accessibilityRole="header" style={styles.sectionTitle}>{children}</Text>;
}

export interface Entry {
  id: string;
  icon?: ReactNode;
  time?: string;
  title: string;
  detail?: string;
  status?: string;
  panel?: Panel;
}

function Row({ entry, open }: Pick<ScreenProps, 'open'> & { entry: Entry }) {
  const { icon, time, title, detail, status, panel } = entry;
  const { fontScale, width } = useWindowDimensions();
  const stacked = !!time && (fontScale > 1.15 || width < 350);
  const content = (
    <>
      {time ? (
        <View aria-hidden style={styles.point}><View style={styles.center} /></View>
      ) : <View aria-hidden style={styles.icon}>{icon}</View>}
      {time && !stacked && <Text style={styles.time}>{time}</Text>}
      <View style={[styles.copy, !!time && !stacked && styles.separated]}>
        {stacked && <Text style={styles.status}>{time}</Text>}
        <Text style={styles.label}>{title}</Text>
        {!!detail && <Text style={styles.detail}>{detail}</Text>}
        {!!status && <Text style={styles.status}>{status}</Text>}
      </View>
      {panel && <ChevronRight aria-hidden size={20} color={colors.ink} />}
    </>
  );
  if (!panel) return <View accessible style={styles.row}>{content}</View>;
  return (
    <SpringPressable
      accessibilityLabel={[title, detail, status, time].filter(Boolean).join(', ')}
      onPress={(event) => open(panel, event)}
      radius={0}
      style={styles.row}
    >
      {content}
    </SpringPressable>
  );
}

export function EntryList({ entries, open }: Pick<ScreenProps, 'open'> & { entries: Entry[] }) {
  return (
    <View>
      {entries.length > 1 && entries.every((entry) => entry.time) && <View aria-hidden style={styles.track} />}
      {entries.map((entry) => <Row key={entry.id} entry={entry} open={open} />)}
    </View>
  );
}

const styles = StyleSheet.create({
  title: { ...type.display, color: colors.ink },
  sectionTitle: { ...type.heading, color: colors.ink },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13, minHeight: 54,
    borderBottomColor: colors.rule, borderBottomWidth: stroke.rule,
  },
  icon: { width: 34, alignItems: 'center', justifyContent: 'center' },
  track: { position: 'absolute', left: 6, width: 1, top: 38, bottom: 38, backgroundColor: colors.rule },
  point: {
    width: 13, height: 13, borderRadius: campusTheme.radii.pill, backgroundColor: colors.ink,
    alignItems: 'center', justifyContent: 'center',
  },
  center: { width: 9, height: 9, borderRadius: campusTheme.radii.pill, backgroundColor: colors.lime },
  time: { ...type.detail, fontWeight: '700', color: colors.ink, width: '24%', fontVariant: ['tabular-nums'] },
  separated: { borderLeftColor: colors.rule, borderLeftWidth: stroke.rule, paddingLeft: 12 },
  copy: { flex: 1, gap: 2 },
  label: { ...type.label, color: colors.ink },
  detail: { ...type.detail, color: colors.muted, fontVariant: ['tabular-nums'] },
  status: { ...type.caption, color: colors.ink, fontVariant: ['tabular-nums'] },
});
