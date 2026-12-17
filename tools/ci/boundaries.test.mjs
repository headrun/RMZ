import assert from 'node:assert/strict';
import test from 'node:test';
import { checkBoundaries } from './boundaries.mjs';

const mobile = 'apps/mobile/employee/src/page.tsx';
const web = 'apps/web/portal/app/page.tsx';
const service = 'services/visitors/index.mjs';
const fixture = (path, text) => ({ path, text });
function rejects(path, text, expected) {
  const errors = checkBoundaries([fixture(path, text)]);
  assert.ok(errors.some(error => error.startsWith(`${path}:`) && error.includes(expected)),
    `${path} should reject ${text} with "${expected}", got ${JSON.stringify(errors)}`);
}

test('shared owners, ordinary UI state, web server pages and provider wiring remain valid', () => {
  const files = [
    fixture('packages/contracts/visits/request.ts', `
      import { z } from 'zod';
      export const VisitRequest = z.object({});
      export type VisitRequest = z.infer<typeof VisitRequest>;`),
    fixture('packages/contracts/index.ts', "export { VisitRequest } from './visits/request';"),
    fixture('packages/api-clients/index.ts', "export const getVisit = () => fetch('/visit');"),
    fixture('packages/query-hooks/visits.tsx', `
      import { QueryClientProvider, useQuery } from '@tanstack/react-query';
      export const useVisit = () => useQuery({ queryKey: scopedKey(), queryFn: getVisit });
      export const Provider = () => <QueryClientProvider />;`),
    fixture('packages/query-hooks/index.ts', "export { useVisit } from './visits';"),
    fixture('packages/mobile-design-system/index.tsx', "import { View } from 'react-native'; export default () => <View />;"),
    fixture('packages/web-ui/index.tsx', "import Link from 'next/link'; export default () => <Link />;"),
    fixture('packages/mobile-scanner-nfc-wallet/index.ts', "import 'react-native-vision-camera'; import 'react-native-nfc-manager';"),
    fixture('packages/device-adapters/index.ts', "import 'expo-notifications'; import 'react-native-razorpay';"),
    fixture('packages/mobile-auth-session/index.ts', "import 'expo-secure-store'; import 'expo-sqlite'; import '@react-native-firebase/auth';"),
    fixture(mobile, `
      import { useVisit } from '@rmz/query-hooks'; import QRDisplay from 'react-native-qrcode-svg';
      import 'expo-router'; import '@rmz/mobile-design-system'; import '@rmz/mobile-auth-session';
      function useNow() { return cache.fetch(); } // fetch('url')
      const copy = "import 'axios'"; const other = { fetch: true };
      export const Pass = () => <QRDisplay />;`),
    fixture(web, `
      import type { ZodType } from 'zod'; import { type ZodError } from 'zod';
      import { getVisit } from '@rmz/api-clients';
      import Card from '@rmz/web-ui'; export default async () => <Card />;`),
    fixture(service, "import 'node:https'; import 'firebase-admin'; import 'razorpay'; fetch('https://provider.test');"),
    fixture('packages/connectors/index.ts', "import 'axios';"),
    fixture('apps/web/portal/app/style.css', '.content { display: block; }'),
  ];
  assert.deepEqual(checkBoundaries(files), []);
});

test('direct transports, including aliased globals, require and dynamic import, stay in clients', () => {
  for (const source of [
    "fetch('/visits')", "const send = fetch; send('/visits')", 'globalThis.fetch?.(url)',
    "window['fe' + 'tch'](url)", 'const { fetch: send } = self', 'new XMLHttpRequest()',
    "import { default as request } from 'axios'", "const h = require('node:https')",
    'await import(`undici`)', "export * from 'cross-fetch'", "import 'expo/fetch'",
  ]) rejects(mobile, source, 'packages/api-clients');
  rejects(web, "import('ky')", 'packages/api-clients');
  rejects('packages/query-hooks/request.ts', 'fetch(url)', 'packages/api-clients');
});

test('schema and server-state definitions belong to their shared workspaces', () => {
  rejects(web, "import { z as test } from 'zod/v4'", 'packages/contracts');
  rejects('packages/shared-types/visits.ts', "const z = require('zod')", 'packages/contracts');
  for (const source of [
    "import { useQuery as load } from '@tanstack/react-query'",
    "export * from '@tanstack/query-core'", "import('@tanstack/' + 'react-query')",
    "import Query = require('react-query')", 'client.useMutation(options)', 'queryOptions({})',
    "const opts = { ['queryKey']: ['all'] }", 'const opts = { mutationFn }',
    'const visitQueryOptions = () => ({})', 'function useVisitMutation() {}',
    "client['invalidateQueries']()", 'client.getQueryData(key)',
  ]) rejects(mobile, source, 'packages/query-hooks');
});

