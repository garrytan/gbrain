#!/usr/bin/env bun
/**
 * Guard against hardcoded 2026-/2027- calendar literals on expiry/cutoff fields
 * in test/ when not paired with an injected fixed clock in an enclosing scope or
 * an explicit `expiry-clock-ok: <reason>` annotation.
 *
 * Hardcoded near-future expiry dates silently invert or expire against live
 * Date.now() / SQL NOW(). Prefer relative offsets (`Date.now() + ...`) or an
 * injected fixed clock (`now: () => new Date(...)`).
 *
 * Seam: GBRAIN_GUARD_ROOT (fixture tree root).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { shownLine } from './lib/check-shown.ts';

const ROOT = process.env.GBRAIN_GUARD_ROOT ?? join(import.meta.dir, '..');
const EXPIRY_FIELDS = new Set(['expiresAt', 'expires_at', 'undoable_until', 'valid_until']);
const PREFILTER_FIELD_RE = /\b(?:expiresAt|expires_at|undoable_until|valid_until)\b/;
const HARDCODED_DATE_RE = /^202[67]-\d{2}-\d{2}/;
const PREFILTER_DATE_RE = /202[67]-\d{2}-\d{2}/;
const ALLOW_RE = /\bexpiry-clock-ok:\s*\S+/;
const SKIP_DIRS = new Set(['node_modules', 'guards']);
const TEST_BLOCK_RE = /^(?:describe|test|it)(?:\.(?:only|skip|todo|each|if|skipIf|serial|concurrent))*$/;

export interface ExpiryClockViolation {
  file: string;
  line: number;
  field: string;
  literal: string;
}

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(entry)) out.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx|mts)$/.test(entry) && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function propName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  return null;
}

function isExpectRoot(expr: ts.Expression): boolean {
  let cur: ts.Expression = expr;
  while (true) {
    if (ts.isIdentifier(cur)) return cur.text === 'expect';
    if (ts.isPropertyAccessExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (ts.isCallExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    return false;
  }
}

/**
 * True when `node` sits inside the expected-value arguments of a matcher call
 * such as `expect(actual).toMatchObject({ valid_until: '2026-04-01' })` or
 * `expect.objectContaining({ valid_until: '2026-04-01' })`, NOT inside the
 * subject `expect(fn({ expiresAt: '2027-01-01' }))`.
 */
function isInsideExpectedAssertion(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node; cur?.parent; cur = cur.parent) {
    const parent = cur.parent;
    if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
      const inArgs = parent.arguments.some(arg => cur!.pos >= arg.pos && cur!.end <= arg.end);
      if (inArgs && isExpectRoot(parent.expression.expression)) return true;
    }
  }
  return false;
}

function enclosingStatementLine(sf: ts.SourceFile, node: ts.Node): number | null {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isStatement(cur)) {
      return sf.getLineAndCharacterOfPosition(cur.getStart(sf)).line + 1;
    }
  }
  return null;
}

function hasInlineAllow(lines: string[], lineOneBased: number, stmtLine: number | null): boolean {
  const candidates = [lineOneBased, lineOneBased - 1];
  if (stmtLine !== null) candidates.push(stmtLine, stmtLine - 1);
  return candidates.some(n => ALLOW_RE.test(lines[n - 1] ?? ''));
}

/** Extract hardcoded 2026-/2027- date string literals from a property initializer expression. */
function extractHardcodedDateLiterals(expr: ts.Expression): ts.StringLiteralLike[] {
  if (ts.isStringLiteralLike(expr)) {
    return HARDCODED_DATE_RE.test(expr.text) ? [expr] : [];
  }
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isTypeAssertionExpression(expr) || ts.isNonNullExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return extractHardcodedDateLiterals(expr.expression);
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
      return [...extractHardcodedDateLiterals(expr.left), ...extractHardcodedDateLiterals(expr.right)];
    }
    return [];
  }
  if (ts.isConditionalExpression(expr)) {
    return [...extractHardcodedDateLiterals(expr.whenTrue), ...extractHardcodedDateLiterals(expr.whenFalse)];
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return extractHardcodedDateLiterals(expr.expression);
  }
  if (ts.isCallExpression(expr) || ts.isNewExpression(expr)) {
    const out: ts.StringLiteralLike[] = ts.isCallExpression(expr)
      ? extractHardcodedDateLiterals(expr.expression)
      : [];
    const args = expr.arguments ?? [];
    for (const arg of args) out.push(...extractHardcodedDateLiterals(arg));
    return out;
  }
  return [];
}

function containsLiveDateNow(node: ts.Node): boolean {
  let live = false;
  const scan = (n: ts.Node) => {
    if (live) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
      && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'Date' && n.expression.name.text === 'now') {
      live = true;
      return;
    }
    ts.forEachChild(n, scan);
  };
  scan(node);
  return live;
}

