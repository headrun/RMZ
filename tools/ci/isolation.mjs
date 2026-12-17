import { posix } from 'node:path';
import ts from 'typescript';
import { runRequiredSuite } from './required-suite.mjs';

const queryRoot = 'packages/query-hooks/';
const keyFile = queryRoot + 'src/scopedKey.ts';
const sessionRoot = 'packages/mobile-auth-session/';
const sessionEntry = sessionRoot + 'src/index.ts';
const dimensions = ['principal', 'tenant', 'campus', 'role', 'resource'];
const directKey = /^(?:getQueryData|getQueryState|setQueryData|(?:get|set)(?:Query|Mutation)Defaults)$/;
const sessionName = /(?:principal|tenant|operator|account|session|identity|auth|shift|user|token|role|resource)(?:s|Store|Cache|State|Map|Data|Client)?$/i;
const operationApp = path => path.match(/^apps\/mobile\/(?!employee\/)[^/]+(?=\/)/)?.[0];

function requirements(files) {
  const apps = new Set(files.map(({ path }) => operationApp(path)).filter(Boolean));
  return {
    apps,
    queries: files.some(({ path }) => path.startsWith(queryRoot)),
    sessions: apps.size > 0 || files.some(({ path }) => path.startsWith(sessionRoot)),
  };
}

export async function runIsolationContracts(root, files) {
  const { queries, sessions } = requirements(files);
  const contracts = [];
  if (queries) contracts.push([queryRoot + 'tests/isolation.test.ts',
    'switch each of principal, tenant, campus, role and resource, including late responses']);
  if (sessions) contracts.push([sessionRoot + 'tests/handover.test.ts',
    'check immediate lock, asynchronous cleanup, stale callbacks and opaque scoped recovery after restart']);
  for (const [file, purpose] of contracts) {
    await runRequiredSuite(root, file, purpose);
  }
}

const has = (node, kind) => node.modifiers?.some(modifier => modifier.kind === kind);
const exported = node => has(node, ts.SyntaxKind.ExportKeyword);
const unwrap = node => node && ts.skipOuterExpressions(node);

function property(node) {
  if (!node) return;
  if (ts.isComputedPropertyName(node)) return property(node.expression);
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
}

function localSource(path, specifier) {
  if (specifier?.startsWith('.')) {
    return posix.join(posix.dirname(path), specifier).replace(/\.[jt]s$/, '') + '.ts';
  }
  return specifier;
}

function imports(source) {
  const names = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const spec of bindings.elements) {
      if (!spec.isTypeOnly) names.set(spec.name.text, {
        name: (spec.propertyName ?? spec.name).text,
        from: localSource(source.fileName, statement.moduleSpecifier.text),
      });
    }
  }
  return names;
}

// Keep the prefix directly inspectable. Domain-specific filters may follow it.
function isScopedFactory(node) {
  if (!ts.isFunctionDeclaration(node) || !exported(node) || node.body?.statements.length !== 1) return false;
  const [scope, operation] = node.parameters;
  const [statement] = node.body.statements;
  if (!scope || !operation || !ts.isReturnStatement(statement)) return false;
  const key = unwrap(statement.expression);
  if (!key || !ts.isArrayLiteralExpression(key)) return false;
  const action = key.elements[dimensions.length];
  return action && ts.isIdentifier(action) && action.text === operation.name.text &&
    dimensions.every((field, index) => {
      const part = key.elements[index];
      return ts.isPropertyAccessExpression(part) && !part.questionDotToken &&
        ts.isIdentifier(part.expression) && part.expression.text === scope.name.text && part.name.text === field;
    });
}

function callsHook(layout, names) {
  const root = layout.statements.find(statement => ts.isFunctionDeclaration(statement) &&
    exported(statement) && has(statement, ts.SyntaxKind.DefaultKeyword));
  // A nested helper, condition, event handler or discarded hook result does not
  // establish a session at the root. The contract suite covers lock semantics.
  const statements = root?.body?.statements ?? [];
  for (const [index, statement] of statements.entries()) {
    if (!ts.isVariableStatement(statement) && !ts.isExpressionStatement(statement)) break;
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const call = unwrap(declaration.initializer);
      if (!call || !ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
      const binding = names.get(call.expression.text);
      if (binding?.name !== 'useShiftSession' || binding.from !== '@rmz/mobile-auth-session') continue;
      const bound = ts.isIdentifier(declaration.name) ? [declaration.name.text] :
        declaration.name.elements.map(element => element.name?.text);
      const used = node => (ts.isIdentifier(node) && ts.isExpressionNode(node) &&
        node.parent.name !== node && bound.includes(node.text)) || ts.forEachChild(node, used);
      if (statements.slice(index + 1).some(used)) return true;
    }
  }
  return false;
}

function isSingleton(node, names, owner) {
  if (ts.findAncestor(node, ts.isFunctionLike)) return false;
  if (ts.isVariableDeclaration(node)) {
    const value = unwrap(node.initializer);
    return sessionName.test(node.name.text) && value &&
      (ts.isArrayLiteralExpression(value) || ts.isObjectLiteralExpression(value));
  }
  const target = node.expression.name ?? node.expression;
  const name = names.get(target.text)?.name ?? target.text;
  if (/^(?:QueryClient|QueryCache|MutationCache|createQueryClient)$/.test(name) ||
      (ts.isNewExpression(node) && sessionName.test(name))) return true;
  const variable = ts.findAncestor(node, ts.isVariableDeclaration);
  if (ts.isNewExpression(node) && /^(?:Weak)?(?:Map|Set)$/.test(name)) {
    const targetName = variable?.name.text ?? node.parent.left?.name?.text;
    return sessionName.test(targetName) || /Cache$/.test(targetName) || (owner && /^cache$/i.test(targetName));
  }
  if (!variable) return false;
  const zustand = names.get(target.text)?.from?.startsWith('zustand');
  if (!((zustand && /^(?:create|createStore|createWithEqualityFn)$/.test(name)) || /^create\w*Store$/.test(name))) return false;
  if (owner || sessionName.test(name) || sessionName.test(variable.name.text)) return true;
  const personal = child => (ts.isObjectLiteralElementLike(child) &&
    /^(?:principal|tenant|campus|role|resource|operator|user|account|session|accessToken|refreshToken)(?:Id)?$/.test(property(child.name))) ||
    ts.forEachChild(child, personal);
  return ts.forEachChild(node, personal);
}

