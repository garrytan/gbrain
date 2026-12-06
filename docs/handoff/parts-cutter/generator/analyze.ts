// Manifest generator: file + unit graph with import, member, napi and compat edges; places every node in a PR.
// Usage: bun analyze.ts <workdir>   (workdir holds M/ and G/ trees, gap-status.tsv, numstat.tsv, labels.tsv, hubs.txt)
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { ts, parse, norm, unitsOf, collapseSet, importSpecs, resolveSpec, type Tree } from './units.ts';

const W = process.argv[2];
const MT = `${W}/M`, GT = `${W}/G`;
const read = (root: string, p: string) => existsSync(`${root}/${p}`) ? readFileSync(`${root}/${p}`, 'utf8') : null;
const exists = (p: string) => existsSync(`${GT}/${p}`) || existsSync(`${MT}/${p}`);
const isTs = (p: string) => /\.(ts|tsx)$/.test(p) && !p.endsWith('.d.ts');

const status = new Map<string, string>();
for (const l of readFileSync(`${W}/gap-status.tsv`, 'utf8').split('\n').filter(Boolean)) { const [s, p] = l.split('\t'); status.set(p, s[0]); }
const added = new Map<string, number>();
for (const l of readFileSync(`${W}/numstat.tsv`, 'utf8').split('\n').filter(Boolean)) { const [a, , p] = l.split('\t'); added.set(p, a === '-' ? 0 : +a); }
const label = new Map<string, string>(); // path -> old manifest PR, HUNK or TRUNK
for (const l of readFileSync(`${W}/labels.tsv`, 'utf8').split('\n').filter(Boolean)) { const [p, pr] = l.split('\t'); label.set(p, pr); }
const ORDER = readFileSync(`${W}/order.txt`, 'utf8').split(/\s+/).filter(Boolean);
const oidx = new Map(ORDER.map((p, i) => [p, i]));
const FIXED = new Set(['PR-A', 'PR-B', 'PR-8']);
const DEFAULT_FLOAT = oidx.get('5.1')!;
// store-members files that serve several bundle members: cut by unit, each unit keeps the file's PR label
const storeHubs = new Set(existsSync(`${W}/store-hubs.txt`) ? readFileSync(`${W}/store-hubs.txt`, 'utf8').split('\n').filter(Boolean) : []);
const hubs = new Set([...readFileSync(`${W}/hubs.txt`, 'utf8').split('\n'), ...storeHubs].filter(Boolean).filter(p => isTs(p) && status.get(p) !== 'D' && existsSync(`${GT}/${p}`)));
const isTest = (p: string) => p.startsWith('test/');
const isSourceLines = (p: string) => (p.startsWith('src/') || p.startsWith('rust/') || p.startsWith('scripts/') || p.startsWith('admin/')) && !/\/tests?\//.test(p) && !p.endsWith('.md') && !/\.generated\.ts$/.test(p);

// ---------- parse ----------
const gapTs = [...status.keys()].filter(p => isTs(p) && label.get(p) !== 'TRUNK');
type FileInfo = { p: string; g: string | null; m: string | null; gsf?: import('typescript').SourceFile; msf?: import('typescript').SourceFile; gt?: Tree; mt?: Tree };
const files = new Map<string, FileInfo>();
for (const p of gapTs) {
  const fi: FileInfo = { p, g: read(GT, p), m: read(MT, p) };
  if (fi.g != null) fi.gsf = parse(p, fi.g);
  if (fi.m != null) fi.msf = parse(p, fi.m);
  if (hubs.has(p)) { const c = collapseSet(p, fi.g ?? '', fi.m ?? ''); fi.gt = unitsOf(p, fi.g ?? '', c); fi.mt = unitsOf(p, fi.m ?? '', c); }
  files.set(p, fi);
}
console.error('parsed', files.size, 'hubs', hubs.size);

// ---------- export signatures ----------
function sigOf(n: import('typescript').Node): string {
  if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) { const b = n.body; return norm(b ? n.getText().slice(0, b.getStart() - n.getStart()) : n.getText()); }
  if (ts.isClassDeclaration(n)) {
    let t = n.getText(); const s0 = n.getStart();
    const bodies = n.members.flatMap(m => (ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m)) && m.body ? [[m.body.getStart() - s0, m.body.getEnd() - s0]] : []);
    for (const [a, b] of bodies.reverse()) t = t.slice(0, a) + '{}' + t.slice(b);
    return norm(t);
  }
  if (ts.isVariableDeclaration(n)) {
    if (n.type) return norm(n.name.getText() + ':' + n.type.getText());
    const i = n.initializer;
    if (i && (ts.isArrowFunction(i) || ts.isFunctionExpression(i))) { const b = i.body; return norm(n.name.getText() + '=' + i.getText().slice(0, b.getStart() - i.getStart())); }
    if (i && (ts.isObjectLiteralExpression(i) || ts.isArrayLiteralExpression(i) || ts.isAsExpression(i) || ts.isSatisfiesExpression(i))) return norm(n.getText());
    return norm(n.name.getText() + ':' + (i ? ts.SyntaxKind[i.kind] : ''));
  }
  return norm(n.getText());
}
const sigCache = new Map<string, Map<string, string>>();
function exportSigs(sf: import('typescript').SourceFile | undefined, key: string): Map<string, string> {
  if (!sf) return new Map();
  const c = sigCache.get(key); if (c) return c;
  const out = new Map<string, string>(); sigCache.set(key, out);
  const local = new Map<string, string>();
  for (const st of sf.statements) {
    const exported = ts.canHaveModifiers(st) && !!ts.getModifiers(st)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    const put = (name: string, sig: string) => { local.set(name, (local.get(name) ?? '') + sig); if (exported) out.set(name, (out.get(name) ?? '') + sig); };
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) { if (ts.isIdentifier(d.name)) put(d.name.text, sigOf(d)); }
    else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) put(st.name.text, sigOf(st));
    else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const e of st.exportClause.elements) out.set(e.name.text, 'reexport:' + (st.moduleSpecifier ? (st.moduleSpecifier as import('typescript').StringLiteral).text : '') + ':' + (e.propertyName ?? e.name).text + ':' + (local.get((e.propertyName ?? e.name).text) ?? ''));
    } else if (ts.isExportAssignment(st)) out.set('default', norm(st.getText()));
  }
  return out;
}
// whether export X of gap module mod differs between M and G (new, removed or signature changed)
function exportChanged(mod: string, X: string): boolean {
  const fi = files.get(mod); if (!fi) return false;
  if (fi.m == null) return true;
  if (fi.g == null) return true;
  if (X === '*' ) return true;
  const g = exportSigs(fi.gsf, 'G:' + mod).get(X), m = exportSigs(fi.msf, 'M:' + mod).get(X);
  if (g === undefined && m === undefined) return true; // re-exported through export * or unknown: assume changed
  return g !== m;
}

