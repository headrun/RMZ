import { posix } from 'node:path';
import ts from 'typescript';

// Owners are workspace paths, so a relative import and a package import have
// the same boundary. Backend connectors legitimately use their own transports.
const contracts = 'packages/contracts';
const clients = 'packages/api-clients';
const queries = 'packages/query-hooks';
const adapters = {
  'packages/mobile-auth-session': [
    'expo-secure-store', 'expo-auth-session', 'expo-local-authentication', 'expo-apple-authentication',
    'expo-sqlite', 'react-native-keychain', 'react-native-mmkv', 'react-native-encrypted-storage',
    'react-native-biometrics', '@react-native-async-storage/async-storage', '@react-native-firebase/auth',
    '@react-native-google-signin/google-signin',
  ],
  'packages/mobile-scanner-nfc-wallet': [
    'expo-camera', 'expo-barcode-scanner', 'expo-wallet', 'react-native-vision-camera',
    'react-native-camera', 'react-native-nfc', 'react-native-passkit', 'react-native-wallet',
    'react-native-google-wallet', 'react-native-apple-wallet', 'react-native-barcode-scanner',
  ],
  'packages/device-adapters': [
    'expo-notifications', 'expo-location', 'expo-permissions', 'expo-sensors', 'react-native-razorpay',
    'react-native-permissions', 'react-native-maps', 'react-native-push-notification', '@rnmapbox/maps',
    '@react-native-firebase', '@notifee/react-native', '@sentry/react-native', '@stripe/stripe-react-native',
  ],
};
const native = /(?:^|[-/@])react-native(?:[-/]|$)|^(?:@?expo|@react-navigation|nativewind|@shopify\/flash-list)(?:[-/]|$)/;
const http = /^(?:axios|ky|got|undici|superagent|ofetch|cross-fetch|node-fetch|isomorphic-fetch|graphql-request|openapi-fetch|expo\/fetch|(?:node:)?https?)(?:\/|$)/;
const queryLibrary = /^(?:@tanstack\/(?:react-query|query-core)|react-query)(?:\/|$)/;
const queryApi = /^(?:use(?:Suspense)?(?:Infinite)?(?:Query|Queries|Mutation)|useQueryClient|queryOptions|infiniteQueryOptions|mutationOptions|QueryClient)$/;
const queryMethods = /^(?:(?:fetch|prefetch)(?:Infinite)?Query|(?:get|set|ensure)(?:Query|Queries)Data|(?:cancel|invalidate|refetch|remove|reset)Queries)$/;
const queryFactory = /^(?:use[A-Z]\w*(?:Query|Queries|Mutation)|\w+(?:QueryOptions|MutationOptions|QueryKeys?|MutationKeys?))$/;
const rawOption = /^(?:queryKey|mutationKey|queryFn|mutationFn)$/;
const transport = /^(?:fetch|XMLHttpRequest|WebSocket|EventSource)$/;
const globalObject = /^(?:globalThis|window|global|self)$/;

function workspace(path) {
  return path.match(/^(packages\/[^/]+|apps\/(?:mobile|web)\/[^/]+|services)(?:\/|$)/)?.[1];
}

function platform(owner) {
  if (/^(apps\/mobile\/|packages\/(mobile-|device-adapters$))/.test(owner)) return 'mobile';
  if (owner.startsWith('apps/web/') || owner === 'packages/web-ui') return 'web';
  if (['services', 'packages/connectors', 'packages/db-core', 'packages/events',
    'packages/auth-rbac', 'packages/service-runtime', 'packages/platform-runtime', 'packages/observability'].includes(owner)) return 'server';
  return 'shared';
}

