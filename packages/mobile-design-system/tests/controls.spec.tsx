import { afterEach, expect, jest, test } from '@jest/globals';
import { cleanup, fireEvent, render, screen, userEvent } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import { Shield } from 'lucide-react-native';
import { AccessibilityInfo, StyleSheet, Text } from 'react-native';

import {
  AmbientCanvas, Backdrop, CampusBanner, CampusBrand, CampusField, CampusSearch, EditorialPhoto,
  GlassPreferencesProvider, GlossySurface, Materialize, SpecularButton, SpringPressable, campusTheme,
} from '../src';
import { webPressState } from '../src/pressState';

const { actions, colors, radii, stroke, target } = campusTheme;

afterEach(async () => {
  await cleanup();
  jest.restoreAllMocks();
});

test('web controls expose selection, checked state and disclosure changes without overriding explicit ARIA', () => {
  for (const active of [false, true]) {
    const tab = webPressState('tab', { selected: active }, false, {});
    expect(tab['aria-selected']).toBe(active);
    expect(tab['aria-pressed']).toBeUndefined();
    const choice = webPressState('button', { selected: active }, false, {});
    expect(choice['aria-pressed']).toBe(active);
    expect(choice['aria-selected']).toBeUndefined();
    expect(webPressState('switch', { checked: active }, false, {})['aria-checked']).toBe(active);
    expect(webPressState('button', { expanded: active, busy: active }, active, {})).toMatchObject({
      'aria-expanded': active, 'aria-busy': active, 'aria-disabled': active,
    });
  }
  expect(webPressState('checkbox', { checked: 'mixed' }, false, {})['aria-checked']).toBe('mixed');
  const state = { busy: true, expanded: true, selected: true, checked: true };
  const explicit = { 'aria-busy': false, 'aria-expanded': false, 'aria-selected': false, 'aria-checked': false };
  expect(webPressState('tab', state, true, { ...explicit, 'aria-disabled': false }))
    .toMatchObject({ ...explicit, 'aria-disabled': true });
  expect(webPressState('button', state, false, { 'aria-pressed': false })['aria-pressed']).toBe(false);
});

test('a described photo is exposed once while decorative artwork stays silent', async () => {
  await render(
    <>
      <EditorialPhoto scene="thali" accessibilityLabel="South Indian thali" />
      <EditorialPhoto scene="campus" shade />
      <CampusBanner icon={Shield} />
    </>,
  );
  expect(screen.getByRole('image', { name: 'South Indian thali' })).toBeTruthy();
  expect(screen.getAllByRole('image')).toHaveLength(1);
});

test.each([false, true])('surfaces are always opaque and typed actions are legible with reduced effects %s', async (reduced) => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(reduced);
  jest.spyOn(AccessibilityInfo, 'isReduceTransparencyEnabled').mockResolvedValue(reduced);
  const tones = ['primary', 'secondary', 'danger', 'sos', 'sosOnInk', 'inverse'] as const;
  await render(
    <GlassPreferencesProvider>
      <AmbientCanvas>
        <Backdrop />
        <Materialize index={1}><CampusBrand label="Headrun" /></Materialize>
        <CampusBanner icon={Shield} />
        <GlossySurface lip shadow>
          <Text>Duty</Text>
          {tones.map((tone) => <SpecularButton key={tone} label={tone} tone={tone} onPress={() => {}} />)}
        </GlossySurface>
      </AmbientCanvas>
    </GlassPreferencesProvider>,
  );
  expect(screen.getByText('Headrun')).toBeTruthy();
  expect(StyleSheet.flatten(screen.getByText('Duty').parent?.parent?.props.style)).toMatchObject({
    backgroundColor: colors.white,
  });
  expect(StyleSheet.flatten(screen.getByText('Duty').parent?.parent?.parent?.props.style)).toMatchObject({
    backgroundColor: colors.paper,
  });
  for (const tone of tones) {
    const button = screen.getByRole('button', { name: tone });
    const style = StyleSheet.flatten(button.props.style);
    expect(style).toMatchObject({
      backgroundColor: actions[tone].face, borderColor: actions[tone].edge,
      borderRadius: tone.startsWith('sos') ? radii.small : radii.button,
    });
    expect(style.minHeight).toBeGreaterThanOrEqual(target.minimum);
    expect(style.boxShadow).toBeUndefined();
    const label = screen.getByText(tone);
    expect(StyleSheet.flatten(label.props.style).color).toBe(actions[tone].label);
    expect(label.props.allowFontScaling).not.toBe(false);
    expect(label.props.numberOfLines).toBeUndefined();
  }
});