// ---------- member keys ----------
const memberKeys = new Set<string>();
for (const p of files.keys()) {
  if (!(p === 'src/core/engine.ts' || p.startsWith('src/core/engine-members/'))) continue;
  for (const sf of [files.get(p)!.gsf, files.get(p)!.msf]) {
    if (!sf) continue;
    for (const st of sf.statements) if (ts.isInterfaceDeclaration(st) && (st.name.text === 'BrainEngine' || p.startsWith('src/core/engine-members/'))) for (const m of st.members) if (m.name) memberKeys.add(m.name.getText());
  }
}
console.error('member keys', memberKeys.size);
const memberHub = (p: string) => p.startsWith('src/') && hubs.has(p);

// ---------- nodes ----------
type Node = { id: string; own: number; a1: number; test: number; isTest: boolean; units: string[]; files: Set<string>; deps: Map<string, string>; float: boolean };
const nodes = new Map<string, Node>();
const node = (id: string, test: boolean) => { let n = nodes.get(id); if (!n) { n = { id, own: Infinity, a1: 0, test: 0, isTest: test, units: [], files: new Set(), deps: new Map(), float: true }; nodes.set(id, n); } return n; };
const unitNode = new Map<string, string>(); // `${path}\u0000${key}` -> node id
const topName = (key: string) => { const last = key.split(' / ').pop()!.replace(/#\d+$/, ''); const m = /^(?:function|class|interface|typealias|enum|module|var):([\w$,]+)$/.exec(last); return m ? m[1].split(',') : []; };
const isTopKey = (key: string) => !key.includes(' / ');
const lines = (s: string) => s.split('\n').length;
function changedLines(g: string, m: string): number { const ms = new Map<string, number>(); for (const l of m.split('\n')) ms.set(l.trim(), (ms.get(l.trim()) ?? 0) + 1); let c = 0; for (const l of g.split('\n')) { const k = l.trim(); const n = ms.get(k) ?? 0; if (n) ms.set(k, n - 1); else if (k) c++; } return c; }

// whole files
for (const p of status.keys()) {
  const lab = label.get(p);
  if (lab === 'TRUNK') continue;
  if (hubs.has(p)) continue;
  if (lab === 'HUNK' && !isTs(p)) continue; // non-TS hub: master version in every cut
  if (lab === 'HUNK' && isTs(p)) continue; // TS hub not cut by unit (deleted or listed elsewhere) - kept at master
  const n = node('F:' + p, isTest(p));
  n.files.add(p);
  if (lab && oidx.has(lab)) { n.own = oidx.get(lab)!; n.float = false; }
  if (isSourceLines(p)) n.a1 += added.get(p) ?? 0; else if (isTest(p)) n.test += added.get(p) ?? 0;
}
// hub units
let unitCount = 0;
for (const p of hubs) {
  const fi = files.get(p)!; const gt = fi.gt!, mt = fi.mt!;
  const test = isTest(p);
  const add = (key: string, leaf: string, gtext: string | null, mtext: string | null) => {
    const id = (!test && memberHub(p) && memberKeys.has(leaf)) ? 'B:' + leaf : 'U:' + p + '#' + key;
    const n = node(id, test); n.units.push(p + '\u0000' + key); n.files.add(p); unitNode.set(p + '\u0000' + key, id); unitCount++;
    if (storeHubs.has(p)) { const lab = label.get(p); if (lab && oidx.has(lab) && oidx.get(lab)! < n.own) { n.own = oidx.get(lab)!; n.float = false; } }
    const a = gtext == null ? 0 : mtext == null ? lines(gtext) : changedLines(gtext, mtext);
    if (test) n.test += a; else n.a1 += a;
  };
  for (const [k, u] of gt.units) { const mu = mt.units.get(k); if (mu && norm(mu.node.getText()) === norm(u.node.getText())) continue; add(k, u.leaf, u.node.getText(), mu ? mu.node.getText() : null); }
  for (const [k, mu] of mt.units) if (!gt.units.has(k) && !gt.containers.has(k)) add(k, mu.leaf, null, mu.node.getText());
  for (const [k, c] of gt.containers) if (k && !mt.containers.has(k) && !mt.units.has(k)) add(k + ' / #shell', '#shell', c.header, null);
}
console.error('nodes', nodes.size, 'units', unitCount);

// ---------- dependency extraction ----------
// a member edge counts only when the member's declaration (BrainEngine / engine-members interfaces) is new or changed
const isDeclFile = (p: string) => p === 'src/core/engine.ts' || p.startsWith('src/core/engine-members/');
const bundleKeys = new Set([...nodes.keys()].filter(k => k.startsWith('B:') && nodes.get(k)!.units.some(u => isDeclFile(u.split('\u0000')[0]))).map(k => k.slice(2)));
console.error('members with a new or changed declaration', bundleKeys.size);
const STRINGS_OFF = process.env.TEST_STRINGS === "0" ? /^(src\/core\/engine-sql\/|test\/|rust\/)/ : /^(src\/core\/engine-sql\/|rust\/)/; // test files: a string that names a changed member is a need
type Refs = { idents: Set<string>; props: Set<string>; strings: Set<string>; nsProps: Map<string, Set<string>>; dyn: string[] };
function refsOf(n: import('typescript').Node): Refs {
  const r: Refs = { idents: new Set(), props: new Set(), strings: new Set(), nsProps: new Map(), dyn: [] };
  const visit = (x: import('typescript').Node) => {
    if (ts.isImportDeclaration(x)) return;
    if (ts.isPropertyAccessExpression(x)) {
      r.props.add(x.name.text);
      if (ts.isIdentifier(x.expression)) { const s = r.nsProps.get(x.expression.text) ?? new Set(); s.add(x.name.text); r.nsProps.set(x.expression.text, s); }
    } else if (ts.isQualifiedName(x) && ts.isIdentifier(x.left)) { const s = r.nsProps.get(x.left.text) ?? new Set(); s.add(x.right.text); r.nsProps.set(x.left.text, s); }
    if (ts.isIdentifier(x)) r.idents.add(x.text);
    if ((ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) && ((x.parent && ts.isLiteralTypeNode(x.parent)) || !STRINGS_OFF.test(x.getSourceFile().fileName))) r.strings.add(x.text);
    if (ts.isCallExpression(x) && (x.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(x.expression) && x.expression.text === 'require')) && x.arguments[0] && ts.isStringLiteral(x.arguments[0])) {
      let p: import('typescript').Node = x.parent; while (p && (ts.isAwaitExpression(p) || ts.isParenthesizedExpression(p))) p = p.parent;
      const names: string[] = [];
      if (p && ts.isVariableDeclaration(p) && ts.isObjectBindingPattern(p.name)) for (const e of p.name.elements) names.push((e.propertyName ?? e.name).getText());
      else if (p && ts.isPropertyAccessExpression(p)) names.push(p.name.text);
      else if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) names.push('?' + p.name.text);
      if (!names.length) r.dyn.push(x.arguments[0].text + '#*');
      for (const nm of names) r.dyn.push(x.arguments[0].text + '#' + nm);
    }
    if (ts.isImportTypeNode(x) && ts.isLiteralTypeNode(x.argument) && ts.isStringLiteral(x.argument.literal)) r.dyn.push(x.argument.literal.text + (x.qualifier ? '#' + x.qualifier.getText() : ''));
    x.forEachChild(visit);
  };
  visit(n);
  return r;
}
// node that carries export X of module mod (null when the module's master version already has it)
// a store-members or engine-sql hub: naming an interface needs all its members (a field read needs the field's unit)
const wholeType = (mod: string, k: string): string[] => {
  if (!(mod.startsWith('src/core/rust-engine/store-members/') || mod.startsWith('src/core/engine-sql/')) || !k.startsWith('interface:')) return [];
  const out: string[] = []; for (const [u] of files.get(mod)!.gt!.units) if (u.startsWith(k + ' / ')) { const id = unitNode.get(mod + '\u0000' + u); if (id) out.push(id); }
  return out;
};
function exportNode(mod: string, X: string): string[] {
  const fi = files.get(mod); if (!fi) return [];
  if (!hubs.has(mod)) return exportChanged(mod, X) ? ['F:' + mod] : [];
  // hub: the unit declaring X
  const out: string[] = [];
  const gt = fi.gt!;
  for (const [k] of gt.units) if (isTopKey(k) && topName(k).includes(X)) { const id = unitNode.get(mod + '\u0000' + k); if (id) out.push(id); }
  for (const [k] of gt.containers) if (isTopKey(k) && topName(k).includes(X)) { const id = unitNode.get(mod + '\u0000' + k + ' / #shell'); if (id) out.push(id); out.push(...wholeType(mod, k)); }
  if (!out.length) for (const [k] of gt.units) if (k.startsWith('reexport:')) { const id = unitNode.get(mod + '\u0000' + k); if (id && k.includes(X)) out.push(id); }
  return out;
}
// units of a hub module that remove export X (master has it, the merged text does not)
function removedExportNodes(mod: string, X: string): string[] {
  const fi = files.get(mod); if (!fi || !hubs.has(mod)) return [];
  const out: string[] = [];
  for (const [k] of fi.mt!.units) if (isTopKey(k) && topName(k).includes(X) && !fi.gt!.units.has(k)) { const id = unitNode.get(mod + '\u0000' + k); if (id) out.push(id); }
  return out;
}
const classMemberIx = new WeakMap<object, Map<string, string[]>>();
function depsFromRefs(p: string, r: Refs, imports: import('typescript').Statement[], self: string, sameFile: Tree | undefined, why: string): Map<string, string> {
  const out = new Map<string, string>();
  const add = (id: string, w: string) => { if (id !== self && nodes.has(id) && !out.has(id)) out.set(id, w); };
  for (const s of importSpecs(p, imports, exists)) {
    if (s.kind === 'side') { if (files.has(s.module) && status.get(s.module) === 'A') add('F:' + s.module, 'side import ' + s.module); continue; }
    if (!r.idents.has(s.local)) continue;
    if (s.kind === 'namespace') {
      const used = r.nsProps.get(s.local);
      if (used) for (const X of used) for (const id of exportNode(s.module, X)) add(id, `import ${X} from ${s.module}`);
      else if (files.has(s.module) && !hubs.has(s.module)) add('F:' + s.module, `import * from ${s.module}`);
      continue;
    }
    for (const id of exportNode(s.module, s.imported)) add(id, `import ${s.imported} from ${s.module}`);
    // X.p where X is an object/class container of a hub module: the unit for p
    const used = r.nsProps.get(s.local);
    if (used && hubs.has(s.module)) {
      const gt = files.get(s.module)!.gt!;
      for (const [ck] of gt.containers) if (topName(ck).includes(s.imported)) for (const pname of used) { const id = unitNode.get(s.module + '\u0000' + ck + ' / ' + pname); if (id) add(id, `${s.imported}.${pname} from ${s.module}`); }
    }
  }
  for (const d of r.dyn) {
    const [spec, q0] = d.split('#'); const mod = resolveSpec(p, spec, exists); if (!mod || !files.has(mod)) continue;
    let qs: string[] = [];
    if (q0 && q0.startsWith('?')) { const ns = r.nsProps.get(q0.slice(1)); qs = ns ? [...ns] : ['*']; } else qs = [q0 || '*'];
    for (const q of qs) {
      if (hubs.has(mod)) { if (q !== '*') for (const id of exportNode(mod, q)) add(id, `import(${spec}).${q}`); continue; }
      if (status.get(mod) === 'A' || (q !== '*' && exportChanged(mod, q))) add('F:' + mod, `import(${spec}).${q}`);
    }
  }
  if (sameFile) for (const [k] of sameFile.units) for (const nm of topName(k)) if (r.idents.has(nm)) { const id = unitNode.get(p + '\u0000' + k); if (id) add(id, `same-file ${nm}`); }
  // this.x inside a class: the same-file class member unit named x (both engines' private helpers)
  if (sameFile) { let ix = classMemberIx.get(sameFile); if (!ix) { ix = new Map(); for (const [k] of sameFile.units) { if (!k.startsWith('class:')) continue; const last = k.split(' / ').pop()!.replace(/#\d+$/, ''); if (/^[\w$]+$/.test(last)) { const a = ix.get(last) ?? []; a.push(k); ix.set(last, a); } } classMemberIx.set(sameFile, ix); }
    for (const P of r.props) for (const k of ix.get(P) ?? []) { const id = unitNode.get(p + '\u0000' + k); if (id && !id.startsWith('B:')) add(id, `same-class this.${P}`); } }
  if (sameFile) for (const [k] of sameFile.containers) for (const nm of topName(k)) if (r.idents.has(nm)) { const id = unitNode.get(p + '\u0000' + k + ' / #shell'); if (id) add(id, `same-file ${nm}`); if (isTopKey(k)) for (const t of wholeType(p, k)) add(t, `same-file ${nm} members`); }
  for (const K of r.props) if (bundleKeys.has(K)) add('B:' + K, `member ${K}`);
  for (const K of r.strings) if (bundleKeys.has(K)) add('B:' + K, `member ${K} (named in a string)`);
  return out;
}
let edgeCount = 0;
for (const [p, fi] of files) {
  if (fi.g == null || !fi.gsf) continue;
  if (!hubs.has(p)) {
    const id = 'F:' + p; const n = nodes.get(id); if (!n) continue;
    const imps = fi.gsf.statements.filter(s => ts.isImportDeclaration(s));
    // re-exports are imports too
    const r = refsOf(fi.gsf);
    for (const st of fi.gsf.statements) if (ts.isExportDeclaration(st) && st.moduleSpecifier) {
      const mod = resolveSpec(p, (st.moduleSpecifier as import('typescript').StringLiteral).text, exists);
      if (mod && files.has(mod)) { if (st.exportClause && ts.isNamedExports(st.exportClause)) for (const e of st.exportClause.elements) for (const x of exportNode(mod, (e.propertyName ?? e.name).text)) { if (!n.deps.has(x) && x !== id) n.deps.set(x, 're-export'); } else if (!hubs.has(mod)) n.deps.set('F:' + mod, 'export *'); }
    }
    for (const [d, w] of depsFromRefs(p, r, imps, id, undefined, '')) if (!n.deps.has(d)) n.deps.set(d, w);
    edgeCount += n.deps.size;
  } else {
    const gt = fi.gt!;
    const imps = gt.imports;
    for (const [k, u] of gt.units) {
      const id = unitNode.get(p + '\u0000' + k); if (!id) continue;
      const n = nodes.get(id)!;
      for (const [d, w] of depsFromRefs(p, refsOf(u.node), imps, id, gt, '')) if (!n.deps.has(d)) n.deps.set(d, w);
      if (k.startsWith('reexport:')) { const st = u.node as import('typescript').ExportDeclaration; const mod = st.moduleSpecifier ? resolveSpec(p, (st.moduleSpecifier as import('typescript').StringLiteral).text, exists) : null; if (mod && files.has(mod) && !hubs.has(mod)) n.deps.set('F:' + mod, 're-export'); }
    }
    for (const [k, c] of gt.containers) {
      const id = unitNode.get(p + '\u0000' + k + ' / #shell'); if (!id) continue;
      // a shell needs what its header names (type annotation, satisfies, heritage handled as children)
      const n = nodes.get(id)!; const r = refsOf(c.node);
      // only header identifiers: drop identifiers that appear only inside children
      for (const [d, w] of depsFromRefs(p, r, imps, id, gt, '')) if (!d.startsWith('B:') && !n.deps.has(d)) n.deps.set(d, w);
    }
  }
}
// child units need their container's shell
for (const [p, fi] of files) {
  if (!hubs.has(p)) continue;
  for (const [k, u] of fi.gt!.units) {
    const id = unitNode.get(p + '\u0000' + k); if (!id || !u.container) continue;
    let c = u.container;
    while (c) { const sh = unitNode.get(p + '\u0000' + c + ' / #shell'); if (sh && sh !== id) { nodes.get(id)!.deps.set(sh, 'container ' + c); } const i = c.lastIndexOf(' / '); c = i < 0 ? '' : c.slice(0, i); }
  }
}
// store-members / engine-sql hubs: a top-level literal or interface lands whole (an array or object literal cut by element
// types as [] or {}, and a mapped-type object needs every key), so its changed units form one ring
let atomicEdges = 0;
for (const [p, fi] of files) {
  if (!hubs.has(p) || p === 'src/core/rust-engine/store-members/index.ts' || !(p.startsWith('src/core/rust-engine/store-members/') || p.startsWith('src/core/engine-sql/'))) continue;
  const groups = new Map<string, string[]>();
  for (const [k] of fi.gt!.units) {
    const top = k.split(' / ')[0]; if (!(top.startsWith('var:') || top.startsWith('interface:') || top.startsWith('class:') || top.startsWith('typealias:')) || top === k) continue;
    const id = unitNode.get(p + '\u0000' + k); if (!id) continue;
    const a = groups.get(top) ?? []; if (!a.includes(id)) a.push(id); groups.set(top, a);
  }
  for (const [top, ids] of groups) {
    const sh = unitNode.get(p + '\u0000' + top + ' / #shell'); if (sh && !ids.includes(sh)) ids.push(sh);
    if (ids.length < 2) continue;
    for (let i = 0; i < ids.length; i++) { const a = nodes.get(ids[i])!, b = ids[(i + 1) % ids.length]; if (a.id !== b && !a.deps.has(b)) { a.deps.set(b, `atomic ${top}`); atomicEdges++; } }
  }
}
console.error('atomic container edges', atomicEdges);
// same-file name pairing and removals: a declaration removed (M-only unit) lands with any new unit of the same name,
// and no earlier than every changed unit whose master text still uses the name.
let pairEdges = 0;
for (const p of hubs) {
  const fi = files.get(p)!; const gt = fi.gt!, mt = fi.mt!;
  const nameNodes = new Map<string, { removed: string[]; added: string[] }>();
  const slot = (nm: string) => nameNodes.get(nm) ?? nameNodes.set(nm, { removed: [], added: [] }).get(nm)!;
  for (const [k] of mt.units) if (!gt.units.has(k) && !gt.containers.has(k) && isTopKey(k)) { const id = unitNode.get(p + '\u0000' + k); if (id) for (const nm of topName(k)) slot(nm).removed.push(id); }
  for (const [k] of mt.containers) if (k && isTopKey(k) && !gt.containers.has(k) && !gt.units.has(k)) { /* removed container: its children are M-only units */ for (const nm of topName(k)) for (const [ck] of mt.units) if (ck.startsWith(k + ' / ')) { const id = unitNode.get(p + '\u0000' + ck); if (id) slot(nm).removed.push(id); } }
  for (const [k] of gt.units) if (isTopKey(k)) { const id = unitNode.get(p + '\u0000' + k); if (id) for (const nm of topName(k)) slot(nm).added.push(id); }
  for (const [k] of gt.containers) if (k && isTopKey(k)) { const id = unitNode.get(p + '\u0000' + k + ' / #shell'); if (id) for (const nm of topName(k)) slot(nm).added.push(id); }
  const removedNames = [...nameNodes].filter(([, v]) => v.removed.length);
  for (const [nm, v] of removedNames) {
    for (const r of v.removed) for (const a of v.added) if (a !== r) { nodes.get(r)!.deps.set(a, `pair: ${nm} replaced in ${p}`); nodes.get(a)!.deps.set(r, `pair: ${nm} replaced in ${p}`); pairEdges += 2; }
  }
  if (!removedNames.length) continue;
  const re = new RegExp('\\b(' + removedNames.map(([nm]) => nm.replace(/\$/g, '\\$')).join('|') + ')\\b');
  for (const [k, mu] of mt.units) {
    const id = unitNode.get(p + '\u0000' + k); if (!id) continue; // unchanged unit: its master text equals its merged text
    const t = mu.node.getText(); const m = re.exec(t); if (!m) continue;
    const ids = refsOf(mu.node).idents;
    for (const [nm, v] of removedNames) if (ids.has(nm)) for (const r of v.removed) if (r !== id) { nodes.get(r)!.deps.set(id, `removal: master ${k} uses ${nm}`); pairEdges++; }
  }
}
// spread: the children of a table land no earlier than the unit that spreads the table into its composite
const spreadOf = new Map<string, string[]>();
for (const p of hubs) for (const [k] of files.get(p)!.gt!.units) { const leaf = k.split(' / ').pop()!; if (leaf.startsWith('...')) { const id = unitNode.get(p + '\u0000' + k); if (id) (spreadOf.get(leaf.slice(3)) ?? spreadOf.set(leaf.slice(3), []).get(leaf.slice(3))!).push(id); } }
for (const p of hubs) for (const [k] of files.get(p)!.gt!.units) {
  if (!k.includes(' / ')) continue; const top = topName(k.split(' / ')[0]);
  for (const nm of top) for (const sp of spreadOf.get(nm) ?? []) { const id = unitNode.get(p + '\u0000' + k); if (id && id !== sp) { nodes.get(id)!.deps.set(sp, `spread ...${nm}`); pairEdges++; } }
}
console.error('pair/removal/spread edges', pairEdges);
// BrainEngine heritage: an engine-members interface lands with the BrainEngine "extends" entry that adds it
for (const p of hubs) {
  if (!p.startsWith('src/core/engine-members/')) continue;
  for (const [k] of files.get(p)!.gt!.containers) {
    const m = /^interface:(\w+)$/.exec(k); if (!m) continue;
    const her = unitNode.get('src/core/engine.ts\u0000interface:BrainEngine / extends:' + m[1]);
    const sh = unitNode.get(p + '\u0000' + k + ' / #shell');
    if (her && sh) { nodes.get(sh)!.deps.set(her, 'BrainEngine extends ' + m[1]); nodes.get(her)!.deps.set(sh, 'BrainEngine extends ' + m[1]); }
    if (her) for (const [uk] of files.get(p)!.gt!.units) if (uk.startsWith(k + ' / ')) { const id = unitNode.get(p + '\u0000' + uk); if (id && id !== her) nodes.get(id)!.deps.set(her, 'BrainEngine extends ' + m[1]); }
  }
}
// serving: a store-members file that serves member K needs K declared (rule 3); handled by string/keyof refs above.

// ---------- Rust napi edges ----------
const camel = (s: string) => s.split('_').map((x, i) => i ? x[0]?.toUpperCase() + x.slice(1) : x).join('');
const rustFiles = [...status.keys()].filter(p => p.startsWith('rust/') && p.endsWith('.rs') && nodes.has('F:' + p));
const newFns = new Map<string, Set<string>>();
for (const p of rustFiles) {
  const g = read(GT, p) ?? '', m = read(MT, p) ?? '';
  const gf = new Set([...g.matchAll(/^\s*pub(?:\(crate\))?\s+(?:async\s+)?fn\s+([a-z_0-9]+)/gm)].map(x => x[1]));
  const mf = new Set([...m.matchAll(/^\s*pub(?:\(crate\))?\s+(?:async\s+)?fn\s+([a-z_0-9]+)/gm)].map(x => x[1]));
  newFns.set(p, new Set([...gf].filter(f => !mf.has(f))));
}
const napi = rustFiles.filter(p => p.includes('/gbrain-napi/'));
const tsTexts = [...files.values()].filter(f => f.g && nodes.has('F:' + f.p)).map(f => [f.p, f.g!] as const);
for (const nf of napi) {
  for (const fn of newFns.get(nf) ?? []) {
    const c = camel(fn); const re = new RegExp(`\\b${c}\\b`);
    for (const [p, t] of tsTexts) if (re.test(t)) { nodes.get('F:' + p)!.deps.set('F:' + nf, 'napi ' + c); edgeCount++; }
    for (const p of hubs) { const fi = files.get(p)!; for (const [k, u] of fi.gt!.units) { const id = unitNode.get(p + '\u0000' + k); if (id && re.test(u.node.getText())) nodes.get(id)!.deps.set('F:' + nf, 'napi ' + c); } }
  }
  const nt = read(GT, nf) ?? '';
  for (const s of rustFiles) if (!napi.includes(s)) for (const f of newFns.get(s) ?? []) if (new RegExp(`\\b${f}\\b`).test(nt)) { nodes.get('F:' + nf)!.deps.set('F:' + s, 'rust fn ' + f); break; }
}

// ---------- Rust item edges (mod/use): a changed .rs file that names an item new in another changed .rs file needs it ----------
{
  const ITEM = /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|const|static|type)\s+([A-Za-z_][A-Za-z_0-9]*)/gm;
  const MACRO = /^\s*macro_rules!\s*([A-Za-z_][A-Za-z_0-9]*)/gm;
  const itemsOf = (t: string) => {
    const out = new Map<string, string>();
    for (const re of [ITEM, MACRO]) for (const m of t.matchAll(re)) {
      const i = m.index!; const hdr = m[0];
      let end: number;
      if (/\b(struct|enum|trait)\s/.test(hdr) || hdr.includes('macro_rules')) { const b = t.indexOf('\n}', i); const semi = t.indexOf(';', i); const brace = t.indexOf('{', i); end = (brace < 0 || (semi >= 0 && semi < brace)) ? semi : b; }
      else { const brace = t.indexOf('{', i); const semi = t.indexOf(';', i); end = brace < 0 ? semi : semi < 0 ? brace : Math.min(brace, semi); }
      out.set(m[1], (out.get(m[1]) ?? '') + norm(t.slice(i, end < 0 ? undefined : end)));
    }
    return out;
  };
  const rsAll = [...status.keys()].filter(p => p.endsWith('.rs') && nodes.has('F:' + p));
  const gTxt = new Map(rsAll.map(p => [p, read(GT, p) ?? ''] as const));
  // names already used anywhere in master's Rust tree are not new identifiers
  const masterWords = new Set<string>();
  { const ls = Bun.spawnSync(['git', '-C', MT, 'ls-files', '--', 'rust/*.rs']).stdout.toString().split('\n').filter(Boolean);
    for (const p of ls) for (const w of (read(MT, p) ?? '').match(/[A-Za-z_][A-Za-z_0-9]*/g) ?? []) masterWords.add(w); }
  console.error('master rust words', masterWords.size);
  let r1 = 0, r2 = 0, r3 = 0;
  const wordsOf = new Map(rsAll.map(p => [p, new Set(gTxt.get(p)!.replace(/\/\/[^\n]*/g, '').match(/[A-Za-z_][A-Za-z_0-9]*/g) ?? [])] as const));
  const isNapi = (p: string) => p.includes('/gbrain-napi/');
  const canUse = (F: string, S: string) => !(isNapi(S) && !isNapi(F)) && !(S.includes('/tests/') && !F.includes('/tests/'));
  for (const S of rsAll) {
    const gi = itemsOf(gTxt.get(S)!), mi = itemsOf(read(MT, S) ?? '');
    for (const [name, sig] of gi) {
      const isNew = !mi.has(name);
      if (isNew && name.length >= 4 && !masterWords.has(name)) {
        for (const F of rsAll) if (F !== S && canUse(F, S) && wordsOf.get(F)!.has(name)) { const n = nodes.get('F:' + F)!; if (!n.deps.has('F:' + S)) { n.deps.set('F:' + S, 'rust item ' + name); r1++; } }
      } else if (!isNew && mi.get(name) !== sig && name.length >= 4 && !/^(new|default|from|into|fmt|drop|clone|eq|hash)$/.test(name)) {
        // R2: an item whose signature changed: changed files that name it move with it
        for (const F of rsAll) if (F !== S && canUse(F, S) && wordsOf.get(F)!.has(name)) {
          const a = nodes.get('F:' + F)!, b = nodes.get('F:' + S)!;
          if (!a.deps.has('F:' + S)) { a.deps.set('F:' + S, 'rust changed item ' + name); r2++; }
          if (!b.deps.has('F:' + F)) { b.deps.set('F:' + F, 'rust changed item ' + name + ' (caller)'); r2++; }
        }
      }
    }
    // R3: a new `mod x;` needs x.rs / x/mod.rs when that file is in the gap
    const gm = new Set([...gTxt.get(S)!.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([a-z_0-9]+)\s*;/gm)].map(m => m[1]));
    const mm = new Set([...(read(MT, S) ?? '').matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([a-z_0-9]+)\s*;/gm)].map(m => m[1]));
    const dir = S.replace(/\/[^/]+$/, ''), stem = S.replace(/^.*\//, '').replace(/\.rs$/, '');
    const base = /^(lib|main|mod)$/.test(stem) ? dir : dir + '/' + stem;
    for (const x of gm) if (!mm.has(x)) for (const c of [`${base}/${x}.rs`, `${base}/${x}/mod.rs`]) if (nodes.has('F:' + c)) { nodes.get('F:' + S)!.deps.set('F:' + c, 'rust mod ' + x); nodes.get('F:' + c)!.deps.set('F:' + S, 'rust mod parent ' + x + ' (child compiles only once the parent declares it)'); r3 += 2; }
  }
  console.error('rust item edges', r1, 'changed-item edges', r2, 'mod edges', r3);
}

// ---------- member bundles carry their implementation: the store-members file and its STORE_MEMBERS entry ----------
{
  const SMI = 'src/core/rust-engine/store-members/index.ts';
  const idx = read(GT, SMI) ?? '';
  const alias = new Map<string, string>(); // store-members path -> STORE_MEMBERS spread name
  for (const m of idx.matchAll(/import \* as (\w+) from '\.\/([^']+)'/g)) alias.set('src/core/rust-engine/store-members/' + m[2], m[1]);
  for (const m of idx.matchAll(/const \{[^}]*\.\.\.(\w+)\s*\}\s*=\s*(\w+);/g)) for (const [p, a] of alias) if (a === m[2]) alias.set(p, m[1]);
  let be = 0;
  for (const [p, fi] of files) {
    if (!p.startsWith('src/core/rust-engine/store-members/') || p === SMI || !fi.gsf) continue;
    const served = [...exportSigs(fi.gsf, 'G:' + p).keys()].filter(k => bundleKeys.has(k));
    if (!served.length) continue;
    const targets: string[] = [];
    // a unit-cut file: each member's own unit is already inside its bundle; a whole file joins the bundle
    if (!hubs.has(p) && nodes.has('F:' + p)) targets.push('F:' + p);
    // a unit-cut file: the member's wrapper unit (export const K / export function K) lands at or before its bundle
    const wrap = (K: string) => hubs.has(p) ? [unitNode.get(p + '\u0000var:' + K), unitNode.get(p + '\u0000function:' + K)].filter((x): x is string => !!x) : [];
    const a = alias.get(p);
    const spread = a ? unitNode.get(SMI + '\u0000var:STORE_MEMBERS / ...' + a) : undefined;
    if (spread) {
      targets.push(spread);
      // a new unit-cut file must exist when its spread lands: the spread lands with the file's first served member
      if (hubs.has(p) && status.get(p) === 'A') { const k0 = [...fi.gt!.units.keys()].map(k => unitNode.get(p + '\u0000' + k)).find(id => id && served.some(K => wrap(K).includes(id))); if (k0 && !nodes.get(spread)!.deps.has(k0)) { nodes.get(spread)!.deps.set(k0, `spread ...${a} needs a unit of ${p}`); be++; } }
    }
    for (const K of served) { const n = nodes.get('B:' + K)!; for (const t of [...targets, ...wrap(K)]) if (t !== n.id && !n.deps.has(t)) { n.deps.set(t, `implementation of ${K} (${p})`); be++; } }
  }
  console.error('bundle implementation edges', be);
}