function importViolation(spec, owner, path, appNames, typeOnly) {
  const from = platform(owner);
  const target = appNames.get(spec.split('/').slice(0, 2).join('/')) ?? workspace(
    spec.startsWith('.') ? posix.join(posix.dirname(path), spec) : spec.replace(/^@rmz\//, 'packages/'),
  );
  if (target && target !== owner) {
    if (target.startsWith('apps/')) return 'move shared code out of the app into packages/';
    if (target === queries && from === 'server') return `use ${clients} directly in services`;
    const to = platform(target);
    if (to !== 'shared' && to !== from) return `keep ${to} code in ${to} workspaces`;
  }
  // More specific owners (Firebase auth) precede broader SDK families.
  for (const [adapter, modules] of Object.entries(adapters)) {
    if (!modules.some(name => spec === name || spec.startsWith(name + '/') || spec.startsWith(name + '-'))) continue;
    if (owner !== adapter) return `access this SDK through ${adapter}`;
    break;
  }
  if (from !== 'mobile' && native.test(spec)) return 'keep native dependencies in mobile workspaces';
  if (from !== 'web' && /^(?:next|react-dom)(?:\/|$)/.test(spec)) return 'keep web views in web workspaces';
  if (typeOnly) return;
  if (from !== 'server' && /^(?:firebase-admin|razorpay)(?:\/|$)/.test(spec)) return 'keep privileged SDKs on the server';
  if (owner !== queries && queryLibrary.test(spec)) return `use shared operations from ${queries}`;
  if (from !== 'server' && owner !== contracts && /^zod(?:\/|$)/.test(spec)) return `define schemas in ${contracts}`;
  if (from !== 'server' && owner !== clients && http.test(spec)) return `use the transport in ${clients}`;
}

function literal(node) {
  if (!node) return;
  node = ts.skipOuterExpressions(node);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isComputedPropertyName(node) || ts.isParenthesizedExpression(node)) return literal(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(node.left);
    const right = literal(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
}

function moduleSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return literal(node.moduleSpecifier);
  if (ts.isExternalModuleReference(node)) return literal(node.expression);
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return literal(node.argument.literal);
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return literal(node.arguments[0]);
}

function property(name) {
  return name && ts.isIdentifier(name) ? name.text : literal(name);
}

// Inspect references, not just calls: const send = fetch and
// const { fetch: send } = window also claim transport ownership.
function globalTransport(node) {
  if (ts.isIdentifier(node) && transport.test(node.text) && ts.isExpressionNode(node) &&
      !ts.isTypeQueryNode(node.parent) && node.parent.name !== node) return node.text;
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const name = property(node.name ?? node.argumentExpression);
    if (globalObject.test(ts.skipOuterExpressions(node.expression).text) && transport.test(name)) return name;
  }
  if (ts.isBindingElement(node) && globalObject.test(node.parent.parent.initializer?.text)) {
    const name = property(node.propertyName ?? node.name);
    if (transport.test(name)) return name;
  }
}

function topLevelDefinitions(source) {
  return source.statements.flatMap(statement => {
    if (ts.isFunctionDeclaration(statement) && statement.body) return [statement];
    if (ts.isVariableStatement(statement)) return [...statement.declarationList.declarations];
    return [];
  }).filter(node => node.name && ts.isIdentifier(node.name));
}

// Zod schemas can be named Visit rather than VisitSchema. Track the imported
// binding through chains such as validator.object(...).strict().
function zodBindings(source) {
  const names = new Set();
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !/^zod(?:\/|$)/.test(node.moduleSpecifier.text)) continue;
    const clause = node.importClause;
    if (clause?.name) names.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) names.add(bindings.name.text);
    for (const binding of bindings?.elements ?? []) names.add(binding.name.text);
  }
  return names;
}