test('choice state is exposed, and disabled actions neither activate nor vibrate', async () => {
  const impact = jest.spyOn(Haptics, 'impactAsync').mockResolvedValue(undefined);
  const submit = jest.fn();
  const user = userEvent.setup();
  await render(
    <>
      <SpecularButton compact label="Active" selected icon={<Shield color={colors.onInk} />} onPress={submit} />
      <SpecularButton label="Next" selected={false} onPress={submit} />
      <SpecularButton label="Unavailable" disabled onPress={submit} />
      <SpringPressable aria-disabled onPress={submit} accessibilityLabel="Locked"><Text>Locked</Text></SpringPressable>
    </>,
  );
  const active = screen.getByRole('button', { name: 'Active', selected: true });
  const choice = screen.getByRole('button', { name: 'Next', selected: false });
  expect(StyleSheet.flatten(active.props.style).backgroundColor).toBe(actions.primary.face);
  expect(StyleSheet.flatten(active.props.style).minHeight).toBeGreaterThanOrEqual(target.minimum);
  expect(StyleSheet.flatten(choice.props.style).backgroundColor).toBe(actions.secondary.face);
  await user.press(choice);
  expect(impact.mock.calls).toEqual([[Haptics.ImpactFeedbackStyle.Light]]);
  expect(submit).toHaveBeenCalledTimes(1);
  for (const name of ['Locked', 'Unavailable']) {
    const disabled = screen.getByRole('button', { name, disabled: true });
    await fireEvent(disabled, 'pressIn');
    await fireEvent.press(disabled);
  }
  expect(impact).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
});

test('a failed haptic request does not interrupt an enabled action, including with reduced motion', async () => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  const impact = jest.spyOn(Haptics, 'impactAsync').mockRejectedValue(new Error('Unsupported device'));
  const submit = jest.fn();
  await render(
    <GlassPreferencesProvider>
      <SpecularButton label="Show campus pass" onPress={submit} />
    </GlassPreferencesProvider>,
  );
  const button = screen.getByRole('button', { name: 'Show campus pass' });
  await fireEvent(button, 'focus', { nativeEvent: {} });
  expect(StyleSheet.flatten(button.props.style)).toMatchObject({ outlineColor: colors.focus, outlineWidth: stroke.focus });
  await userEvent.setup().press(button);
  expect(impact.mock.calls).toEqual([[Haptics.ImpactFeedbackStyle.Light]]);
  expect(submit).toHaveBeenCalledTimes(1);
  await fireEvent(button, 'blur', { nativeEvent: {} });
  expect(StyleSheet.flatten(button.props.style).outlineWidth).toBeUndefined();
});

test('fields announce errors, retain caller handlers and keep search identifiable after entry', async () => {
  const focus = jest.fn();
  const blur = jest.fn();
  const changed = jest.fn();
  await render(
    <>
      <CampusField label="Progress notes" multiline error="Enter a note" onFocus={focus} onBlur={blur} />
      <CampusSearch label="Find a service" onChangeText={changed} />
      <CampusField label="Campus" value="Headrun" editable={false} />
    </>,
  );
  const notes = screen.getByLabelText('Progress notes');
  expect(screen.getByRole('alert', { name: 'Enter a note' })).toBeTruthy();
  expect(notes.props.accessibilityHint).toBe('Enter a note');
  expect(StyleSheet.flatten(notes.props.style)).toMatchObject({ borderColor: colors.danger, textAlignVertical: 'top' });
  await fireEvent(notes, 'focus');
  expect(StyleSheet.flatten(notes.props.style)).toMatchObject({ outlineColor: colors.focus, outlineWidth: stroke.focus });
  await fireEvent(notes, 'blur');
  expect(StyleSheet.flatten(notes.props.style).outlineWidth).toBeUndefined();
  expect(focus).toHaveBeenCalledTimes(1);
  expect(blur).toHaveBeenCalledTimes(1);
  const search = screen.getByLabelText('Find a service');
  expect(search.props.placeholder).toBe('Find a service');
  await fireEvent.changeText(search, 'Parking');
  expect(changed).toHaveBeenCalledWith('Parking');
  expect(screen.getByLabelText('Find a service')).toBeTruthy();
  expect(screen.getByDisplayValue('Headrun').props.editable).toBe(false);
});