// ---------- compat (reverse) edges: a change that breaks a master-version caller lands no earlier than that caller ----------
let compat = 0;
const callerNodes = (p: string, pred: (n: import('typescript').Node) => boolean): string[] => {
  const fi = files.get(p)!;
  if (!hubs.has(p)) return nodes.has('F:' + p) ? ['F:' + p] : [];
  const out: string[] = [];
  for (const [k, mu] of fi.mt!.units) { const id = unitNode.get(p + '\u0000' + k); if (id && pred(mu.node)) out.push(id); }
  return out;
};
const ifaceChanged = new Set<string>();
const COMPAT_ALL = process.env.COMPAT_ALL === '1';
const gMemberKeys = new Set<string>();
for (const p of files.keys()) { if (!(p === 'src/core/engine.ts' || p.startsWith('src/core/engine-members/'))) continue; const sf = files.get(p)!.gsf; if (sf) for (const st of sf.statements) if (ts.isInterfaceDeclaration(st)) for (const m of st.members) if (m.name) gMemberKeys.add(m.name.getText()); }
for (const K of bundleKeys) {
  const n = nodes.get('B:' + K)!;
  if (!COMPAT_ALL && gMemberKeys.has(K)) continue;
  for (const u of n.units) { const [p] = u.split('\u0000'); if (p === 'src/core/engine.ts' || p.startsWith('src/core/engine-members/')) ifaceChanged.add(K); }
}
for (const [p, fi] of files) {
  if (!fi.msf || fi.m == null) continue;
  const isHub = hubs.has(p);
  const imps = isHub ? fi.mt!.imports : fi.msf.statements.filter(s => ts.isImportDeclaration(s));
  for (const s of importSpecs(p, imps, exists)) {
    if (s.kind !== 'named' && s.kind !== 'default') continue;
    if (!files.has(s.module) || files.get(s.module)!.m == null) continue;
    if (!exportChanged(s.module, s.imported)) continue;
    { const fm = files.get(s.module)!; if (fm.g != null && exportSigs(fm.gsf, 'G:' + s.module).has(s.imported) && !COMPAT_ALL) continue; }
    // a gap file whose G version still imports X unchanged compiles with the new X only if its own G version is in the cut
    const targets = [...exportNode(s.module, s.imported), ...removedExportNodes(s.module, s.imported)];
    const fiMod = files.get(s.module)!;
    if (fiMod.g == null && nodes.has('F:' + s.module)) targets.push('F:' + s.module);
    const callers = callerNodes(p, n => new RegExp(`\\b${s.local}\\b`).test(n.getText()));
    for (const t of targets) for (const c of callers) if (t !== c && nodes.has(t)) { const tn = nodes.get(t)!; if (!tn.deps.has(c)) { tn.deps.set(c, `compat: master ${p} uses ${s.imported}`); compat++; } }
  }
  // members whose declaration changed
  const mprops = refsOf(fi.msf).props;
  for (const K of mprops) if (ifaceChanged.has(K)) {
    const callers = callerNodes(p, n => n.getText().includes('.' + K));
    const t = 'B:' + K; const tn = nodes.get(t)!;
    for (const c of callers) if (c !== t && !tn.deps.has(c)) { tn.deps.set(c, `compat: master ${p} calls ${K}`); compat++; }
  }
}
console.error('edges', edgeCount, 'compat', compat);

writeFileSync(process.env.GRAPH_OUT ?? `${W}/graph.json`, JSON.stringify({ ORDER, nodes: [...nodes.values()].map(n => ({ id: n.id, own: Number.isFinite(n.own) ? n.own : null, a1: n.a1, test: n.test, isTest: n.isTest, files: [...n.files], units: n.units, deps: [...n.deps] })), unitNode: [...unitNode], hubs: [...hubs] }));
console.error('wrote graph.json');
// providers: gap files at master whose exported surface changed (for the compat probes)
{
  const prov: string[] = [];
  for (const [p, fi] of files) {
    if (fi.m == null) continue;
    if (fi.g == null) { prov.push(p); continue; }
    const gs = exportSigs(fi.gsf, 'G:' + p), ms = exportSigs(fi.msf, 'M:' + p);
    let ch = false; for (const [k, v] of ms) if (gs.get(k) !== v) { ch = true; break; }
    if (ch || hubs.has(p)) prov.push(p);
  }
  writeFileSync(`${W}/providers.txt`, prov.join('\n') + '\n');
  console.error('providers', prov.length);
}
