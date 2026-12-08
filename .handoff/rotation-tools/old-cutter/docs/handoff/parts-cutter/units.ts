// Unit model shared by the manifest generator (analyze.ts) and the cut tool (cut.ts).
// A "hub" file is cut by unit: top-level statements, and the children of containers
// (class/interface/type-literal members, object/array literal entries, describe-callback statements).
// Imports are never units: a cut keeps each import specifier its kept text uses.
import { createRequire } from 'node:module';
import { dirname, join, normalize } from 'node:path';
import { existsSync } from 'node:fs';

const TS_PATH = process.env.CUT_TYPESCRIPT ?? join(process.cwd(), 'node_modules/typescript/lib/typescript.js');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const ts: typeof import('typescript') = createRequire(import.meta.url)(TS_PATH);

export function parse(path: string, text: string) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

/** Token text with comments and whitespace removed: two texts that differ only in comments or layout compare equal. */
export function norm(text: string): string {
  const sc = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const out: string[] = [];
  for (let k = sc.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = sc.scan()) out.push(sc.getTokenText());
  return out.join(' ');
}

export type Unit = {
  key: string;          // path of keys from the file root, joined by ' / '
  leaf: string;         // last key segment (member name for member tables)
  node: import('typescript').Node;
  kind: 'stmt' | 'member' | 'prop' | 'elem' | 'case';
  container: string;    // key of the container ('' for top level)
  sep: 'comma' | 'none';
};

function unwrap(e: import('typescript').Expression): import('typescript').Expression {
  for (;;) {
    if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression(e)) { e = e.expression; continue; }
    if ((ts.isNewExpression(e) || ts.isCallExpression(e)) && e.arguments && e.arguments.length >= 1) {
      const callee = e.expression.getText();
      if (/^(Set|Map|Object\.freeze|Object\.fromEntries|new Set|freeze)$/.test(callee) || callee === 'Set' || callee === 'Map') { e = e.arguments[0]; continue; }
    }
    return e;
  }
}

function stmtName(st: import('typescript').Statement): string {
  const anyst = st as unknown as { name?: import('typescript').Node };
  if (ts.isVariableStatement(st)) return 'var:' + st.declarationList.declarations.flatMap(d => bindingNames(d.name)).join(',');
  if (anyst.name && (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st) || ts.isModuleDeclaration(st))) {
    return ts.SyntaxKind[st.kind].replace('Declaration', '').toLowerCase() + ':' + anyst.name.getText();
  }
  if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression)) {
    const c = st.expression; const a0 = c.arguments[0];
    const title = a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0)) ? a0.text : a0 ? norm(a0.getText()).slice(0, 120) : '';
    return 'call:' + c.expression.getText() + ':' + title;
  }
  if (ts.isExportAssignment(st)) return 'export-default';
  if (ts.isExportDeclaration(st)) return 'reexport:' + (st.moduleSpecifier ? (st.moduleSpecifier as import('typescript').StringLiteral).text : '') + ':' + norm(st.getText()).slice(0, 120);
  return 'stmt:' + norm(st.getText()).slice(0, 200);
}

export function bindingNames(n: import('typescript').BindingName): string[] {
  if (ts.isIdentifier(n)) return [n.text];
  const out: string[] = [];
  for (const e of n.elements) if (!ts.isOmittedExpression(e)) out.push(...bindingNames(e.name));
  return out;
}

function memberName(m: import('typescript').Node): string {
  const anym = m as unknown as { name?: import('typescript').Node };
  if (ts.isConstructorDeclaration(m)) return 'constructor';
  if (ts.isExpressionWithTypeArguments(m)) return 'extends:' + m.expression.getText();
  if (ts.isSpreadAssignment(m)) return '...' + m.expression.getText();
  if (ts.isShorthandPropertyAssignment(m)) return m.name.text;
  if (anym.name) {
    const n = anym.name;
    if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) || ts.isPrivateIdentifier(n)) return (n as { text: string }).text;
    return n.getText();
  }
  if (ts.isIndexSignatureDeclaration(m)) return '[index]';
  if (ts.isCallSignatureDeclaration(m)) return '(call)';
  return 'h:' + norm(m.getText()).slice(0, 200);
}

function elemName(e: import('typescript').Expression): string {
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isSpreadElement(e)) return '...' + e.expression.getText();
  if (ts.isArrayLiteralExpression(e) && e.elements[0] && ts.isStringLiteral(e.elements[0])) return (e.elements[0] as import('typescript').StringLiteral).text;
  if (ts.isObjectLiteralExpression(e)) {
    for (const p of e.properties) if (ts.isPropertyAssignment(p) && /^(member|name|op|key|id)$/.test(p.name.getText()) && ts.isStringLiteral(p.initializer)) return p.initializer.text;
  }
  return 'h:' + norm(e.getText()).slice(0, 200);
}

