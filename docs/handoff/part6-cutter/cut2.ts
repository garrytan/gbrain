// Unit-level cut: target = base + owned files of the new PR(s) + every gap unit those need (pulled forward), recursively.
// usage: bun cut2.ts --base <rev> --own 6.1[,..] --out <worktree> [--report f] [--moves tsv]
import { ts, show, lsTree, parse, resolveModule, exportsOf, readJson } from './lib.ts';
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const GAP = args.get('gap') ?? readFileSync('/var/tmp/p6/gap.sha', 'utf8').trim();
const BASE = args.get('base')!;
const OWN = new Set(args.get('own')!.split(','));
const OUT = args.get('out')!;

type PRs = Record<string, { src: string[][]; test: string[][]; other: string[][] }>;
const prs = readJson<PRs>('/var/tmp/p6/prs.json');
const hubInfo = readJson<{ hub: string[]; trunk: string[] }>('/var/tmp/p6/hub.json');
const owner = new Map<string, string>();
for (const [id, p] of Object.entries(prs)) for (const sec of ['src', 'test', 'other'] as const) for (const f of p[sec]) owner.set(f[0], id);
if (args.get('moves') && existsSync(args.get('moves')!)) for (const l of readFileSync(args.get('moves')!, 'utf8').split('\n')) { const [f, o] = l.split('\t'); if (f && o && !f.startsWith('#')) owner.set(f, o.trim()); }
const gapFiles = lsTree(GAP), baseFiles = lsTree(BASE);
const HUBS = new Set(hubInfo.hub);
const isTs = (f: string) => /\.(ts|tsx)$/.test(f);
const ownedFiles = [...owner].filter(([, o]) => OWN.has(o)).map(([f]) => f);
// Files whose units carry member rows (declarations, implementations, classification and access lists).
const MEMBER_FILES = new Set([...gapFiles].filter(f => isTs(f) && (HUBS.has(f) || f.startsWith('src/core/engine-members/') || f.startsWith('src/core/rust-engine/members/') || f === 'src/core/statement-deadline.ts') && f.startsWith('src/')));

