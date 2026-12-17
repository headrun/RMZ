// @vitest-environment jsdom
import { act, createElement as h, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { Action, Card, Detail, Dialog, Field, ItemList, PortalShell, Status } from '../src';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

test('server rendering keeps each request’s heading, navigation and scope independent', () => {
  const shell = (scope: string) => renderToStaticMarkup(h(PortalShell, {
    title: 'Bookings', scope, nav: [{ label: 'My bookings', href: '/bookings', current: true }],
    children: h(Card, { title: 'Today' }, h(Detail, { items: [{ label: 'Available', value: 0 }] })),
  }));
  const first = shell('Campus A');
  const second = shell('Campus B');
  expect(first).not.toContain('Campus B');
  expect(second).not.toContain('Campus A');
  document.body.innerHTML = second;
  expect(document.querySelector('header')?.textContent).toContain('Campus B');
  expect(document.querySelector('nav [aria-current="page"]')?.textContent).toBe('My bookings');
  expect(document.querySelector('main h1')?.textContent).toBe('Bookings');
  const section = document.querySelector('section')!;
  expect(section.getAttribute('aria-labelledby')).toBe(section.querySelector('h2')?.id);
  expect(section.querySelector('dd')?.textContent).toBe('0');
});

test('each list row gets one list item without blank rows for filtered records', () => {
  document.body.innerHTML = renderToStaticMarkup(h(ItemList, null, 'First', null, false, 'Second'));
  expect([...document.querySelectorAll('li')].map((row) => row.textContent)).toEqual(['First', 'Second']);
});

test('fields preserve outside descriptions and associate each correction with the relevant input', () => {
  document.body.innerHTML = renderToStaticMarkup(h('form', null,
    h('div', { id: 'terms' }, 'One visit only'),
    h(Field, { label: 'Desk', id: 'desk', hint: 'Floor and desk', error: 'Check the floor', 'aria-describedby': 'terms' }),
    h(Field, { label: 'Group' }),
    h(Field, { label: 'Date', type: 'date' })));
  const fields = [...document.querySelectorAll('input')];
  expect(new Set(fields.map((node) => node.id)).size).toBe(3);
  expect(fields[0].labels?.[0]?.textContent).toBe('Desk');
  expect(fields[0].getAttribute('aria-invalid')).toBe('true');
  const ids = fields[0].getAttribute('aria-describedby')!.split(' ');
  expect(ids.map((id) => document.getElementById(id)?.textContent))
    .toEqual(['One visit only', 'Floor and desk', 'Check the floor']);
  expect(fields[1].getAttribute('aria-invalid')).toBeNull();
});

test('only blocking messages interrupt with an alert', () => {
  for (const state of ['default', 'empty', 'pending', 'loading', 'success', 'conflict', 'offline',
    'error', 'denied', 'locked'] as const) {
    document.body.innerHTML = renderToStaticMarkup(h(Status, { state }, 'Check status'));
    const node = document.querySelector('[role]')!;
    expect(node.getAttribute('role')).toBe(['error', 'denied', 'locked'].includes(state) ? 'alert' : 'status');
    expect(node.getAttribute('aria-atomic')).toBe('true');
    expect(node.querySelector('[aria-hidden]')).not.toBeNull();
  }
});

test('one active button handles a click and disabled, busy and aria-disabled controls stay silent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.body);
  const onClick = vi.fn();
  const ref = createRef<HTMLButtonElement>();
  await act(() => root.render(h('form', null,
    h(Action, { ref, onClick }, 'Verify'),
    h(Action, { disabled: true, onClick }, 'Denied'),
    h(Action, { busy: true, onClick }, 'Sending'),
    h(Action, { 'aria-disabled': 'true', onClick }, 'Unavailable'))));
  expect(ref.current?.type).toBe('button');
  for (const button of document.querySelectorAll('button')) button.click();
  expect(onClick).toHaveBeenCalledTimes(1);
  expect(document.querySelectorAll('button:disabled').length).toBe(3);
  expect(document.querySelector('[aria-busy="true"]')?.textContent).toContain('Sending');
  await act(() => root.unmount());
});

test('dismissing a dialog restores the invoking control or a safe destination if the row was removed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.body);
  const onDismiss = vi.fn();
  // jsdom lacks native dialog top-layer behaviour. Browser tests exercise actual keyboard traversal.
  const proto = HTMLDialogElement.prototype;
  const previousShow = Object.getOwnPropertyDescriptor(proto, 'showModal');
  const previousClose = Object.getOwnPropertyDescriptor(proto, 'close');
  proto.showModal = function () { this.open = true; this.querySelector('button')?.focus(); };
  proto.close = function () { this.open = false; };
  const show = (open: boolean, keepInvoker = true) => act(() => root.render(h(PortalShell, {
    title: 'Guests', actions: keepInvoker && h(Action, null, 'Review'),
    children: h(Dialog, { title: 'Arrival', open, onDismiss, children: 'Guest status' }),
  })));
  try {
    await show(false);
    const invoker = document.querySelector('button')!;
    invoker.focus();
    await show(true);
    document.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    await show(false);
    expect(document.activeElement).toBe(invoker);
    await show(true);
    await show(false, false);
    expect(document.activeElement).toBe(document.querySelector('main'));
  } finally {
    await act(() => root.unmount());
    if (previousShow) Object.defineProperty(proto, 'showModal', previousShow);
    else Reflect.deleteProperty(proto, 'showModal');
    if (previousClose) Object.defineProperty(proto, 'close', previousClose);
    else Reflect.deleteProperty(proto, 'close');
  }
});