/** Container children of a node, or null when the node is a leaf. */
function children(n: import('typescript').Node, inTest: boolean): { list: readonly import('typescript').Node[]; kind: Unit['kind']; sep: Unit['sep']; name: (x: import('typescript').Node) => string } | null {
  if (ts.isClassDeclaration(n) || ts.isClassExpression(n) || ts.isInterfaceDeclaration(n)) {
    const her = (n.heritageClauses ?? []).flatMap(h => h.types as readonly import('typescript').Node[]);
    return { list: [...her, ...(n.members as readonly import('typescript').Node[])], kind: 'member', sep: 'none', name: memberName };
  }
  if (ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type)) return { list: n.type.members, kind: 'member', sep: 'none', name: memberName };
  if (ts.isEnumDeclaration(n)) return { list: n.members, kind: 'member', sep: 'comma', name: memberName };
  if (ts.isVariableStatement(n) && n.declarationList.declarations.length === 1) {
    const init = n.declarationList.declarations[0].initializer;
    if (init) return litChildren(unwrap(init));
  }
  if (ts.isPropertyAssignment(n)) return litChildren(unwrap(n.initializer));
  if (inTest && ts.isExpressionStatement(n) && ts.isCallExpression(n.expression) && /^describe(\.\w+)*$/.test(n.expression.expression.getText())) {
    const fn = n.expression.arguments.find(a => ts.isArrowFunction(a) || ts.isFunctionExpression(a)) as import('typescript').ArrowFunction | undefined;
    if (fn && fn.body && ts.isBlock(fn.body)) return { list: fn.body.statements, kind: 'case', sep: 'none', name: x => stmtName(x as import('typescript').Statement) };
  }
  return null;
}
function litChildren(e: import('typescript').Expression) {
  if (ts.isObjectLiteralExpression(e)) return { list: e.properties as readonly import('typescript').Node[], kind: 'prop' as const, sep: 'comma' as const, name: memberName };
  if (ts.isArrayLiteralExpression(e)) return { list: e.elements as readonly import('typescript').Node[], kind: 'elem' as const, sep: 'comma' as const, name: (x: import('typescript').Node) => elemName(x as import('typescript').Expression) };
  return null;
}

export type Tree = { units: Map<string, Unit>; containers: Map<string, { node: import('typescript').Node; header: string; order: string[]; sep: Unit['sep']; psep?: Unit['sep'] }>; imports: import('typescript').Statement[]; sf: import('typescript').SourceFile };

/** Header text of a container: its text with each child's text cut out. */
function headerOf(n: import('typescript').Node, list: readonly import('typescript').Node[]): string {
  const sf = n.getSourceFile(); const t = sf.text;
  let s = ''; let at = n.getStart();
  for (const c of list) { s += t.slice(at, c.getFullStart()); at = c.getEnd(); }
  s += t.slice(at, n.getEnd());
  return norm(s.replace(/,/g, ' '));
}