function isFixedDateExpr(e: ts.Expression): boolean {
  if (ts.isStringLiteralLike(e)) return /^\d{4}-\d{2}-\d{2}/.test(e.text);
  if (ts.isIdentifier(e)) return /^(?:fixedNow|FIXED_NOW|FIXED_NOW_MS|BASE_NOW|fixedTsSec|clockNow|fixedClock)$/i.test(e.text);
  if (ts.isNewExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'Date') {
    return (e.arguments?.length ?? 0) > 0 && e.arguments!.every(a => !containsLiveDateNow(a) && !ts.isNumericLiteral(a));
  }
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)
    && ts.isIdentifier(e.expression.expression) && e.expression.expression.text === 'Date'
    && (e.expression.name.text === 'parse' || e.expression.name.text === 'UTC')) {
    return true;
  }
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) {
    if (ts.isBlock(e.body)) {
      return e.body.statements.some(s => ts.isReturnStatement(s) && !!s.expression && isFixedDateExpr(s.expression));
    }
    return isFixedDateExpr(e.body);
  }
  return false;
}

const TEARDOWN_HOOK_RE = /^(afterEach|afterAll)$/;

function isBareNewDate(e: ts.Expression): boolean {
  return ts.isNewExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'Date' && (e.arguments?.length ?? 0) === 0;
}

function isTestRegistrationCall(node: ts.Node, sf: ts.SourceFile): boolean {
  if (!ts.isCallExpression(node)) return false;
  let callee: ts.Expression = node.expression;
  while (ts.isCallExpression(callee)) callee = callee.expression;
  const text = callee.getText(sf);
  return TEST_BLOCK_RE.test(text) || TEARDOWN_HOOK_RE.test(text);
}

/**
 * Whether a single statement establishes an injected deterministic clock
 * (ignoring nested describe/test/it and afterEach/afterAll bodies so a clock or
 * cleanup hook in one test never exempts a sibling test).
 */
function statementEstablishesInjectedClock(stmt: ts.Statement, sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (isTestRegistrationCall(node, sf)) return;
    if (ts.isCallExpression(node)) {
      const text = node.expression.getText(sf);
      if (/(^|\.)useFakeTimers$/.test(text)) {
        found = true;
        return;
      }
      if (/(^|\.)setSystemTime$/.test(text)) {
        if (node.arguments.length > 0 && !containsLiveDateNow(node.arguments[0]!) && !isBareNewDate(node.arguments[0]!)) {
          found = true;
        }
        return;
      }
    }
    if (ts.isPropertyAssignment(node)) {
      const name = propName(node.name);
      if (name && /^(now|nowMs|clock|getNow|AUDIT_TODAY)$/.test(name) && isFixedDateExpr(node.initializer)) {
        found = true;
        return;
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (/^(now|nowMs|fixedNow|FIXED_NOW|FIXED_NOW_MS|BASE_NOW|fixedTsSec)$/.test(node.name.text) && isFixedDateExpr(node.initializer)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(stmt);
  return found;
}

/**
 * True when any enclosing scope block (from the candidate node up to the
 * SourceFile) establishes an injected deterministic clock outside sibling
 * test()/it()/describe() blocks.
 */
function hasEnclosingInjectedClock(
  node: ts.Node,
  sf: ts.SourceFile,
  cache: Map<ts.Node, boolean>,
): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      let has = cache.get(cur);
      if (has === undefined) {
        has = cur.statements.some(stmt => statementEstablishesInjectedClock(stmt, sf));
        cache.set(cur, has);
      }
      if (has) return true;
    }
  }
  return false;
}

export function scanSource(filePath: string, content: string): ExpiryClockViolation[] {
  if (!PREFILTER_FIELD_RE.test(content) || !PREFILTER_DATE_RE.test(content)) return [];
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lines = content.split(/\r?\n/);
  const scopeClockCache = new Map<ts.Node, boolean>();
  const violations: ExpiryClockViolation[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node)) {
      const field = propName(node.name);
      if (field && EXPIRY_FIELDS.has(field) && !isInsideExpectedAssertion(node)) {
        const lits = extractHardcodedDateLiterals(node.initializer);
        if (lits.length > 0 && !hasEnclosingInjectedClock(node, sf, scopeClockCache)) {
          const stmtLine = enclosingStatementLine(sf, node);
          for (const lit of lits) {
            const line = sf.getLineAndCharacterOfPosition(lit.getStart(sf)).line + 1;
            if (!hasInlineAllow(lines, line, stmtLine)) {
              violations.push({ file: filePath, line, field, literal: lit.text });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

export function scanRoot(root: string): ExpiryClockViolation[] {
  const testDir = join(root, 'test');
  const files = walkTsFiles(testDir);
  const out: ExpiryClockViolation[] = [];
  for (const full of files) {
    const rel = relative(root, full).replace(/\\/g, '/');
    const content = readFileSync(full, 'utf8');
    out.push(...scanSource(rel, content));
  }
  return out;
}

if (import.meta.main) {
  const violations = scanRoot(ROOT);
  if (violations.length > 0) {
    console.error(`check-test-expiry-clocks: found ${violations.length} unguarded hardcoded 2026-/2027- expiry literal(s) in test/:`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}  ${v.field} = '${v.literal}'`);
    }
    console.error('Fix: derive expiry from Date.now() + offset or an injected fixed clock (e.g. now: () => new Date(...)),');
    console.error('     or annotate genuinely clock-independent static fixtures with `// expiry-clock-ok: <reason>`.');
    console.error(shownLine('derive the date from Date.now() or an injected clock, then bun run check:test-expiry-clocks'));
    process.exit(1);
  }
}
