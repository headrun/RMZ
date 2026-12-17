import ts from 'typescript';

// Keep schema expressions intact. Remove operation examples and private constants
// referenced exclusively by those examples, including transitive object spreads.
export function runtimeContract(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const constants = new Map();
  const roots = [];
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const
        && !statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      const [declaration] = statement.declarationList.declarations;
      if (!ts.isIdentifier(declaration.name) || statement.declarationList.declarations.length !== 1) {
        throw new Error('Review contract declaration before packaging');
      }
      constants.set(declaration.name.text, statement);
    } else roots.push(statement);
  }
  const examples = new Set();
  const runtime = new Set();
  function visit(node, used) {
    if (ts.isPropertyAssignment(node) && node.name.text === 'example') {
      const fields = new Set(node.parent.properties.map(prop => prop.name?.text));
      if (!['method', 'permission', 'path', 'input', 'output'].every(key => fields.has(key))) {
        throw new Error('Unexpected example outside an operation');
      }
      examples.add(node);
      return;
    }
    if (ts.isIdentifier(node) && constants.has(node.text)) {
      if ((ts.isPropertyAssignment(node.parent) || ts.isPropertyAccessExpression(node.parent))
          && node.parent.name === node) return;
      if (!used.has(node.text)) {
        used.add(node.text);
        visit(constants.get(node.text), used);
      }
    }
    ts.forEachChild(node, child => visit(child, used));
  }
  for (const root of roots) visit(root, runtime);
  if (!examples.size) throw new Error('No operation examples found in ' + path);
  const docs = new Set();
  for (const example of examples) visit(example.initializer, docs);
  const remove = new Set(examples);
  for (const name of docs) if (!runtime.has(name)) remove.add(constants.get(name));
  const transformed = ts.transform(source, [context => {
    const omit = node => remove.has(node) ? undefined : ts.visitEachChild(node, omit, context);
    return omit;
  }]);
  try {
    return ts.createPrinter({ removeComments: true }).printFile(transformed.transformed[0]);
  } finally {
    transformed.dispose();
  }
}