// ---------- units ----------
type U = { id: string; file: string; key: string; node: ts.Node; list: boolean; parent: U | null; kids: U[] | null };
const unitsByFile = new Map<string, Map<string, U>>(); // gap units
const baseUnitsByFile = new Map<string, Map<string, U>>();
const sfCache = new Map<string, ts.SourceFile>();
function sfOf(rev: string, f: string): ts.SourceFile | null {
  const k = rev + ':' + f; if (sfCache.has(k)) return sfCache.get(k)!;
  const t = show(rev, f); const s = t == null ? null : parse(f, t); if (s) sfCache.set(k, s); return s;
}
function declNames(st: ts.Node): string[] {
  if (ts.isVariableStatement(st)) return st.declarationList.declarations.flatMap(d => ts.isIdentifier(d.name) ? [d.name.text] : []);
  const n = (st as { name?: ts.Node }).name; return n && ts.isIdentifier(n) ? [n.text] : [];
}
function unwrap(e: ts.Expression | undefined): ts.Node | null {
  while (e) {
    if (ts.isArrayLiteralExpression(e) || ts.isObjectLiteralExpression(e)) return e;
    if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e)) { e = e.expression; continue; }
    if ((ts.isNewExpression(e) || ts.isCallExpression(e)) && e.arguments?.length) { e = e.arguments.find(x => ts.isArrayLiteralExpression(x) || ts.isObjectLiteralExpression(x)); continue; }
    return null;
  }
  return null;
}
function container(n: ts.Node): ts.Node | null {
  if (ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n)) return n;
  if (ts.isVariableStatement(n) && n.declarationList.declarations.length === 1) return unwrap(n.declarationList.declarations[0].initializer);
  if (ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type)) return n.type;
  if (ts.isPropertyAssignment(n)) return unwrap(n.initializer);
  return null;
}
function stmtKey(st: ts.Node): string {
  if (ts.isImportDeclaration(st)) return 'import:' + (st.moduleSpecifier as ts.StringLiteral).text + ':' + (st.importClause?.isTypeOnly ? 't' : 'v') + (st.importClause?.namedBindings && ts.isNamespaceImport(st.importClause.namedBindings) ? '*' + st.importClause.namedBindings.name.text : '') + (st.importClause?.name ? 'd' + st.importClause.name.text : '');
  if (ts.isExportDeclaration(st)) return 'export:' + st.getText().slice(0, 300);
  const dn = declNames(st);
  if (dn.length) return ts.SyntaxKind[st.kind] + ':' + dn.join(',');
  if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression)) { const a = st.expression.arguments[0]; return 'call:' + st.expression.expression.getText() + ':' + (a && ts.isStringLiteralLike(a) ? a.text : a?.getText().slice(0, 120)); }
  return 'stmt:' + st.getText().slice(0, 300);
}
function childKey(m: ts.Node): string {
  if (ts.isStringLiteralLike(m)) return 'e:' + m.text;
  const nm = (m as { name?: ts.Node }).name;
  if (nm && (ts.isIdentifier(nm) || ts.isStringLiteral(nm) || ts.isPrivateIdentifier(nm))) return 'k:' + (nm as ts.Identifier).text;
  if (ts.isConstructorDeclaration(m)) return 'k:constructor';
  return 'x:' + m.getText().slice(0, 300);
}
function buildUnits(file: string, sf: ts.SourceFile): Map<string, U> {
  const all = new Map<string, U>();
  const add = (u: U) => { let k = u.id, i = 1; while (all.has(k)) k = `${u.id}#${i++}`; u.id = k; u.key = k.slice(file.length + 2); all.set(k, u); return u; };
  for (const st of sf.statements) {
    const u = add({ id: `${file}::${stmtKey(st)}`, file, key: '', node: st, list: false, parent: null, kids: null });
    const c = container(st);
    if (c) {
      u.kids = [];
      const members: readonly ts.Node[] = ts.isArrayLiteralExpression(c) ? c.elements : ts.isObjectLiteralExpression(c) ? c.properties : (c as ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeLiteralNode).members;
      for (const m of members) u.kids.push(add({ id: `${u.id}/${childKey(m)}`, file, key: '', node: m, list: ts.isArrayLiteralExpression(c) || ts.isObjectLiteralExpression(c), parent: u, kids: null }));
    }
  }
  return all;
}
function gapUnits(f: string): Map<string, U> { let m = unitsByFile.get(f); if (!m) { const s = sfOf(GAP, f); m = s ? buildUnits(f, s) : new Map(); unitsByFile.set(f, m); } return m; }
function baseUnits(f: string): Map<string, U> { let m = baseUnitsByFile.get(f); if (!m) { const s = sfOf(BASE, f); m = s ? buildUnits(f, s) : new Map(); baseUnitsByFile.set(f, m); } return m; }