test('reports both source locations for repeated domain names and locally copied hooks in either order', () => {
  const files = [
    fixture(mobile, 'const useCheckIn = () => null;'),
    fixture('packages/query-hooks/visit.ts', 'export function useCheckIn() {} function helper() {}'),
    fixture('packages/query-hooks/other.ts', 'export const useCheckIn = () => null; function helper() {}'),
    fixture('packages/contracts/visit.ts', "export const VisitSchema = z.object({}); const a = {operationId: 'checkIn'};"),
    fixture('packages/contracts/other.ts', "export const VisitSchema = z.object({}); const b = {operationId: 'checkIn'};"),
  ];
  for (const order of [files, files.toReversed()]) {
    const errors = checkBoundaries(order);
    assert.equal(errors.length, 4, errors.join('\n'));
    assert.ok(errors.some(error => error.startsWith(mobile) && error.includes('import useCheckIn')));
    for (const key of ['shared operation useCheckIn', 'contract VisitSchema', 'operationId checkIn']) {
      assert.ok(errors.some(error => error.includes(`duplicate ${key}, already defined at packages/`)));
    }
  }
});

test('recognizes aliased Zod definitions without a Schema suffix and ignores unrelated helpers', () => {
  const errors = checkBoundaries([
    fixture('packages/contracts/visit/index.ts', `
      import { z as validator } from 'zod/v4';
      const id = validator.string(); export const Visit = validator.object({id}).strict();
      function parseResponse() {}`),
    fixture('packages/contracts/gate/index.ts', `
      import * as z from 'zod';
      const id = z.string(); export const Visit = z.object({id});
      function parseResponse() {}`),
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /duplicate contract Visit, already defined at packages\/contracts\/visit/);
});

test('native integrations stay in the designated adapters', () => {
  rejects(mobile, "import Camera from 'react-native-vision-camera-barcode-scanner'", 'mobile-scanner-nfc-wallet');
  rejects(mobile, "require('react-native-nfc-manager')", 'mobile-scanner-nfc-wallet');
  rejects(mobile, "export * from 'expo-secure-store'", 'mobile-auth-session');
  rejects(mobile, "import('@react-native-async-storage/async-storage')", 'mobile-auth-session');
  rejects(mobile, "import '@react-native-firebase/messaging'", 'device-adapters');
  rejects(mobile, "import '@react-native-firebase/app'", 'device-adapters');
  rejects(mobile, "import 'firebase-admin'", 'on the server');
  rejects('packages/mobile-design-system/pay.ts', "import 'react-native-razorpay'", 'device-adapters');
  rejects('packages/device-adapters/secrets.ts', "import 'expo-secure-store'", 'mobile-auth-session');
});

test('headless, mobile, web and service code respect platform and app ownership', () => {
  rejects(web, "import * as Native from 'react-native'", 'native dependencies');
  rejects(web, "export * from '@rmz/mobile-design-system/theme'", 'mobile code');
  rejects(service, "await import('expo-router')", 'native dependencies');
  rejects(service, "require('@rmz/query-hooks')", 'packages/api-clients');
  rejects('packages/design-tokens/src/index.ts', "import type { View } from 'react-native'", 'native dependencies');
  rejects('packages/contracts/visits/index.ts', "export * from '../../mobile-design-system/src'", 'mobile code');
  rejects('packages/query-hooks/index.tsx', 'export const view = <div />', 'keep views');
  rejects('packages/shared-types/index.ts', "import 'next/navigation'", 'web views');
  rejects(mobile, "import '@rmz/web-ui'", 'web code');
  rejects(mobile, "import '../../../../services/visitors/client'", 'server code');
  rejects(mobile, "import '../../gate/src/shared'", 'out of the app');
  assert.match(checkBoundaries([fixture(web, "import '@rmz/employee/src/shared'"), fixture(mobile, '')])[0], /out of the app/);
});

test('malformed source fails with a location and does not mask later violations', () => {
  const errors = checkBoundaries([fixture(mobile, 'const a = ;'), fixture(web, '\nfetch(url)')]);
  assert.ok(errors[0].startsWith(`${mobile}:1: cannot check boundaries`));
  assert.ok(errors[1].startsWith(`${web}:2:`));
});

test('backend event storage, connectors and grant authority stay out of client bundles', () => {
  for (const id of ['event-store', 'auth-rbac', 'observability', 'service-runtime', 'platform-runtime',
    'connector-campus', 'connector-commerce', 'connector-messaging']) {
    for (const file of [web, mobile, 'packages/query-hooks/src/index.ts']) {
      rejects(file, "import '@rmz/" + id + "';", 'keep server code');
    }
  }
  assert.deepEqual(checkBoundaries([
    fixture('packages/events/src/index.ts', "import { withScope } from '@rmz/db-core';"),
    fixture('services/notifications/src/index.ts', "import '@rmz/event-store';"),
  ]), []);
  assert.ok(checkBoundaries([fixture('services/payments-and-finance/src/index.ts', ''),
    fixture(web, "import '@rmz/payments-and-finance';")]).some(error => error.includes('keep server code')));
});
