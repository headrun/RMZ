import ts from 'typescript';

const color = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])|(?<![\w-])(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color|device-cmyk)\((?!\s*var\()/gi;
const useTokens = 'Use a shared color from packages/design-tokens instead of a literal palette value.';
const nonColor = /^(?:href|xlinkHref|id|to|url|src|hash|fragment|selector|target|querySelector(?:All)?|matches|closest)$/i;
const hexPrefix = /(?:^|[(,\[]|(?:color|fill|stroke|background|--[\w-]+):|\d(?:px|rem|em|%)?|solid|dashed|dotted)\s*$/i;

// Match CSS named colors only in paint properties or arbitrary color utilities.
// A label, icon or product can legitimately be called "Orange".
const keywords = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue
  blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue
  darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid
  darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink
  deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold
  goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush
  lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink
  lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen
  linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy
  oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip
  peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown
  seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle
  tomato turquoise violet wheat white whitesmoke yellow yellowgreen`.split(/\s+/));
const paint = /(?:colors?|fill|stroke|tint|background)$/i;
const utilityColor = /\b(?:bg|border|text|fill|stroke|ring|outline|shadow|from|via|to|accent|decoration)-\[(?:color:)?([a-z]+)\]/gi;

// Keep offsets intact for multiline declarations. Quoted CSS content and SVG
// paint-server references (url(#abc)) are not color values.
function mask(match) {
  return match.replace(/[^\n\r]/g, ' ');
}

function checkValue(value, offset, property, report, css = false) {
  if (paint.test(property) && keywords.has(value.trim().toLowerCase())) report(offset + value.search(/\S/), useTokens);
  for (const match of value.matchAll(utilityColor)) {
    if (keywords.has(match[1].toLowerCase())) report(offset + match.index, useTokens);
  }
  for (const match of value.matchAll(color)) {
    // Allow prose like "Order #284", selectors and URL fragments in code.
    if (!css && match[0].startsWith('#') && !hexPrefix.test(value.slice(0, match.index))) continue;
    report(offset + match.index, useTokens);
  }
}

function checkCss(text, report) {
  const css = text.replace(/\/\*[\s\S]*?\*\/|url\([^)]*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi, mask);
  for (const match of css.matchAll(/(?:^|[;{}])\s*(?:([\w-]+)\s*:|@apply\s+)([^{};]+)(?=[;}]|$)/gi)) {
    checkValue(match[2], match.index + match[0].length - match[2].length, match[1], report, true);
  }
}

function checkLiteral(node, report) {
  let parent = node.parent;
  while (ts.isJsxExpression(parent) || ts.isConditionalExpression(parent) || ts.isArrayLiteralExpression(parent) ||
    ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent)) parent = parent.parent;
  const name = ts.isCallExpression(parent) ? parent.expression.name ?? parent.expression : parent.name;
  if (nonColor.test(name?.text) || /(?:Id|ID|Href|Url|URL|Selector|Fragment)$/.test(name?.text)) return;
  const value = node.text.replace(/url\([^)]*\)/gi, mask)
    .replace(/-\[[^\]]+\]/g, (utility) => utility.replaceAll('_', ' '));
  checkValue(value, node.getStart() + 1, name?.text, report);
}

const controls = /^(?:Pressable|Button|Touchable(?:Opacity|Highlight|WithoutFeedback|NativeFeedback)|RectButton|BorderlessButton|BaseButton)$/;
const event = /^on(?:Press(?:In|Out)?|LongPress|Tap|Click|HoverIn|HoverOut|Focus|Blur|Begin|Start|Update|End|Finalize)$/;
const nativeModules = new Set(['react-native', 'react-native-web', 'react-native-gesture-handler', 'react-native-reanimated']);

function checkMobile(source, report) {
  const bindings = new Map();
  const handlers = new Set();
  const initializers = new Map();
  const checkedSprings = new Set();
  function checkSpring(config) {
    if (!config || checkedSprings.has(config)) return;
    checkedSprings.add(config);
    if (ts.isIdentifier(config)) return checkSpring(initializers.get(config.text));
    if (ts.isAsExpression(config) || ts.isSatisfiesExpression(config) || ts.isParenthesizedExpression(config)) {
      return checkSpring(config.expression);
    }
    if (!ts.isObjectLiteralExpression(config)) return;
    for (const field of config.properties) {
      if (ts.isSpreadAssignment(field)) checkSpring(field.expression);
      if (ts.isPropertyAssignment(field) && /^(?:stiffness|damping|mass)$/.test(field.name.text) &&
        ts.isNumericLiteral(field.initializer)) {
        report(field.getStart(), 'Use a shared spring preset from the design system instead of local spring constants.');
      }
    }
  }
  function control(node, name) {
    if (controls.test(name)) report(node.getStart(), `Use a shared mobile control (e.g. SpringPressable or SpecularButton) instead of raw ${name}.`);
  }
  function nativeName(node) {
    if (ts.isIdentifier(node)) return bindings.get(node.text);
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node)) return nativeName(node.expression);
    if (ts.isCallExpression(node) && nativeModules.has(node.arguments[0]?.text) &&
      (node.expression.text === 'require' || node.expression.kind === ts.SyntaxKind.ImportKeyword)) return '';
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = nativeName(node.expression);
      const key = (node.name ?? node.argumentExpression)?.text;
      if (base !== undefined && key) return base ? `${base}.${key}` : key;
    }
  }
  function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      initializers.set(node.name.text, node.initializer);
    }
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && nativeModules.has(node.moduleSpecifier?.text) &&
      !node.isTypeOnly && !node.importClause?.isTypeOnly) {
      const clause = node.importClause;
      if (clause?.name) bindings.set(clause.name.text, node.moduleSpecifier.text === 'react-native-reanimated' ? 'Animated' : '');
      const names = clause?.namedBindings;
      if (names && ts.isNamespaceImport(names)) bindings.set(names.name.text, '');
      for (const item of names?.elements ?? node.exportClause?.elements ?? []) {
        if (item.isTypeOnly) continue;
        const name = (item.propertyName ?? item.name).text;
        if (clause) bindings.set(item.name.text, name);
        control(item, name);
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && nativeName(node.initializer) === '') {
      if (ts.isIdentifier(node.name)) bindings.set(node.name.text, '');
      for (const item of ts.isObjectBindingPattern(node.name) ? node.name.elements : []) {
        const name = (item.propertyName ?? item.name).text;
        bindings.set(item.name.text, name);
        control(item, name);
      }
    }
    if (ts.isJsxAttribute(node) && event.test(node.name.text) && node.initializer?.expression) handlers.add(node.initializer.expression);
    if (ts.isPropertyAssignment(node) && event.test(node.name.text)) handlers.add(node.initializer);
    if (ts.isCallExpression(node) && event.test(node.expression.name?.text) && node.arguments.length) handlers.add(node.arguments[0]);
    ts.forEachChild(node, collect);
  }
  collect(source);
  const handlerNames = new Set([...handlers].filter(ts.isIdentifier).map((node) => node.text));
  function visit(node, interactive = false) {
    if (ts.isJsxClosingElement(node)) return;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) control(node, nativeName(node));
    if (ts.isJsxOpeningLikeElement(node)) {
      // Pagination is a concrete signal of unbounded data. A fixed set of
      // options or a ScrollView does not establish a large-list workflow.
      if (/^(?:Animated\.)?FlatList$/.test(nativeName(node.tagName)) &&
        node.attributes.properties.some((attr) => /^(?:onEndReached|onStartReached)$/.test(attr.name?.text))) {
        report(node.getStart(), 'Use FlashList from @shopify/flash-list for paginated lists.');
      }
    }
    if (ts.isCallExpression(node)) {
      const name = nativeName(node.expression);
      if (/^(?:withSpring|Animated\.spring)$/.test(name)) checkSpring(node.arguments[1]);
      if (interactive && /^(?:withTiming|Animated\.timing)$/.test(name)) {
        report(node.getStart(), 'Use shared springs for interactive motion instead of timing animations.');
      }
    }
    if (handlers.has(node) || ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) &&
      handlerNames.has(node.name?.text))) interactive = true;
    ts.forEachChild(node, (child) => visit(child, interactive));
  }
  visit(source);
}

export function checkPresentation(files) {
  const errors = new Set();
  for (const { path, text } of files) {
    if (!/^(?:apps\/(?:web|mobile)|packages)\//.test(path) || path.startsWith('packages/design-tokens/')) continue;
    const report = (offset, message) => errors.add(`${path}:${text.slice(0, offset).split('\n').length}: ${message}`);
    if (/\.css$/i.test(path)) {
      checkCss(text, report);
    } else if (/\.[cm]?[jt]sx?$/i.test(path)) {
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      function visit(node) {
        if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) checkLiteral(node, report);
        ts.forEachChild(node, visit);
      }
      visit(source);
      if (path.startsWith('apps/mobile/')) checkMobile(source, report);
    }
  }
  return [...errors].sort(new Intl.Collator('en', { numeric: true }).compare);
}