// ---------- indexes ----------
const baseMembers = new Set<string>();
for (const f of [...baseFiles].filter(f => f === 'src/core/engine.ts' || f.startsWith('src/core/engine-members/'))) {
  const s = sfOf(BASE, f); if (!s) continue;
  for (const st of s.statements) if (ts.isInterfaceDeclaration(st) && (f !== 'src/core/engine.ts' || st.name.text === 'BrainEngine')) for (const m of st.members) if (m.name && ts.isIdentifier(m.name)) baseMembers.add(m.name.text);
}
const gapMembers = new Set<string>();
for (const f of [...gapFiles].filter(f => f === 'src/core/engine.ts' || f.startsWith('src/core/engine-members/'))) {
  const s = sfOf(GAP, f)!; for (const st of s.statements) if (ts.isInterfaceDeclaration(st) && (f !== 'src/core/engine.ts' || st.name.text === 'BrainEngine')) for (const m of st.members) if (m.name && ts.isIdentifier(m.name)) gapMembers.add(m.name.text);
}
const newMembers = new Set([...gapMembers].filter(m => !baseMembers.has(m)));
const memberUnits = new Map<string, U[]>();
for (const f of MEMBER_FILES) for (const u of gapUnits(f).values()) if (u.parent) {
  const n = u.key.split('/').pop()!.replace(/^(k|e):/, '').replace(/#\d+$/, '');
  if (newMembers.has(n)) { const l = memberUnits.get(n) ?? []; l.push(u); memberUnits.set(n, l); }
}
const baseExports = new Map<string, Set<string>>();
function baseExp(f: string): Set<string> { let s = baseExports.get(f); if (!s) { s = exportsOf(f, show(BASE, f)); baseExports.set(f, s); } return s; }
function exportUnit(f: string, name: string): U | null {
  for (const u of gapUnits(f).values()) if (!u.parent) { if (declNames(u.node).includes(name)) return u; }
  for (const u of gapUnits(f).values()) if (!u.parent && ts.isExportDeclaration(u.node) && u.node.exportClause && ts.isNamedExports(u.node.exportClause) && u.node.exportClause.elements.some(e => e.name.text === name)) return u;
  return null;
}
const importMaps = new Map<string, Map<string, [string, string]>>();
function importMap(f: string): Map<string, [string, string]> {
  let m = importMaps.get(f); if (m) return m; m = new Map();
  const s = sfOf(GAP, f)!;
  for (const st of s.statements) if (ts.isImportDeclaration(st) && st.importClause) {
    const mod = resolveModule(f, (st.moduleSpecifier as ts.StringLiteral).text); if (!mod) continue;
    const c = st.importClause; if (c.name) m.set(c.name.text, [mod, 'default']);
    if (c.namedBindings) { if (ts.isNamespaceImport(c.namedBindings)) m.set(c.namedBindings.name.text, [mod, '*']); else for (const e of c.namedBindings.elements) m.set(e.name.text, [mod, (e.propertyName ?? e.name).text]); }
  }
  importMaps.set(f, m); return m;
}

// ---------- requirements ----------
// A requirement is a gap unit id, or a whole file 'FILE:<path>' (a new module imported with `* as` or default).
const reqCache = new Map<string, Set<string>>();
function reqsOf(u: U): Set<string> {
  const c = reqCache.get(u.id); if (c) return c;
  const out = new Set<string>();
  const im = importMap(u.file);
  const selfName = u.parent ? u.key.split('/').pop()!.replace(/^(k|e):/, '').replace(/#\d+$/, '') : null;
  const needModName = (mod: string, name: string) => {
    if (!gapFiles.has(mod)) return;
    if (!baseFiles.has(mod)) { if (name === '*' || name === 'default') { out.add('FILE:' + mod); return; } }
    else if (name === '*' || name === 'default') return;
    const eu = exportUnit(mod, name);
    if (baseFiles.has(mod) && baseExp(mod).has(name)) {
      // an existing export: needed only when the gap changed it (a widened type, a new field)
      if (eu) { const b = baseUnits(mod).get(eu.id); if (!b || b.node.getText() !== eu.node.getText()) out.add(eu.id); }
      return;
    }
    if (eu) out.add(eu.id); else if (!baseFiles.has(mod)) out.add('FILE:' + mod);
  };
  const skip = (n: ts.Node) => u.kids && u.kids.some(k => k.node === n);
  const visit = (n: ts.Node) => {
    if (skip(n)) return;
    if (ts.isIdentifier(n)) {
      const p = n.parent; const isProp = p && ts.isPropertyAccessExpression(p) && p.name === n;
      if (!isProp && im.has(n.text)) { const [mod, nm] = im.get(n.text)!; needModName(mod, nm); }
      if (n.text !== selfName && newMembers.has(n.text)) out.add('MEMBER:' + n.text);
    } else if (ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword) {
      // this.x inside a class: the sibling member x
      let c: ts.Node | undefined = n.parent; while (c && !ts.isClassDeclaration(c) && !ts.isClassExpression(c)) c = c.parent;
      if (c) for (const x of gapUnits(u.file).values()) if (x.parent && x.parent.node === c && x.key.endsWith('/k:' + n.name.text)) out.add(x.id);
    }
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && im.get(n.expression.text)?.[1] === '*') {
      needModName(im.get(n.expression.text)![0], n.name.text);
    } else if (ts.isQualifiedName(n) && ts.isIdentifier(n.left) && im.get(n.left.text)?.[1] === '*') {
      needModName(im.get(n.left.text)![0], n.right.text);
    } else if (ts.isStringLiteralLike(n)) {
      if (n.text !== selfName && newMembers.has(n.text)) out.add('MEMBER:' + n.text);
    }
    if (ts.isImportDeclaration(n)) return;
    n.forEachChild(visit);
  };
  visit(u.node);
  // same-file top-level names a unit uses
  if (!ts.isImportDeclaration(u.node)) {
    const local = new Map<string, U>();
    for (const x of gapUnits(u.file).values()) if (!x.parent) for (const d of declNames(x.node)) local.set(d, x);
    const walk = (n: ts.Node) => { if (skip(n)) return; if (ts.isIdentifier(n) && local.has(n.text)) { const t = local.get(n.text)!; if (t !== u && t !== u.parent) out.add(t.id); } n.forEachChild(walk); };
    walk(u.node);
  }
  if (u.parent) out.add(u.parent.id);
  reqCache.set(u.id, out);
  return out;
}

// ---------- closure ----------
const included = new Set<string>();      // gap unit ids taken from the gap
const wholeFiles = new Set<string>();    // files written whole from the gap
const pulled = new Map<string, string>(); // unit id -> why (first requester)
const presentMembers = new Set(baseMembers);
const work: string[] = [];
function needUnit(id: string, why: string) {
  if (included.has(id)) return;
  const [file] = id.split('::');
  if (wholeFiles.has(file)) return;
  // unchanged from base: nothing to take
  const u = gapUnits(file).get(id)!;
  const b = baseUnits(file).get(id);
  if (b && b.node.getText() === u.node.getText()) { included.add(id); work.push(id); return; }
  included.add(id); work.push(id);
  if (!OWN.has(owner.get(file) ?? '')) pulled.set(id, why);
}
function needFile(f: string, why: string) {
  if (wholeFiles.has(f)) return;
  wholeFiles.add(f);
  if (!OWN.has(owner.get(f) ?? '') && why) pulled.set('FILE:' + f, why);
  if (isTs(f)) for (const u of gapUnits(f).values()) { included.add(u.id); work.push(u.id); }
}
for (const f of ownedFiles) if (gapFiles.has(f)) needFile(f, '');
while (work.length) {
  const id = work.pop()!;
  const [file] = id.split('::');
  const u = gapUnits(file).get(id); if (!u) continue;
  for (const r of reqsOf(u)) {
    if (r.startsWith('FILE:')) needFile(r.slice(5), id);
    else if (r.startsWith('MEMBER:')) {
      const m = r.slice(7);
      if (presentMembers.has(m)) continue;
      presentMembers.add(m);
      for (const mu of memberUnits.get(m) ?? []) needUnit(mu.id, id);
    } else needUnit(r, id);
  }
}

// ---------- materialize ----------
type Edit = { start: number; end: number; text: string };
function applyEdits(text: string, edits: Edit[]): string {
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text, last = Infinity;
  for (const e of edits) { if (e.end > last) continue; out = out.slice(0, e.start) + e.text + out.slice(e.end); last = e.start; }
  return out;
}
const touched = new Set<string>();
for (const id of included) touched.add(id.split('::')[0]);
const report: string[] = [];
function materialize(f: string): string | null {
  const g = show(GAP, f)!; const gsf = sfOf(GAP, f)!; const bu = baseUnits(f);
  const gu = gapUnits(f);
  const edits: Edit[] = [];
  const delRange = (u: U): [number, number] => { let s = u.node.getFullStart(), e = u.node.end; if (u.list) { let j = e; while (j < g.length && /[ \t]/.test(g[j])) j++; if (g[j] === ',') e = j + 1; } return [s, e]; };
  const keep = (u: U): boolean => included.has(u.id) || (u.kids?.some(k => keep(k)) ?? false);
  // gap units
  for (const u of gu.values()) {
    if (u.parent && !keep(u.parent) && !bu.has(u.parent.id)) continue; // handled with its parent
    const b = bu.get(u.id);
    if (u.kids) {
      if (keep(u) || b) {
        // container kept: reconcile kids; container text itself (heritage, annotation) from gap when kept by inclusion, else base shell
        continue;
      }
      edits.push({ start: delRange(u)[0], end: delRange(u)[1], text: '' }); continue;
    }
    if (ts.isImportDeclaration(u.node)) {
      // imports: the union of the gap's and the base's specifiers; pruneImports drops what the file does not use
      const gc = u.node.importClause, bc = b && ts.isImportDeclaration(b.node) ? b.node.importClause : undefined;
      if (gc?.namedBindings && ts.isNamedImports(gc.namedBindings) && bc?.namedBindings && ts.isNamedImports(bc.namedBindings)) {
        const have = new Set(gc.namedBindings.elements.map(e => e.name.text));
        const extra = bc.namedBindings.elements.filter(e => !have.has(e.name.text)).map(e => e.getText());
        if (extra.length) edits.push({ start: gc.namedBindings.getStart(), end: gc.namedBindings.end, text: `{ ${[...gc.namedBindings.elements.map(e => e.getText()), ...extra].join(', ')} }` });
      }
      continue;
    }
    if (included.has(u.id)) continue;
    if (u.parent && !keep(u.parent) && !b && !bu.has(u.parent.id)) continue;
    if (b) { if (b.node.getText() !== u.node.getText()) edits.push({ start: u.node.getStart(), end: u.node.end, text: b.node.getText() }); }
    else if (ts.isImportDeclaration(u.node)) continue; // pruned below by use
    else { const [s, e] = delRange(u); edits.push({ start: s, end: e, text: '' }); }
  }
  // containers that are not included themselves but exist in base: restore the base header (heritage etc.) when it differs
  for (const u of gu.values()) if (u.kids && !included.has(u.id)) {
    const b = bu.get(u.id);
    if (b && ts.isInterfaceDeclaration(u.node) && ts.isInterfaceDeclaration(b.node) && u.node.heritageClauses && (u.node.heritageClauses.map(h => h.getText()).join() !== (b.node.heritageClauses ?? []).map(h => h.getText()).join())) {
      // keep heritage names whose interface exists in the target
      const names = u.node.heritageClauses[0].types.map(t => t.getText()).filter(n => (b.node as ts.InterfaceDeclaration).heritageClauses?.[0].types.some(x => x.getText() === n) || heritageOk(f, n));
      const hc = u.node.heritageClauses[0];
      edits.push({ start: hc.types.pos, end: hc.types.end, text: ' ' + names.join(', ') });
    }
  }
  // base-only units: keep (base text) unless a moved copy is now included elsewhere
  const gkeys = new Set(gu.keys());
  for (const b of bu.values()) {
    if (gkeys.has(b.id)) continue;
    if (b.parent && !gkeys.has(b.parent.id)) continue;
    const name = b.key.split('/').pop()!.replace(/^(k|e):/, '').replace(/#\d+$/, '');
    if (b.parent && [...(memberUnits.get(name) ?? [])].some(mu => mu.file !== f && included.has(mu.id))) continue;
    if (b.parent && baseMembers.has(name) && !gapMembers.has(name)) { /* removed member: keep */ }
    if (/#\d+$/.test(b.id) && gkeys.has(b.id.replace(/#\d+$/, ''))) continue;
    if (ts.isImportDeclaration(b.node)) { edits.push({ start: importEnd(gsf), end: importEnd(gsf), text: '\n' + b.node.getText() }); continue; }
    report.push(`base-only kept: ${b.id.slice(0, 160)}`);
    // insert after the previous sibling that exists in the gap
    const sibs = b.parent ? bu.get(b.parent.id)!.kids! : [...bu.values()].filter(x => !x.parent);
    const i = sibs.indexOf(b);
    let at = -1, list = b.list;
    for (let j = i - 1; j >= 0; j--) { const gs = gu.get(sibs[j].id); if (gs) { at = list ? delRange(gs)[1] : gs.node.end; break; } }
    if (at < 0) { const pg = b.parent ? gu.get(b.parent.id) : null; const first = pg ? pg.kids![0] : [...gu.values()][0]; at = first ? first.node.getFullStart() : 0; }
    edits.push({ start: at, end: at, text: b.node.getFullText() + (list ? ',' : '') });
  }
  return applyEdits(g, edits);
}
function heritageOk(f: string, n: string): boolean {
  const im = importMap(f).get(n); if (!im) return true;
  const [mod, nm] = im; return baseExp(mod).has(nm) || included.has(exportUnit(mod, nm)?.id ?? '') || wholeFiles.has(mod);
}
function importEnd(sf: ts.SourceFile): number { let p = 0; for (const st of sf.statements) if (ts.isImportDeclaration(st)) p = st.end; return p; }
// prune import specifiers to names the file uses and the target module provides; drop duplicates
function pruneImports(f: string, text: string, provided: (mod: string, name: string) => boolean): string {
  const sf = parse(f, text);
  const used = new Set<string>();
  for (const st of sf.statements) if (!ts.isImportDeclaration(st)) st.forEachChild(function w(n): void { if (ts.isIdentifier(n)) used.add(n.text); n.forEachChild(w); });
  const seen = new Set<string>(); const edits: Edit[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    const mod = resolveModule(f, (st.moduleSpecifier as ts.StringLiteral).text);
    const ok = (local: string, name: string) => used.has(local) && !seen.has(local) && (!mod || provided(mod, name));
    const c = st.importClause;
    if (c.namedBindings && ts.isNamedImports(c.namedBindings)) {
      const els = c.namedBindings.elements.filter(e => ok(e.name.text, (e.propertyName ?? e.name).text));
      els.forEach(e => seen.add(e.name.text));
      const dflt = c.name && ok(c.name.text, 'default'); if (dflt) seen.add(c.name!.text);
      if (els.length === c.namedBindings.elements.length && (!c.name || dflt)) continue;
      if (!els.length && !dflt) { edits.push({ start: st.getFullStart(), end: st.end, text: '' }); continue; }
      edits.push({ start: c.namedBindings.getStart(), end: c.namedBindings.end, text: `{ ${els.map(e => e.getText()).join(', ')} }` });
    } else {
      const local = c.name?.text ?? (c.namedBindings as ts.NamespaceImport).name.text;
      if (ok(local, c.name ? 'default' : '*')) seen.add(local); else edits.push({ start: st.getFullStart(), end: st.end, text: '' });
    }
  }
  return edits.length ? applyEdits(text, edits) : text;
}
const outText = new Map<string, string | null>();
for (const f of wholeFiles) outText.set(f, show(GAP, f));
for (const f of touched) if (!wholeFiles.has(f)) outText.set(f, materialize(f));
const targetHas = (mod: string) => outText.has(mod) ? outText.get(mod) != null : baseFiles.has(mod);
const targetExports = new Map<string, Set<string>>();
const provided = (mod: string, name: string): boolean => {
  if (!targetHas(mod)) return false;
  if (name === '*' || name === 'default') return true;
  let s = targetExports.get(mod); if (!s) { s = exportsOf(mod, outText.has(mod) ? outText.get(mod)! : show(BASE, mod)); targetExports.set(mod, s); }
  return s.has(name) || /export \*/.test(outText.get(mod) ?? show(BASE, mod) ?? '');
};
for (const [f, t] of outText) if (t != null && isTs(f) && !wholeFiles.has(f)) outText.set(f, pruneImports(f, t, provided));

// line hubs (lists): add gap lines whose named files exist in the target and whose members are present
function lineOk(line: string): boolean {
  for (const m of line.matchAll(/[\w./-]+/g)) { const t = m[0].replace(/^\.\//, ''); if (gapFiles.has(t) && !targetHas(t)) return false; if (newMembers.has(t) && !presentMembers.has(t)) return false; }
  return true;
}
for (const h of HUBS) {
  if (isTs(h) || /generated|\.json$|coverage\.tsv$|structural-suites\.tsv$|llms-full\.txt$/.test(h)) continue;
  if (wholeFiles.has(h)) continue;
  const g = show(GAP, h), b = show(BASE, h) ?? '';
  if (g == null) continue;
  const bl = new Set(b.split('\n'));
  const gl = g.split('\n');
  const out: string[] = [];
  // keep gap order; take a gap line when it is in base, or when it is new and ok; keep base lines the gap dropped at the end
  for (const l of gl) if (bl.has(l) || lineOk(l)) out.push(l);
  const gs = new Set(gl); for (const l of b.split('\n')) if (!gs.has(l) && l) out.push(l);
  const t = out.join('\n');
  if (t !== b) outText.set(h, t);
}

for (const [f, t] of outText) {
  const p = join(OUT, f);
  if (t == null) { if (existsSync(p)) rmSync(p); continue; }
  if (t === show(BASE, f)) continue;
  mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, t);
}
const byFile = new Map<string, number>();
for (const [id] of pulled) { const f = id.replace(/^FILE:/, '').split('::')[0]; byFile.set(f, (byFile.get(f) ?? 0) + 1); }
const pulledLines = [...byFile].map(([f, n]) => `pulled\t${owner.get(f) ?? 'hub'}\t${f}\t${n}`).sort();
writeFileSync(args.get('report') ?? '/dev/null', [...pulledLines, ...[...pulled].map(([id, why]) => `why\t${id.slice(0, 200)}\t<= ${why.slice(0, 200)}`), ...report].join('\n') + '\n');
console.log(`owned files ${ownedFiles.length}, whole files ${wholeFiles.size}, touched files ${outText.size}, pulled units ${pulled.size} in ${byFile.size} files, new members present ${[...presentMembers].filter(m => newMembers.has(m)).length}/${newMembers.size}`);
