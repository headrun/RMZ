import { Search } from 'lucide-react-native';
import { useState, type ComponentPropsWithRef } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';

import { campusTheme } from './theme/glass_tokens';

const { colors, radii, spacing, stroke, target, type } = campusTheme;

export type CampusFieldProps = ComponentPropsWithRef<typeof TextInput> & {
  label: string;
  error?: string;
};

/** Keep the field label visible while editing, including at large text sizes. */
export function CampusField(props: CampusFieldProps) {
  return <Field {...props} search={false} />;
}

export function CampusSearch(props: CampusFieldProps) {
  return <Field placeholder={props.label} returnKeyType="search" {...props} search />;
}

function Field({
  label, error, search, onFocus, onBlur, accessibilityLabel, accessibilityHint, style, editable,
  readOnly, ...input
}: CampusFieldProps & { search: boolean }) {
  const [focused, setFocused] = useState(false);
  const locked = editable === false || readOnly;
  return (
    <View style={styles.field}>
      {!search && <Text style={styles.label}>{label}</Text>}
      <View style={styles.control}>
        <TextInput
          accessibilityLabel={accessibilityLabel ?? label}
          accessibilityHint={error || accessibilityHint}
          placeholderTextColor={colors.muted}
          cursorColor={colors.focus}
          {...input}
          editable={editable}
          readOnly={readOnly}
          onFocus={(event) => {
            setFocused(true);
            onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            onBlur?.(event);
          }}
          style={[
            styles.input, search && styles.search, input.multiline && styles.multiline, style,
            locked && styles.locked, !!error && styles.invalid, focused && styles.focus,
          ]}
        />
        {search && (
          <View aria-hidden pointerEvents="none" style={styles.glyph}>
            <Search size={20} strokeWidth={stroke.icon} color={colors.muted} />
          </View>
        )}
      </View>
      {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  field: { minWidth: 0, gap: spacing.sm },
  label: { ...type.label, color: colors.ink },
  control: { justifyContent: 'center' },
  input: {
    ...type.body,
    minHeight: target.standard,
    color: colors.ink,
    backgroundColor: colors.white,
    borderRadius: radii.small,
    borderWidth: stroke.control,
    borderColor: colors.border,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  search: { minHeight: target.minimum, backgroundColor: colors.subtle, paddingStart: spacing.xxxl + spacing.md },
  multiline: { minHeight: 3 * type.body.lineHeight + spacing.xxl, textAlignVertical: 'top' },
  glyph: { position: 'absolute', start: spacing.md },
  locked: { color: colors.muted, backgroundColor: colors.subtle },
  focus: { outlineColor: colors.focus, outlineStyle: 'solid', outlineWidth: stroke.focus, outlineOffset: 2 },
  invalid: { borderColor: colors.danger },
  error: { ...type.detail, color: colors.danger },
});
