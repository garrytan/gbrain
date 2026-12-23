/**
 * Which files of test/postgres-unit-arms.txt may run without their PGLite side.
 *
 * persistence-validation's `unit-postgres-arms` job runs every listed file with
 * DATABASE_URL set, so a testBackends() suite runs on PGLite and on PostgreSQL.
 * The unit and serial lanes already ran the PGLite side. Dropping it here is
 * safe only when no test looks at both engines: a test that compares their
 * answers would keep its name, pass, and compare nothing.
 *
 * So a file qualifies only when its source shows that each test has one engine:
 *   - every testBackends() (or pathologicalArms()) result is only iterated at
 *     module level, by `for (const x of …)` or `describe.each(…)`;
 *   - no module-level collection (`[]`, `{}`, `new Map()`, `new Set()`) is used
 *     inside such a loop, because one engine's results could reach the other;
 *   - it doesn't use the engine-parity harness, which compares inside one test.
 * Anything else keeps both sides. Docs: docs/TESTING.md#postgres-arm-lanes.
 */
import ts from 'typescript';

const ARM_CALLS = new Set(['testBackends', 'pathologicalArms']);
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'Array']);

/** Null when the file's PGLite side may be left to the unit and serial lanes, else why both sides run. */
export function keepsBothSides(source: string, path = 'file.test.ts'): string | null {
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const at = (node: ts.Node) => `line ${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;
  const armNames = new Set<string>();
  const collections = new Set<string>();
  const isArms = (node: ts.Node | undefined): boolean => !!node && (ts.isIdentifier(node) && armNames.has(node.text)
    || ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ARM_CALLS.has(node.expression.text) && node.arguments.length === 0);
  const declarations = new Set<ts.Node>();
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && /(^|\/)(engine-parity\/)?harness(\.ts)?$/.test((statement.moduleSpecifier as ts.StringLiteral).text)
      && /\bparityArms\b/.test(statement.getText(sf))) return 'uses the engine-parity harness';
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer: raw } of statement.declarationList.declarations) {
      let value = raw;
      while (value && (ts.isAsExpression(value) || ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression(value))) value = value.expression;
      if (!value || !ts.isIdentifier(name)) continue;
      if (isArms(value)) {
        armNames.add(name.text);
        declarations.add(name).add(value);
      } else if (ts.isArrayLiteralExpression(value) && !value.elements.length || ts.isObjectLiteralExpression(value) && !value.properties.length
        || ts.isNewExpression(value) && ts.isIdentifier(value.expression) && COLLECTIONS.has(value.expression.text) && !value.arguments?.length) collections.add(name.text);
    }
  }
  let loops = 0;
  let reason: string | null = null;
  const visit = (node: ts.Node, inLoop: boolean): void => {
    if (reason) return;
    if (isArms(node) && !declarations.has(node)) {
      const parent = node.parent;
      const loop = ts.isForOfStatement(parent) && parent.expression === node && parent.parent === sf
        || ts.isCallExpression(parent) && parent.arguments[0] === node && parent.expression.getText(sf) === 'describe.each'
          && ts.isCallExpression(parent.parent) && ts.isExpressionStatement(parent.parent.parent) && parent.parent.parent.parent === sf;
      if (!loop) { reason = `${at(node)} uses the engine list outside a module-level loop`; return; }
      loops++;
    }
    if (inLoop && ts.isIdentifier(node) && collections.has(node.text)) { reason = `${at(node)} uses ${node.text}, which both engines' tests share`; return; }
    const entersLoop = ts.isForOfStatement(node) && isArms(node.expression)
      || ts.isCallExpression(node) && ts.isCallExpression(node.expression) && isArms(node.expression.arguments[0]);
    ts.forEachChild(node, child => visit(child, inLoop || entersLoop));
  };
  visit(sf, false);
  return reason ?? (loops ? null : 'has no testBackends() loop');
}