export function unitsOf(path: string, text: string, collapse: Set<string> = new Set()): Tree {
  const sf = parse(path, text);
  const inTest = path.startsWith('test/');
  const units = new Map<string, Unit>(); const containers: Tree['containers'] = new Map(); const imports: import('typescript').Statement[] = [];
  const walk = (list: readonly import('typescript').Node[], prefix: string, kind: Unit['kind'], sep: Unit['sep'], name: (x: import('typescript').Node) => string, depth: number) => {
    const seen = new Map<string, number>(); const order: string[] = [];
    for (const c of list) {
      if (prefix === '' && (ts.isImportDeclaration(c) || ts.isImportEqualsDeclaration(c))) { imports.push(c as import('typescript').Statement); continue; }
      let nm = name(c); const k0 = seen.get(nm) ?? 0; seen.set(nm, k0 + 1); if (k0) nm += '#' + k0;
      const key = prefix ? prefix + ' / ' + nm : nm;
      order.push(key);
      const ch = depth < 3 && !collapse.has(key) ? children(c, inTest) : null;
      if (ch) {
        containers.set(key, { node: c, header: headerOf(c, ch.list), order: [], sep: ch.sep, psep: sep });
        walk(ch.list, key, ch.kind, ch.sep, ch.name, depth + 1);
        // a container is also a unit for its header (identity only; text comes from children)
      } else {
        units.set(key, { key, leaf: nm.replace(/#\d+$/, ''), node: c, kind, container: prefix, sep: ts.isExpressionWithTypeArguments(c) ? 'comma' : sep });
      }
    }
    if (prefix) containers.get(prefix)!.order = order; else containers.set('', { node: sf, header: '', order, sep: 'none' });
  };
  walk(sf.statements, '', 'stmt', 'none', x => stmtName(x as import('typescript').Statement), 0);
  return { units, containers, imports, sf };
}

/** Module path an import specifier names, or null for a package. */
export function resolveSpec(fromFile: string, spec: string, exists: (p: string) => boolean): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = 'src/' + spec.slice(2);
  else if (spec.startsWith('.')) base = normalize(join(dirname(fromFile), spec));
  else return null;
  const cands = /\.(ts|tsx|json|mjs|js)$/.test(base) ? [base.replace(/\.js$/, '.ts'), base] : [base + '.ts', base + '.tsx', base + '/index.ts', base];
  for (const c of cands) if (exists(c)) return c;
  return cands[0];
}

export { existsSync };

/** Containers that must be cut whole: new on one side, or a header (name, type, wrapper) that changed. */
export function collapseSet(path: string, gText: string, mText: string): Set<string> {
  const collapse = new Set<string>();
  for (let round = 0; round < 4; round++) {
    const g = unitsOf(path, gText, collapse), m = unitsOf(path, mText, collapse);
    let changed = false;
    for (const [k, c] of g.containers) {
      if (!k) continue;
      const mc = m.containers.get(k);
      if (!mc) { if (m.units.has(k) && !collapse.has(k)) { collapse.add(k); changed = true; } continue; }
      if (mc.header !== c.header) { if (!collapse.has(k)) { collapse.add(k); changed = true; } }
    }
    for (const k of m.containers.keys()) if (k && !g.containers.has(k) && !collapse.has(k)) { collapse.add(k); changed = true; }
    if (!changed) break;
  }
  return collapse;
}

export type ImportSpec = { module: string; spec: string; imported: string; local: string; typeOnly: boolean; kind: 'named' | 'default' | 'namespace' | 'side' };
export function importSpecs(path: string, imports: import('typescript').Statement[], exists: (p: string) => boolean): ImportSpec[] {
  const out: ImportSpec[] = [];
  for (const st of imports) {
    if (!ts.isImportDeclaration(st)) continue;
    const spec = (st.moduleSpecifier as import('typescript').StringLiteral).text;
    const module = resolveSpec(path, spec, exists) ?? spec;
    const cl = st.importClause;
    if (!cl) { out.push({ module, spec, imported: '', local: '', typeOnly: false, kind: 'side' }); continue; }
    const t = cl.isTypeOnly;
    if (cl.name) out.push({ module, spec, imported: 'default', local: cl.name.text, typeOnly: t, kind: 'default' });
    const nb = cl.namedBindings;
    if (nb && ts.isNamespaceImport(nb)) out.push({ module, spec, imported: '*', local: nb.name.text, typeOnly: t, kind: 'namespace' });
    if (nb && ts.isNamedImports(nb)) for (const e of nb.elements) out.push({ module, spec, imported: (e.propertyName ?? e.name).text, local: e.name.text, typeOnly: t || e.isTypeOnly, kind: 'named' });
  }
  return out;
}

function identsOf(sf: import('typescript').SourceFile): Set<string> {
  const s = new Set<string>();
  const visit = (n: import('typescript').Node) => {
    if (ts.isImportDeclaration(n)) return;
    if (ts.isIdentifier(n)) s.add(n.text);
    n.forEachChild(visit);
  };
  sf.forEachChild(visit);
  return s;
}

/**
 * Text of a hub file at a cut. `include(key)` says whether the gap change of unit `key` is in the cut.
 * `present(module)` says whether a module's gap version is in the cut (or the module is unchanged).
 */
export function rebuild(path: string, gText: string, mText: string, include: (key: string) => boolean, present: (module: string) => boolean, exists: (p: string) => boolean, inMaster: (p: string) => boolean = () => true): string {
  const collapse = collapseSet(path, gText, mText);
  const g = unitsOf(path, gText, collapse), m = unitsOf(path, mText, collapse);
  const t = gText; let edits: { at: number; end: number; text: string; ins: boolean }[] = [];
  const commaAfter = (end: number) => { let i = end; while (i < t.length && /\s/.test(t[i])) i++; return t[i] === ',' ? i + 1 : -1; };
  const dropped: [number, number][] = [];
  for (const [k, c] of g.containers) {
    if (!k || m.containers.has(k) || m.units.has(k)) continue;
    if (include(k + ' / #shell')) continue;
    if (dropped.some(([a, b]) => c.node.getStart() >= a && c.node.getEnd() <= b)) continue;
    let end = c.node.getEnd();
    if (c.psep === 'comma') { const x = commaAfter(end); if (x > 0) end = x; }
    dropped.push([c.node.getFullStart(), end]);
  }
  // Per container: the output child list. Comma lists are regenerated whole; other lists are edited in place.
  const fullOf = (txt: string, n: import('typescript').Node) => txt.slice(n.getFullStart(), n.getEnd());
  for (const [ck, gc] of g.containers) {
    const mc = m.containers.get(ck);
    type Item = { text: string; g?: import('typescript').Node; ins?: boolean; comma: boolean };
    const items: Item[] = [];
    const gOrder = gc.order;
    for (const k of gOrder) {
      const u = g.units.get(k);
      if (!u) { const cn = g.containers.get(k)!; items.push({ text: fullOf(t, cn.node), g: cn.node, comma: cn.psep === 'comma' }); continue; }
      const mu = m.units.get(k);
      if (mu && norm(mu.node.getText()) === norm(u.node.getText())) { items.push({ text: fullOf(t, u.node), g: u.node, comma: u.sep === 'comma' }); continue; }
      if (include(k)) { items.push({ text: fullOf(t, u.node), g: u.node, comma: u.sep === 'comma' }); continue; }
      if (mu) { items.push({ text: t.slice(u.node.getFullStart(), u.node.getStart()) + mu.node.getText(), g: u.node, comma: u.sep === 'comma' }); continue; }
      items.push({ text: '', g: u.node, comma: u.sep === 'comma' }); // deleted
    }
    // M-only units come back after their nearest M sibling that G still has
    if (mc) {
      for (let i = 0; i < mc.order.length; i++) {
        const k = mc.order[i]; const mu = m.units.get(k);
        if (!mu || g.units.has(k) || g.containers.has(k) || include(k)) continue;
        let pos = -1;
        for (let j = i - 1; j >= 0 && pos < 0; j--) { const sk = mc.order[j]; pos = items.findIndex(it => it.g && (g.units.get(sk)?.node === it.g || g.containers.get(sk)?.node === it.g)); }
        let full = fullOf(mText, mu.node); if (!/^\s*\n/.test(full) && mu.sep !== 'comma') full = '\n' + full;
        items.splice(pos + 1, 0, { text: full, ins: true, comma: mu.sep === 'comma' });
      }
    }
    const changedList = items.some(it => it.ins || (it.g && it.text !== fullOf(t, it.g)));
    if (!changedList) continue;
    // G-backed items, in order: deletions never overlap, so nested edits inside kept items stay valid
    const gItems = items.filter(it => it.g);
    const lastKept = (sepComma: boolean) => { let j = -1; gItems.forEach((it, i) => { if (it.comma === sepComma && it.text !== '') j = i; }); return j; };
    for (const sepComma of [false, true]) {
      const list = gItems.filter(it => it.comma === sepComma);
      const jk = lastKept(sepComma); const jNode = jk >= 0 ? gItems[jk].g! : null;
      for (let i = 0; i < list.length; i++) {
        const it = list[i]; const n = it.g!;
        if (it.text === fullOf(t, n)) continue;
        if (it.text !== '') { edits.push({ at: n.getFullStart(), end: n.getEnd(), text: it.text, ins: false }); continue; }
        if (!sepComma) { edits.push({ at: n.getFullStart(), end: n.getEnd(), text: '', ins: false }); continue; }
        const after = jNode ? n.getStart() > jNode.getStart() : true;
        if (!after) { edits.push({ at: n.getFullStart(), end: list[i + 1].g!.getFullStart(), text: '', ins: false }); continue; }
      }
      if (sepComma) {
        // trailing run of deleted comma items after the last kept one: one range
        const trail = list.filter(it => it.text === '' && (!jNode || it.g!.getStart() > jNode.getStart()));
        if (trail.length) {
          const last = trail[trail.length - 1].g!; const ca = commaAfter(last.getEnd());
          if (jNode) edits.push({ at: jNode.getEnd(), end: last.getEnd(), text: '', ins: false });
          else edits.push({ at: trail[0].g!.getFullStart(), end: ca > 0 ? ca : last.getEnd(), text: '', ins: false });
        }
      }
    }
    // insertions: after the previous G-backed item of the same kind, else before the next one
    for (let i = 0; i < items.length; i++) {
      const it = items[i]; if (!it.ins) continue;
      let prev: import('typescript').Node | null = null, next: import('typescript').Node | null = null;
      for (let j = i - 1; j >= 0 && !prev; j--) if (items[j].g && items[j].comma === it.comma && items[j].text !== '') prev = items[j].g!;
      if (prev) { edits.push({ at: prev.getEnd(), end: prev.getEnd(), text: it.comma ? ',' + it.text : it.text, ins: true }); continue; }
      for (let j = i + 1; j < items.length && !next; j++) if (items[j].g && items[j].comma === it.comma) next = items[j].g!;
      if (next) edits.push({ at: next.getFullStart(), end: next.getFullStart(), text: it.comma ? it.text + ',' : it.text, ins: true });
    }
  }
  edits = edits.filter(e => !dropped.some(([a, b]) => e.ins ? (e.at > a && e.at < b) : (e.at >= a && e.end <= b && !(e.at === a && e.end === b))));
  for (const [a, b] of dropped) edits.push({ at: a, end: b, text: '', ins: false });
  // imports: keep G's import statements, trimmed to the specifiers the kept text uses; add master's that it still needs
  const body0 = (() => { const e2 = [...edits, ...g.imports.map(st => ({ at: st.getFullStart(), end: st.getEnd(), text: '', ins: false }))].sort((x, y) => y.at - x.at || (x.ins === y.ins ? 0 : x.ins ? 1 : -1)); let o = t; for (const e of e2) o = o.slice(0, e.at) + e.text + o.slice(e.end); return o; })();
  const used = identsOf(parse(path, body0));
  const gi = importSpecs(path, g.imports, exists), mi = importSpecs(path, m.imports, exists);
  const provided = new Set<string>();
  for (const st of g.imports) {
    if (!ts.isImportDeclaration(st)) continue;
    const specs = importSpecs(path, [st], exists);
    if (specs.length === 1 && specs[0].kind === 'side') { if (!present(specs[0].module) && !mi.some(x => x.kind === 'side' && x.module === specs[0].module)) edits.push({ at: st.getFullStart(), end: st.getEnd(), text: '', ins: false }); continue; }
    // a module new in the gap that is not in this cut cannot be imported (the master unit that is kept declares the name, or nothing uses it)
    const keep = specs.filter(x => used.has(x.local) && (present(x.module) || (inMaster(x.module) && !mi.some(y => y.local === x.local))));
    for (const x of keep) provided.add(x.local);
    if (keep.length === specs.length) continue;
    if (!keep.length) { edits.push({ at: st.getFullStart(), end: st.getEnd(), text: '', ins: false }); continue; }
    edits.push({ at: st.getStart(), end: st.getEnd(), text: genImports(keep).join('\n'), ins: false });
  }
  const extra = mi.filter(x => x.kind !== 'side' && used.has(x.local) && !provided.has(x.local));
  const extraSide = mi.filter(x => x.kind === 'side' && !gi.some(y => y.kind === 'side' && y.module === x.module));
  const lastImp = g.imports[g.imports.length - 1];
  const addLines = [...extraSide.map(x => `import '${x.spec}';`), ...genImports(extra)];
  if (addLines.length) {
    if (lastImp) edits.push({ at: lastImp.getEnd(), end: lastImp.getEnd(), text: '\n' + addLines.join('\n'), ins: true });
    else edits.push({ at: 0, end: 0, text: addLines.join('\n') + '\n', ins: true });
  }
  edits.sort((x, y) => y.at - x.at || (x.ins === y.ins ? 0 : x.ins ? 1 : -1));
  let out = t;
  for (const e of edits) out = out.slice(0, e.at) + e.text + out.slice(e.end);
  return out;
}

function genImports(specs: ImportSpec[]): string[] {
  const bySpec = new Map<string, ImportSpec[]>();
  for (const s of specs) { const k = s.spec + '\u0000' + (s.kind === 'namespace' ? 'ns:' + s.local : s.typeOnly ? 'type' : 'value'); (bySpec.get(k) ?? bySpec.set(k, []).get(k)!).push(s); }
  const lines: string[] = [];
  for (const [k, ss] of bySpec) {
    const [spec, mode] = k.split('\u0000');
    if (mode.startsWith('ns:')) { lines.push(`import ${ss[0].typeOnly ? 'type ' : ''}* as ${ss[0].local} from '${spec}';`); continue; }
    const def = ss.find(s => s.kind === 'default'); const named = ss.filter(s => s.kind === 'named');
    const parts: string[] = [];
    if (def) parts.push(def.local);
    if (named.length) parts.push('{ ' + named.map(s => s.imported === s.local ? s.local : `${s.imported} as ${s.local}`).join(', ') + ' }');
    lines.push(`import ${mode === 'type' ? 'type ' : ''}${parts.join(', ')} from '${spec}';`);
  }
  return lines;
}