function schema(node, bindings) {
  if (!ts.isVariableDeclaration(node)) return false;
  if (/^(?:\w+Schema|[A-Z]\w+(?:Request|Response|Payload|Event))$/.test(node.name.text)) return true;
  if (!node.parent.parent.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return false;
  let root = node.initializer;
  while (root && (ts.isCallExpression(root) || ts.isPropertyAccessExpression(root))) root = root.expression;
  return root && bindings.has(root.text);
}

export function checkBoundaries(files) {
  const problems = [];
  // Package names can differ from their owning directory. Treat all these
  // backend entry points and their subpaths as server-only, including types.
  const appNames = new Map([
    ['@rmz/event-store', 'packages/events'],
    ...['campus', 'commerce', 'messaging'].map(group => ['@rmz/connector-' + group, 'packages/connectors']),
  ]);
  for (const { path } of files) {
    const service = path.match(/^services\/([^/]+)\//)?.[1];
    if (service) appNames.set('@rmz/' + service, 'services');
    const owner = workspace(path);
    if (owner?.startsWith('apps/')) appNames.set(`@rmz/${posix.basename(owner)}`, owner);
  }
  const definitions = new Map();
  const localHooks = [];
  for (const { path, text } of files) {
    const owner = workspace(path);
    if (!owner || !/\.[cm]?[jt]sx?$/i.test(path)) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const at = pos => `${path}:${source.getLineAndCharacterOfPosition(pos).line + 1}`;
    const error = source.parseDiagnostics[0];
    if (error) {
      problems.push(`${at(error.start)}: cannot check boundaries: ${ts.flattenDiagnosticMessageText(error.messageText, ' ')}`);
      continue;
    }
    const from = platform(owner);
    const report = (node, problem) => problems.push(`${at(node.getStart())}: ${problem}`);
    function register(node, key) {
      const first = definitions.get(key);
      if (first) report(node, `duplicate ${key}, already defined at ${first}`);
      else definitions.set(key, at(node.getStart()));
    }
    const bindings = owner === contracts && zodBindings(source);
    for (const node of topLevelDefinitions(source)) {
      const name = node.name.text;
      const hook = /^use[A-Z]/.test(name);
      if (bindings && schema(node, bindings)) {
        register(node, `contract ${name}`);
      }
      if (owner === queries && (hook || queryFactory.test(name))) register(node, `shared operation ${name}`);
      if (owner !== queries && from !== 'server') {
        if (queryFactory.test(name)) report(node, `define ${name} in ${queries}`);
        else if (hook) localHooks.push({ name, location: at(node.getStart()) });
      }
    }
    function visit(node) {
      const spec = moduleSpecifier(node);
      if (spec) {
        const clause = node.importClause;
        const names = clause?.namedBindings?.elements ?? node.exportClause?.elements;
        const typeOnly = node.isTypeOnly || clause?.isTypeOnly || ts.isImportTypeNode(node) ||
          (!clause?.name && names?.length && names.every(name => name.isTypeOnly));
        const reason = importViolation(spec, owner, path, appNames, typeOnly);
        if (reason) report(node, `${spec}: ${reason}`);
      }
      if (from !== 'server' && owner !== clients) {
        const name = globalTransport(node);
        if (name) report(node, `use ${clients} instead of direct ${name}`);
      }
      if (owner !== queries && from !== 'server') {
        if (ts.isObjectLiteralElementLike(node) && rawOption.test(property(node.name))) {
          report(node, `define query and mutation options in ${queries}`);
        }
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          const callee = ts.skipOuterExpressions(node.expression);
          const name = property(callee.name ?? callee.argumentExpression ?? callee);
          if (queryApi.test(name) || queryMethods.test(name)) report(node, `use shared operations from ${queries}`);
        }
      }
      if (owner === contracts && ts.isPropertyAssignment(node) && property(node.name) === 'operationId') {
        const id = literal(node.initializer);
        if (id) register(node, `operationId ${id}`);
      }
      if (from === 'shared' && ts.isJsxOpeningLikeElement(node) &&
          !(owner === queries && /(?:Provider|HydrationBoundary)$/.test(node.tagName.getText()))) {
        report(node, 'keep views in apps, packages/mobile-design-system or packages/web-ui');
        return;
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  for (const { name, location } of localHooks) {
    const first = definitions.get(`shared operation ${name}`);
    if (first) problems.push(`${location}: import ${name} from ${queries}, already defined at ${first}`);
  }
  return problems;
}
