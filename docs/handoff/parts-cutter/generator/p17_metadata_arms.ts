#!/usr/bin/env bun
/** Print the materialized tree's current PostgreSQL unit-arm inventory as JSON.
 *
 * Usage: bun p17_metadata_arms.ts <materialized-tree>
 *
 * The scanner is imported from the tree under inspection, after setting its
 * documented root seam. ALLOWLIST is deliberately read from that exact guard
 * source: allowlisted arms must not be added to postgres-unit-arms.txt, since
 * the guard correctly treats an allowlist entry that is also laned as stale.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const tree = process.argv[2];
if (!tree || process.argv.length !== 3) {
  console.error('usage: bun p17_metadata_arms.ts <materialized-tree>');
  process.exit(2);
}

const root = resolve(tree);
const scannerPath = resolve(root, 'scripts', 'check-postgres-lane-coverage.ts');
if (!(await Bun.file(scannerPath).exists())) {
  console.error(`${root}: missing scripts/check-postgres-lane-coverage.ts`);
  process.exit(1);
}
const requireFromTree = createRequire(scannerPath);
const ts = requireFromTree('typescript') as typeof import('typescript');

function guardAllowlist(path: string): Set<string> {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declarations: ts.VariableDeclaration[] = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === 'ALLOWLIST') declarations.push(declaration);
    }
  }
  if (declarations.length !== 1 || !declarations[0].initializer || !ts.isObjectLiteralExpression(declarations[0].initializer)) {
    throw new Error(`${path}: expected exactly one literal ALLOWLIST object`);
  }
  const entries = declarations[0].initializer.properties;
  const allowlisted = new Set<string>();
  for (const entry of entries) {
    if (!ts.isPropertyAssignment(entry) || !ts.isStringLiteral(entry.name) || !ts.isStringLiteral(entry.initializer)) {
      throw new Error(`${path}: ALLOWLIST must contain only string-literal path/reason entries`);
    }
    if (allowlisted.has(entry.name.text)) throw new Error(`${path}: duplicate ALLOWLIST entry ${entry.name.text}`);
    allowlisted.add(entry.name.text);
  }
  return allowlisted;
}

process.env.GBRAIN_GUARD_ROOT = root;
const scanner = await import(scannerPath) as {
  armedFiles(): Map<string, { line: number; what: string }>;
  postgresLanes(): Map<string, string>;
};
const armed = scanner.armedFiles();
const lanes = scanner.postgresLanes();
const allowlisted = guardAllowlist(scannerPath);
const files = [...armed.keys()].filter(file => !allowlisted.has(file)).sort();
// Calling postgresLanes() is deliberate: this runs the cut's lane reader too,
// while ALLOWLIST filtering keeps the generated unit list guard-valid.
console.log(JSON.stringify({ files, armed: armed.size, allowlisted: allowlisted.size,
  alreadyLaned: files.filter(file => lanes.has(file)).length }));
