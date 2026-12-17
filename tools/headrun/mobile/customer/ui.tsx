import { ApiError } from '@rmz/api-clients';
import { CampusField, campusTheme, SpringPressable } from '@rmz/mobile-design-system';
import type { ReactNode } from 'react';
import { StyleSheet, Text, View, type TextInputProps } from 'react-native';

const { colors, spacing, type } = campusTheme;
type Content = { children: ReactNode };

export function Heading({ children }: Content) {
  return <Text accessibilityRole="header" style={styles.heading}>{children}</Text>;
}

export function Body({ children }: Content) {
  return <Text style={styles.body}>{children}</Text>;
}

export function Note({ children }: Content) {
  return <Text style={styles.note}>{children}</Text>;
}

export function Card({ children }: Content) {
  return <View style={styles.card}>{children}</View>;
}

export function Stack({ children }: Content) {
  return <View style={styles.stack}>{children}</View>;
}

export function errorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return 'We couldn’t reach the campus service. Check your connection.';
  switch (error.code) {
    case 'UNKNOWN_OUTCOME': return 'Confirmation is pending. Check Activity before submitting again.';
    case 'FORBIDDEN': return 'This service is unavailable for your campus access.';
    case 'VERSION_CONFLICT': return 'This has changed. Refresh to see the latest details.';
    case 'CONFLICT': return 'This action is no longer available. Check the current status.';
    case 'UNAVAILABLE': return 'This service is temporarily unavailable. Please try again later.';
    default: return error.message;
  }
}

export function ErrorNote({ error }: { error: unknown }) {
  return <Text accessibilityRole="alert" style={styles.error}>{errorMessage(error)}</Text>;
}

type FieldProps = Pick<TextInputProps, 'placeholder' | 'maxLength' | 'multiline' | 'editable'> & {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
};

export function Field({ label, ...input }: FieldProps) {
  return <CampusField label={label} autoComplete="off" {...input} />;
}

export function Title({ children, inverse = false }: Content & { inverse?: boolean }) {
  return <Text accessibilityRole="header" style={[styles.title, inverse && styles.inverse]}>{children}</Text>;
}

export function Link({ label, go }: { label: string; go: () => void }) {
  return (
    <SpringPressable accessibilityLabel={label} style={styles.link} onPress={go}>
      <Text style={styles.linkText}>{label}</Text>
    </SpringPressable>
  );
}

const styles = StyleSheet.create({
  title: { ...type.display, fontWeight: '800', color: colors.ink },
  inverse: { color: colors.onInk },
  heading: { ...type.heading, color: colors.ink },
  body: { ...type.body, color: colors.ink },
  note: { ...type.detail, color: colors.muted },
  error: { ...type.body, color: colors.danger },
  card: {
    gap: spacing.md, paddingVertical: spacing.md,
    borderBottomWidth: campusTheme.stroke.rule, borderColor: colors.rule,
  },
  stack: { gap: spacing.lg },
  link: { minHeight: campusTheme.target.minimum, justifyContent: 'center', alignSelf: 'flex-start' },
  linkText: { ...type.label, color: colors.ink, textDecorationLine: 'underline' },
});
