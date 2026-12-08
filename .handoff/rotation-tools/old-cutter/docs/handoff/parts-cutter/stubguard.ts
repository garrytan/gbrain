/** Local cutter witness for false-empty Rust readers. This is NOT an exhaustive reader/parity audit.
 * Run on each EXACT emitted cut (active full-file overrides included), never the uncut integration as a proxy.
 * Named reasons permit only genuinely absent stores: ANY schema, native writer or typed writer evidence closes them.
 * There is deliberately no seed-proof waiver: an independently verified equal nonempty parity receipt may justify a
 * future extension, but a test filename, skipped arm or explicitly different Rust answer cannot authorize a stub.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ts, parse } from './units.ts';

type Node = import('typescript').Node;
type Files = Map<string, string | null>;
export interface StubRule {
  id: string; kind: 'catalog-null' | 'raw-catalog' | 'skipped-reader' | 'empty-return'; file: string; selector: string;
  tables: string[]; rustFiles: string[]; nativeWriters: string[]; typedWriters: string[]; reason: string;
}
export interface StubFinding { code: string; id: string; file: string; line: number; tables: string[]; detail: string }
const HEADER = 'id\tkind\tfile\tselector\ttables\trust_files\tnative_writers\ttyped_writers\treason';
const KINDS = new Set(['catalog-null', 'raw-catalog', 'skipped-reader', 'empty-return']);
const PLACEHOLDER = /^(todo|tbd|none|legacy|baseline|existing|n\/a|known gap)$/i;
const list = (s: string) => s === '-' ? [] : s.split(',');
export function parseStubAllowlist(text: string): StubRule[] {
  const lines = text.trim().split(/\r?\n/);
  if (lines.shift() !== HEADER) throw new Error('stub allowlist: exact header required');
  const ids = new Set<string>();
  return lines.filter(l => l && !l.startsWith('#')).map(line => {
    const [id, kind, file, selector, tables, rustFiles, nativeWriters, typedWriters, reason, extra] = line.split('\t');
    if (extra !== undefined || !id || ids.has(id) || !KINDS.has(kind) || !file || !selector || !tables || tables === '-'
      || !rustFiles || !nativeWriters || !typedWriters || !reason || reason.trim().length < 15 || PLACEHOLDER.test(reason.trim())
      || [file, ...list(rustFiles ?? '')].some(p => !p || p.startsWith('/') || p.split('/').includes('..'))
      || !list(tables).every(t => /^[a-z][a-z0-9_]*$/.test(t))) throw new Error(`stub allowlist: invalid/duplicate row ${id}`);
    ids.add(id);
    return { id, kind: kind as StubRule['kind'], file, selector, tables: list(tables), rustFiles: list(rustFiles),
      nativeWriters: list(nativeWriters), typedWriters: list(typedWriters), reason };
  });
}
function all(node: Node, predicate: (n: Node) => boolean): Node[] {
  const out: Node[] = [];
  const walk = (n: Node) => { if (predicate(n)) out.push(n); n.forEachChild(walk); };
  walk(node); return out;
}
function unwrap(n: Node): Node {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
  return n;
}
const empty = (n: Node | undefined): boolean => !!n && (n.kind === ts.SyntaxKind.NullKeyword
  || ts.isArrayLiteralExpression(n) && n.elements.length === 0 || ts.isNumericLiteral(n) && n.text === '0');
function returnsEmpty(n: Node): Node[] {
  return all(n, x => ts.isReturnStatement(x) && empty(x.expression));
}
function directEmptyReturns(node: Node): Node[] {
  const out: Node[] = [];
  function walk(n: Node) {
    if (n !== node && (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n))) return;
    if (ts.isReturnStatement(n) && empty(n.expression)) out.push(n);
    n.forEachChild(walk);
  }
  walk(node); return out;
}
function fnName(n: Node): string | null {
  if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
  if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.parent && ts.isVariableDeclaration(n.parent)) return n.parent.name.getText();
  return null;
}
function enclosingName(n: Node): string {
  for (let at: Node | undefined = n; at; at = at.parent) { const name = fnName(at); if (name) return name; }
  return '<top>';
}
const callee = (n: import('typescript').CallExpression) => ts.isPropertyAccessExpression(n.expression)
  ? n.expression.name.text : ts.isIdentifier(n.expression) ? n.expression.text : '';
function rawCall(n: Node): boolean { return ts.isCallExpression(n) && callee(n) === 'executeRaw'; }
/** +1 means Rust/no-raw_SQL, -1 its inverse. Ignore comments and unrelated object.kind comparisons. */
function rustSide(node: Node): number {
  const n = unwrap(node);
  if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) return -rustSide(n.operand);
  if (ts.isCallExpression(n) && ['lacksRawSql', 'answersFromCatalog'].includes(callee(n))) return 1;
  if (ts.isCallExpression(n) && callee(n) === 'servesRawSql') return -1;
  if (ts.isBinaryExpression(n)) {
    const l = n.left, r = n.right;
    const kind = (x: Node) => ts.isPropertyAccessExpression(x) && x.name.text === 'kind' && /^(engine|eng|ctx\.engine|this\.engine)$/.test(x.expression.getText());
    const rust = (x: Node) => ts.isStringLiteral(x) && x.text === 'rust';
    if (kind(l) && rust(r) || kind(r) && rust(l)) {
      if ([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(n.operatorToken.kind)) return 1;
      if ([ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(n.operatorToken.kind)) return -1;
    }
    if (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return rustSide(l) || rustSide(r);
  }
  return 0;
}
/** Strip Rust comments without treating quoted URL/string contents as comments. */
function rustCode(text: string): string {
  return text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    match => match.startsWith('//') || match.startsWith('/*') ? match.replace(/[^\n]/g, ' ') : match);
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const snake = (s: string) => s.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
export function stubFindings(files: Files, rules: StubRule[]): StubFinding[] {
  const out: StubFinding[] = [], seen = new Set<string>();
  const parsed = new Map<string, import('typescript').SourceFile>();
  const ast = (path: string) => {
    if (!parsed.has(path)) parsed.set(path, parse(path, files.get(path) ?? ''));
    return parsed.get(path)!;
  };
  const rust = [...files].filter(([p]) => /^rust\/crates\/gbrain-store\/src\/.*\.rs$/.test(p))
    .map(([p, s]) => [p, rustCode(s ?? '')] as const);
  const nativeHas = (name: string, paths?: string[]) => rust.filter(([p]) => !paths?.length || paths.includes(p))
    .filter(([, s]) => new RegExp('\\b(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?fn\\s+' + escape(name) + '\\s*[(<]').test(s)).map(([p]) => p);
  const typedCalls = (name: string): string[] => {
    const evidence: string[] = [];
    for (const [p] of files) if (/^src\/core\/rust-engine\/store-members\/.*\.ts$/.test(p)) {
      for (const n of all(ast(p), ts.isVariableDeclaration) as import('typescript').VariableDeclaration[]) {
        if (n.name.getText() !== name || !n.initializer) continue;
        const calls = all(n.initializer, ts.isCallExpression) as import('typescript').CallExpression[];
        if (calls.some(c => ts.isPropertyAccessExpression(c.expression) && c.expression.expression.getText() === 'brain'
          && c.expression.name.text === name)) evidence.push(p);
      }
    }
    return evidence;
  };
  function aoDelegateReads(path: string, member: string, declaration: Node): boolean {
    if (path !== 'src/core/rust-engine/store-members/facts-recall.ts' || member !== 'readUnslottedTransitionRows'
      || !ts.isVariableDeclaration(declaration) || !declaration.initializer || !ts.isArrowFunction(declaration.initializer)) return false;
    const fn = declaration.initializer;
    if (!ts.isBlock(fn.body)) return false;
    const statements = fn.body.statements, compact = (n: Node) => n.getText().replace(/\s/g, '');
    const guards = statements.filter(ts.isIfStatement);
    // Support ONLY the inspected empty entities-input guard, never an engine, flag, constant, or arbitrary condition.
    if (guards.length !== 1 || compact(guards[0].expression) !== '!entities.length' || guards[0].elseStatement) return false;
    const empties = returnsEmpty(fn);
    if (empties.length !== 1 || !all(guards[0].thenStatement, n => n === empties[0]).length) return false;
    const binding = statements.flatMap(s => ts.isVariableStatement(s) ? [...s.declarationList.declarations] : [])
      .find(d => ts.isObjectBindingPattern(d.name) && d.name.elements.some(e => e.name.getText() === 'entities')
        && !!d.initializer && ts.isCallExpression(d.initializer) && callee(d.initializer) === 'unslottedTransitionBounds'
        && d.initializer.arguments[0]?.getText() === fn.parameters[1]?.name.getText());
    if (!binding || binding.pos >= guards[0].pos) return false;
    // Bounds must actually derive entities from q.entities, not a same-name constant helper.
    const bounds = all(ast('src/core/engine-sql/facts-recall.ts'), n => fnName(n) === 'unslottedTransitionBounds')[0];
    const boundEntities = bounds && all(bounds, n => ts.isVariableDeclaration(n) && n.name.getText() === 'entities')[0];
    if (!bounds || !boundEntities || !all(boundEntities, n => ts.isPropertyAccessExpression(n) && n.getText() === 'q.entities').length
      || !all(bounds, n => ts.isReturnStatement(n) && !!n.expression && ts.isObjectLiteralExpression(n.expression)
        && n.expression.properties.some(p => ts.isShorthandPropertyAssignment(p) && p.name.text === 'entities')).length) return false;
    const found = statements.flatMap(s => ts.isVariableStatement(s) ? [...s.declarationList.declarations] : [])
      .find(d => d.name.getText() === 'found' && !!d.initializer && ts.isAwaitExpression(d.initializer)
        && ts.isCallExpression(d.initializer.expression) && callee(d.initializer.expression) === 'storeCall'
        && all(d.initializer, n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
          && n.expression.getText() === `brain.${member}`).length > 0);
    const tail = statements.at(-1);
    if (!found || found.pos <= guards[0].pos || !tail || !ts.isReturnStatement(tail) || !tail.expression
      || compact(tail.expression) !== 'rows(found)' || all(fn, ts.isReturnStatement).length !== 2) return false;
    // AO decoder itself maps the native list; a fake rows = () => [] cannot launder a real call.
    const decoder = all(ast(path), n => ts.isVariableDeclaration(n) && n.name.getText() === 'rows')[0];
    return !!decoder && !returnsEmpty(decoder).length && !all(decoder, n => ts.isArrowFunction(n) && empty(n.body)).length
      && all(decoder, n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
        && n.expression.getText() === 'list.map').length > 0;
  }
  // Extract only a named executable Rust function. Rust source was comment-masked before the Rust map.
  // No source-name-only permission exists.
  function nativeBody(path: string, name: string): string | null {
    const source = rust.find(([p]) => p === path)?.[1]; if (!source) return null;
    const masked = source;
    const start = new RegExp('\\bfn\\s+' + escape(name) + '\\s*[(<]').exec(masked)?.index ?? -1;
    const open = masked.indexOf('{', start); if (start < 0 || open < 0) return null;
    let depth = 1, end = open + 1;
    for (; end < masked.length && depth; end++) { if (masked[end] === '{') depth++; else if (masked[end] === '}') depth--; }
    return depth ? null : source.slice(open + 1, end - 1);
  }
  function privateNative(path: string, name: string): boolean {
    const source = rust.find(([p]) => p === path)?.[1]; if (!source) return false;
    const masked = source;
    return new RegExp('(?:^|[;}\\n])\\s*fn\\s+' + escape(name) + '\\s*[(<]').test(masked);
  }
  function aoNativeReads(path: string, name: string): boolean {
    if (path !== 'rust/crates/gbrain-store/src/facts/recall.rs' || name !== 'read_unslotted_transition_rows') return false;
    const body = nativeBody(path, name), admitted = nativeBody(path, 'admitted');
    const facts = 'rust/crates/gbrain-store/src/facts.rs';
    const sourceRows = nativeBody(facts, 'source_rows'), rowsUnder = nativeBody(facts, 'rows_under');
    const idsUnder = nativeBody(facts, 'ids_under'), readFact = nativeBody(facts, 'read_fact');
    if ([body, admitted, sourceRows, rowsUnder, idsUnder, readFact].some(s => !s)) return false;
    const squash = (s: string | null) => s!.replace(/\s/g, '');
    const b = squash(body), a = squash(admitted), sr = squash(sourceRows), ru = squash(rowsUnder), iu = squash(idsUnder), rf = squash(readFact);
    // Follow the actual returned collections, not a dead read followed by Vec::new(). The transitive
    // storage leaves must exist in the actual parent facts module, not an unrelated function/test file.
    if (!/use\s+super::\{[^}]*\bsource_rows\b/.test(rust.find(([p]) => p === path)![1])
      || !/letmutrows:Vec<FactRecord>=admitted\(self,OP,&pool\)\?\.into_iter\(\)\.filter\(/.test(b)
      || !/forrowinrows\{/.test(b) || !b.includes('kept.push(row);')
      || !/Ok\(kept\.iter\(\)\.map\([\s\S]*\.collect\(\)\)$/.test(b)
      || /(?:rows|kept)(?:\.clear\(|\.truncate\(|=Vec::new\(\))|returnOk\(/.test(b)) return false;
    if (!a.includes('letread=store.read()?;') || !a.includes('letpool=Pool::new(')
      || !a.includes('forsourcein&pool.sources{forrowinsource_rows(&*read,source)?{')
      || !a.includes('pool.admits(&*read,&row,&mutowner_only)?{out.push(row);}') || !a.endsWith('Ok(out)')) return false;
    if (!/^rows_under\(read,&text_key\(BY_SOURCE,&\[source_id\]\)\)$/.test(sr)
      || !ru.includes('foridinids_under(read,prefix)?{ifletSome(row)=read_fact(read,id)?{out.push(row);}}')
      || !ru.endsWith('Ok(out)') || !iu.includes('scan_prefix(read,prefix,false,&mut|k,_|{')
      || !iu.includes('ids.push(id);') || !iu.endsWith('Ok(ids)') || rf !== 'get_json(read,&fact_key(id))') return false;
    return ![a, ru, iu].some(s => /returnOk\(|(?:out|ids)\.clear\(|(?:out|ids)=Vec::new\(\);Ok\(/.test(s));
  }
  function realReader(member: string): boolean {
    const safeDelegate = typedCalls(member).some(p => all(ast(p), n => ts.isVariableDeclaration(n) && n.name.getText() === member)
      .some(n => member === 'readUnslottedTransitionRows' ? aoDelegateReads(p, member, n)
        : !returnsEmpty(n).length && !all(n, x => ts.isArrowFunction(x) && empty(x.body)).length));
    const name = snake(member);
    // Require stored-data access, not just a same-name function returning Vec::new(). Unfamiliar
    // implementations stay OPEN until a source-backed fixture extends this deliberately narrow witness.
    const nativeRead = nativeHas(name).some(path => {
      if (member === 'readUnslottedTransitionRows') return aoNativeReads(path, name);
      const body = nativeBody(path, name), storage = /\b(scan_prefix|get_json|read_[a-z0-9_]+|all_[a-z0-9_]+)\s*\(|\.(get|scan|range)\s*\(/;
      if (!body || storage.test(body)) return !!body && storage.test(body);
      const helpers = (b: string) => [...b.matchAll(/\b([a-z][a-z0-9_]*)\s*\(/g)].map(m => m[1])
        .filter(n => !['if', 'match', 'for', 'while', 'loop', 'return', 'Ok', 'Err'].includes(n));
      const reaches = (helper: string, depth: number, seen: Set<string>): boolean => {
        if (!depth || seen.has(helper)) return false;
        const next = privateNative(path, helper) && nativeBody(path, helper); if (!next || helpers(next).some(n => seen.has(n))) return false;
        if (storage.test(next)) return true;
        return helpers(next).some(n => reaches(n, depth - 1, new Set([...seen, helper])));
      };
      return helpers(body).some(one => reaches(one, 2, new Set([name])));
    });
    return safeDelegate && nativeRead;
  }
  function add(code: string, rule: StubRule | undefined, path: string, node: Node | undefined, detail: string) {
    const line = node ? ast(path).getLineAndCharacterOfPosition(node.getStart()).line + 1 : 1;
    const key = [code, rule?.id, path, line, detail].join('|');
    if (!seen.has(key)) { seen.add(key); out.push({ code, id: rule?.id ?? 'UNCLASSIFIED', file: path, line, tables: rule?.tables ?? [], detail }); }
  }
  function ownership(rule: StubRule): string[] {
    // rustFiles documents the audited owner, not a search restriction: moving its writer cannot reopen a waiver.
    const evidence = rule.nativeWriters.flatMap(n => nativeHas(n).map(p => `${p}:fn ${n}`));
    for (const n of rule.typedWriters) evidence.push(...typedCalls(n).map(p => `${p}:${n}`));
    for (const table of rule.tables) for (const [p, s] of rust) {
      if (new RegExp('(?:TableDefinition::new|MultimapTableDefinition::new)\\s*\\(\\s*"' + escape(table) + '"').test(s)
        || new RegExp('\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?' + escape(table) + '\\b', 'i').test(s)
        || new RegExp('\\bnext_id\\s*\\([^,]+,\\s*"' + escape(table) + '"').test(s)) evidence.push(`${p}:stored table ${table}`);
    }
    return [...new Set(evidence)];
  }
  function checkStub(rule: StubRule | undefined, path: string, node: Node, label: string) {
    if (!rule) { add('unclassified-stub', rule, path, node, `${label}: requires exact named reason and store/table allowlist`); return; }
    const owners = ownership(rule);
    if (owners.length) add('writer-backed-stub', rule, path, node, `${label}: absent-store reason invalid; ${owners.join('; ')}`);
  }
  // Catalog map census: every new null property must receive a table-specific reason, not just the known two.
  for (const [path] of files) if (/^src\/core\/rust-engine\/store-members\/.*\.ts$/.test(path)) {
    for (const n of all(ast(path), ts.isVariableDeclaration) as import('typescript').VariableDeclaration[]) {
      if (n.name.getText() !== 'TABLE_CAPABILITY' || !n.initializer) continue;
      const value = unwrap(n.initializer);
      if (!ts.isObjectLiteralExpression(value)) { add('unsupported-catalog-map', undefined, path, n, 'TABLE_CAPABILITY must be a literal map for this guard'); continue; }
      for (const p of value.properties) if (ts.isPropertyAssignment(p) && empty(p.initializer)) {
        const name = ts.isStringLiteral(p.name) ? p.name.text : p.name.getText();
        const selector = `TABLE_CAPABILITY/${name}`;
        checkStub(rules.find(r => r.kind === 'catalog-null' && r.file === path && r.selector === selector), path, p, selector);
      }
    }
  }
  // Bounded generic Rust empty-return census; ordinary empty-input validation is not a Rust-only stub.
  for (const [path] of files) if (/^src\/core\/(ops|trust|search)\/.*\.ts$/.test(path)) {
    for (const n of all(ast(path), x => ts.isIfStatement(x) || ts.isConditionalExpression(x))) {
      // Optional mode/control values are not reader answers (e.g. question = lacksRawSql ? null : text).
      // A ternary counts only when returned directly; return []/null/0 in an if counts below.
      if (ts.isConditionalExpression(n) && !ts.isReturnStatement(n.parent) && !ts.isArrowFunction(n.parent)) continue;
      const condition = ts.isIfStatement(n) ? n.expression : (n as import('typescript').ConditionalExpression).condition;
      const side = rustSide(condition); if (!side) continue;
      const branch = ts.isIfStatement(n) ? side > 0 ? n.thenStatement : n.elseStatement
        : side > 0 ? (n as import('typescript').ConditionalExpression).whenTrue : (n as import('typescript').ConditionalExpression).whenFalse;
      if (!branch || !empty(branch) && !directEmptyReturns(branch).length) continue;
      const selector = enclosingName(n);
      checkStub(rules.find(r => r.kind === 'empty-return' && r.file === path && r.selector === selector), path, n, `${selector} returns empty on Rust`);
    }
  }
  for (const rule of rules) {
    if (rule.kind === 'catalog-null' || rule.kind === 'empty-return' || !files.get(rule.file)) continue;
    const fn = all(ast(rule.file), n => fnName(n) === rule.selector)[0];
    // A deleted/renamed sentinel is OPEN, never a green silently-disappearing check.
    if (!fn) { add('missing-reader-selector', rule, rule.file, undefined, `reader ${rule.selector} not found; update with source-backed coverage`); continue; }
    if (rule.kind === 'raw-catalog') {
      const probes = all(fn, rawCall).filter(n => all(n, x => (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) && /\bto_regclass\s*\(/.test(x.text)).length);
      const rustSplit = rule.id === 'trust-explain-regclass' && rule.file === 'src/core/trust/review.ts' && rule.selector === 'gateReceipts'
        && probes.length === 1 && /to_regclass\('write_gate_receipts'\)/.test(probes[0]!.getText())
        && (all(fn, ts.isIfStatement) as import('typescript').IfStatement[]).some(n => n.pos < probes[0]!.pos
          && n.expression.getText() === "engine.kind === 'rust'"
          && all(n.thenStatement, ts.isCallExpression).some(c => ts.isPropertyAccessExpression(c.expression)
            && c.expression.expression.getText() === 'engine' && callee(c) === 'listWriteGateReceiptsFor')
          && all(n.thenStatement, ts.isReturnStatement).length > 0);
      if (!rustSplit) for (const n of probes) add('raw-catalog-reader', rule, rule.file, n, `${rule.selector} executes PostgreSQL catalog SQL before its typed reader`);
      if (!probes.length) {
        const served = (all(fn, ts.isCallExpression) as import('typescript').CallExpression[])
          .some(c => ts.isPropertyAccessExpression(c.expression) && c.expression.expression.getText() === 'engine' && realReader(callee(c)));
        if (!served || all(fn, rawCall).length) add('unproved-catalog-reader', rule, rule.file, fn,
          'removing to_regclass alone is not closure: require a data-reading native reader and typed delegate, not []/null/0');
      }
      continue;
    }
    const readerCalls = all(fn, n => ts.isCallExpression(n) && callee(n) === 'readUnslottedTransitionRows');
    if (!readerCalls.length) { add('missing-transition-read', rule, rule.file, fn, 'no unslotted transition read; reader or independently verified equal nonempty seeded parity is required'); continue; }
    let skipped = false;
    for (const call of readerCalls) for (let n: Node | undefined = call.parent; n && n !== fn; n = n.parent) {
      if (ts.isIfStatement(n) && rustSide(n.expression) < 0) skipped = true;
    }
    // Older cuts return existing rows/windows before even reaching the helper: still a Rust skip, not a reader.
    const firstRead = Math.min(...readerCalls.map(n => n.pos));
    for (const n of all(fn, ts.isIfStatement) as import('typescript').IfStatement[]) {
      if (n.pos < firstRead && rustSide(n.expression) > 0 && all(n.thenStatement, ts.isReturnStatement).length) skipped = true;
    }
    if (skipped) { checkStub(rule, rule.file, fn, 'unslotted transition read skipped on Rust'); continue; }
    const helperPath = 'src/core/search/fact-relevance.ts';
    const helper = all(ast(helperPath), n => fnName(n) === 'readUnslottedTransitionRows')[0];
    if (!helper) { add('unproved-transition-reader', rule, rule.file, fn, 'transition helper absent'); continue; }
    if (all(helper, rawCall).length) { add('raw-transition-reader', rule, helperPath, helper, 'removing skip still leaves an unserved raw SQL helper'); continue; }
    const calls = all(helper, ts.isCallExpression) as import('typescript').CallExpression[];
    const served = calls.filter(c => ts.isPropertyAccessExpression(c.expression) && c.expression.expression.getText() === 'engine')
      .some(c => realReader(callee(c)));
    if (!served) add('unproved-transition-reader', rule, helperPath, helper, 'no matching nonconstant typed delegate AND data-reading native implementation; constant []/null/0 is not closure');
  }
  return out;
}

/** Only bounded production source roots; no tests, snapshots, dependency trees or restricted/historical code. */
export function readStubTree(root: string): Files {
  const files: Files = new Map();
  for (const base of ['src/core/ops', 'src/core/trust', 'src/core/search', 'src/core/rust-engine/store-members', 'rust/crates/gbrain-store/src']) {
    function visit(path: string) {
      if (!existsSync(join(root, path))) return;
      for (const e of readdirSync(join(root, path), { withFileTypes: true })) {
        const p = `${path}/${e.name}`;
        if (e.isDirectory()) visit(p);
        else if (/\.(ts|rs)$/.test(e.name)) files.set(p, readFileSync(join(root, p), 'utf8'));
      }
    }
    visit(base);
  }
  // AO's input normalization is shared with SQL; include this exact dependency in actual-tree reads too.
  // The modeled cutter already supplies all src files. Omitting it here would make --out disagree with --stub-check.
  const bounds = 'src/core/engine-sql/facts-recall.ts';
  if (existsSync(join(root, bounds))) files.set(bounds, readFileSync(join(root, bounds), 'utf8'));
  return files;
}
if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error('usage: stubguard.ts <exact-emitted-cut-root> [reason-tsv] [--json]');
  const tsv = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : join(import.meta.dir, 'stub-allowlist.tsv');
  const files = readStubTree(root);
  if (!files.size) throw new Error(`stub guard: no audited production source found at ${root}`);
  const findings = stubFindings(files, parseStubAllowlist(readFileSync(tsv, 'utf8')));
  if (process.argv.includes('--json')) console.log(JSON.stringify({ status: findings.length ? 'FAIL' : 'PASS_BOUNDED',
    exhaustive: false, sourceFiles: files.size, findings }, null, 2));
  else {
    for (const f of findings.slice(0, 40)) console.error(`${f.code}\t${f.id}\t${f.file}:${f.line}\t${f.detail}`);
    console.log(`stub guard: ${findings.length} findings in ${files.size} bounded source files; NOT exhaustive reader/parity coverage`);
  }
  process.exit(findings.length ? 13 : 0);
}