export function checkIsolation(files) {
  const errors = [];
  const { queries, sessions, apps } = requirements(files);
  const hooks = [];
  let factory = false;
  let hookExport;
  for (const { path, text } of files) {
    if (!/^(?:apps\/(?:web|mobile)\/|packages\/)/.test(path)) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const names = imports(source);
    const app = operationApp(path);
    const query = path.startsWith(queryRoot);
    const session = path.startsWith(sessionRoot);
    const report = (node, problem) => errors.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${problem}`);
    if (app && /^\/(?:src\/)?app\/_layout(?:\.(?:ios|android|native|web))?\.[jt]sx?$/.test(path.slice(app.length))) {
      if (/^\/(?:src\/)?app\/_layout\.[jt]sx?$/.test(path.slice(app.length))) apps.delete(app);
      if (!callsHook(source, names)) report(source, 'bind useShiftSession() from @rmz/mobile-auth-session directly in the default root layout function');
    }

    function requireKey(node, expression) {
      const call = unwrap(expression);
      if (call && ts.isCallExpression(call) && ts.isIdentifier(call.expression)) {
        const binding = names.get(call.expression.text);
        if (binding?.name === 'scopedKey' && binding.from === keyFile && call.arguments.length >= 2 &&
            ts.isIdentifier(call.arguments[0]) && call.arguments[0].text !== 'undefined') return;
      }
      report(node, `use scopedKey(scope, operation, ...) imported directly from ${keyFile}`);
    }

    function visit(node) {
      if (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node) || ts.isMethodDeclaration(node)) {
        const name = property(node.name);
        if (name === 'scopedKey') {
          if (path === keyFile && !factory && isScopedFactory(node)) factory = true;
          else report(node, `define one exported scopedKey in ${keyFile} returning [${dimensions.map(k => 'scope.' + k).join(', ')}, operation, ...]`);
        }
        if (name === 'useShiftSession') {
          const declaration = ts.isVariableDeclaration(node) ? node.parent.parent : node;
          if (!session || !exported(declaration) || !ts.isSourceFile(declaration.parent) ||
              !(node.body || (node.initializer && ts.isFunctionLike(node.initializer)))) {
            report(node, `define useShiftSession once in ${sessionRoot} and import it elsewhere`);
          } else {
            hooks.push(path);
            if (path === sessionEntry) hookExport = path;
          }
        }
      }
      if (path === sessionEntry && ts.isExportDeclaration(node) && !node.isTypeOnly &&
          node.exportClause && ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.some(e => !e.isTypeOnly && !e.propertyName && e.name.text === 'useShiftSession')) {
        hookExport = localSource(path, node.moduleSpecifier?.text);
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isVariableDeclaration(node)) {
        if ((query || session || path.startsWith('apps/') || /^packages\/(?:mobile-|web-ui\/)/.test(path)) &&
            isSingleton(node, names, query || session)) {
          report(node, 'create query clients and session stores per session, never at module scope');
        }
        if (query && ts.isCallExpression(node)) {
          const method = property(node.expression.name ?? node.expression.argumentExpression);
          if (directKey.test(method)) requireKey(node, node.arguments[0]);
          if (/^(get|set)QueriesData$/.test(method)) {
            const filter = unwrap(node.arguments[0]);
            if (!filter?.properties?.some(p => property(p.name) === 'queryKey')) report(node, 'scope bulk cache access with a queryKey filter');
          }
        }
      }
      if (query && ts.isBinaryExpression(node) && ts.isAssignmentExpression(node, false) &&
          /^(?:queryKey|mutationKey|queryHash|queryKeyHashFn)$/.test(property(node.left.name ?? node.left.argumentExpression))) {
        report(node, 'declare the scoped key in the options object, never overwrite it');
      }
      if (query && ts.isObjectLiteralElementLike(node) && ts.isObjectLiteralExpression(node.parent)) {
        const name = property(node.name);
        if (name === 'queryKey' || name === 'mutationKey') {
          requireKey(node, node.initializer);
          if (node.parent.properties.some(p => ts.isSpreadAssignment(p) && p.pos > node.pos)) {
            report(node, 'put the scoped key after all option spreads');
          }
        }
        if (name === 'queryKeyHashFn' || name === 'queryHash') report(node, 'keep the full scoped key for hashing');
        if (name === 'queryFn' || name === 'mutationFn') {
          const required = name === 'queryFn' ? 'queryKey' : 'mutationKey';
          if (!node.parent.properties.some(p => property(p.name) === required)) report(node, `include a scoped ${required} with ${name}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  if (queries && !factory) errors.push(`${keyFile}: export the shared scopedKey factory for ${dimensions.join(', ')} and operation`);
  for (const app of apps) errors.push(`${app}: add app/_layout.tsx or src/app/_layout.tsx with useShiftSession()`);
  if (sessions && (hooks.length !== 1 || hooks[0] !== hookExport)) {
    errors.push(`${sessionEntry}: export exactly one useShiftSession implementation for every operations app`);
  }
  return errors;
}
