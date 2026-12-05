// Cut one stacked PR tree out of the gap.
// usage: bun cut.ts --base <rev> --set 5.1,5.3,... --out <dir> [--report <file>]
//   --set: every manifest PR whose files the output tree holds (the base's PRs plus the new one).
// Owned files of every PR in --set come from the gap tree; other files stay as in --base. Hub files are reconciled
// unit by unit: a gap unit is taken when every new name it needs is owned by a PR in --set, else the base unit stays.
import { ts, show, lsTree, parse, resolveModule, exportsOf, readJson } from './lib.ts';
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const MASTER = args.get('master') ?? 'deb2571b0a55e39a657da73c90bb92e1af15aafd';
const GAP = args.get('gap') ?? readFileSync('/var/tmp/p6/gap.sha', 'utf8').trim();
const BASE = args.get('base')!;
const S = new Set(args.get('set')!.split(','));
const OUT = args.get('out')!;
const ONLY = args.get('only'); // optional: one hub file

type PRs = Record<string, { src: string[][]; test: string[][]; other: string[][] }>;
const prs = readJson<PRs>('/var/tmp/p6/prs.json');
const hubInfo = readJson<{ hub: string[]; trunk: string[] }>('/var/tmp/p6/hub.json');
const HUBS = new Set(hubInfo.hub);
// Member-declaration files are split by member too: the manifest gives each one to one PR, but they declare members many PRs use.
const EXTRA_HUBS = new Set<string>();
const owner = new Map<string, string>();
for (const [id, p] of Object.entries(prs)) for (const sec of ['src', 'test', 'other'] as const) for (const f of p[sec]) owner.set(f[0], id);
// --moves <tsv>: path<TAB>new owner (pulled forward). Applied before anything reads the owner map.
if (args.get('moves') && existsSync(args.get('moves')!)) for (const l of readFileSync(args.get('moves')!, 'utf8').split('\n')) { const [f, o] = l.split('\t'); if (f && o && !f.startsWith('#')) owner.set(f, o.trim()); }
const masterFiles = lsTree(MASTER);
const gapFiles = lsTree(GAP);
for (const f of gapFiles) if ((f.startsWith('src/core/engine-members/') || f.startsWith('src/core/rust-engine/members/')) && f.endsWith('.ts')) { EXTRA_HUBS.add(f); HUBS.add(f); owner.delete(f); }
const baseFiles = lsTree(BASE);

// Target tree membership: a file is in the target if (owned by S ? in gap : in base).
function inTarget(path: string): boolean {
  const o = owner.get(path);
  if (o && S.has(o)) return gapFiles.has(path);
  if (HUBS.has(path)) return gapFiles.has(path) || baseFiles.has(path);
  return baseFiles.has(path);
}
function targetText(path: string): string | null {
  const o = owner.get(path);
  if (o && S.has(o)) return show(GAP, path);
  return show(BASE, path);
}

// ---------- requirement registry ----------
const newExportCache = new Map<string, Set<string>>();
function newExports(path: string): Set<string> {
  let v = newExportCache.get(path);
  if (!v) {
    const g = exportsOf(path, show(GAP, path));
    const m = exportsOf(path, show(MASTER, path));
    v = new Set([...g].filter(n => !m.has(n)));
    newExportCache.set(path, v);
  }
  return v;
}

type Req = Set<string>;
const EMPTY: Req = new Set();
function union(a: Req, b: Req): Req { if (!b.size) return a; const o = new Set(a); for (const x of b) o.add(x); return o; }

// Member names: BrainEngine members on master vs in the gap.
function interfaceMembers(path: string, text: string | null, ifaceFilter?: (n: string) => boolean): Map<string, ts.Node[]> {
  const out = new Map<string, ts.Node[]>();
  if (!text) return out;
  const sf = parse(path, text);
  for (const st of sf.statements) if (ts.isInterfaceDeclaration(st) && (!ifaceFilter || ifaceFilter(st.name.text))) {
    for (const m of st.members) { const n = m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? m.name.text : null; if (n) { const l = out.get(n) ?? []; l.push(m); out.set(n, l); } }
  }
  return out;
}
const MEMBER_IFACE_FILES = [...gapFiles].filter(f => f.startsWith('src/core/engine-members/') && f.endsWith('.ts'));
const masterMembers = new Set<string>([...interfaceMembers('src/core/engine.ts', show(MASTER, 'src/core/engine.ts'), n => n === 'BrainEngine').keys()]);
for (const f of [...masterFiles].filter(f => f.startsWith('src/core/engine-members/'))) for (const k of interfaceMembers(f, show(MASTER, f)).keys()) masterMembers.add(k);
const gapMemberDecl = new Map<string, string[]>(); // member -> files declaring it
for (const k of interfaceMembers('src/core/engine.ts', show(GAP, 'src/core/engine.ts'), n => n === 'BrainEngine').keys()) gapMemberDecl.set(k, ['src/core/engine.ts']);
for (const f of MEMBER_IFACE_FILES) for (const k of interfaceMembers(f, show(GAP, f)).keys()) gapMemberDecl.set(k, [...(gapMemberDecl.get(k) ?? []), f]);
const newMembers = new Set([...gapMemberDecl.keys()].filter(k => !masterMembers.has(k)));

// Rust classification family files: object keys of their exported consts.
const FAMILY_FILES = [...gapFiles].filter(f => f.startsWith('src/core/rust-engine/members/') && f.endsWith('.ts'));
const classifiedIn = new Map<string, string[]>();
for (const f of FAMILY_FILES) {
  const sf = parse(f, show(GAP, f)!);
  sf.forEachChild(function walk(n): void {
    if (ts.isPropertyAssignment(n) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name))) classifiedIn.set(n.name.text, [...(classifiedIn.get(n.name.text) ?? []), f]);
    n.forEachChild(walk);
  });
}

const MEMBER_HUBS = ['src/core/engine.ts', 'src/core/pglite-engine.ts', 'src/core/postgres-engine.ts', 'src/core/rust-engine.ts',
  'src/core/engine-members/read-statements.ts', 'src/core/engine-members/list-reads.ts', 'src/core/engine-members/surfaced-reads.ts'];
const OWNED_PATHS = [...owner.keys()];

// Per-file import map: local name -> [module path, imported name | '*'].
const importMaps = new Map<string, Map<string, [string, string]>>();
function importMap(path: string, sf: ts.SourceFile): Map<string, [string, string]> {
  const key = path + '#' + sf.text.length;
  let m = importMaps.get(key);
  if (m) return m;
  m = new Map();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) && !(ts.isExportDeclaration(st) && st.moduleSpecifier)) continue;
    const spec = (st as ts.ImportDeclaration).moduleSpecifier as ts.StringLiteral;
    const mod = resolveModule(path, spec.text);
    if (!mod) continue;
    if (ts.isImportDeclaration(st)) {
      const c = st.importClause; if (!c) continue;
      if (c.name) m.set(c.name.text, [mod, 'default']);
      if (c.namedBindings) {
        if (ts.isNamespaceImport(c.namedBindings)) m.set(c.namedBindings.name.text, [mod, '*']);
        else for (const e of c.namedBindings.elements) m.set(e.name.text, [mod, (e.propertyName ?? e.name).text]);
      }
    }
  }
  importMaps.set(key, m);
  return m;
}

const hubUnitReqCache = new Map<string, Req>();
function reqOf(mod: string, name: string): Req {
  if (HUBS.has(mod)) {
    if (name === '*') return EMPTY;
    if (EXTRA_HUBS.has(mod) || mod === 'src/core/rust-engine/members.ts') return EMPTY;
    const k = mod + '::' + name;
    if (hubUnitReqCache.has(k)) return hubUnitReqCache.get(k)!;
    hubUnitReqCache.set(k, EMPTY);
    const g = show(GAP, mod); if (!g) return EMPTY;
    const sf = parse(mod, g);
    let r: Req = EMPTY;
    for (const st of sf.statements) {
      const names = declNames(st);
      if (names.includes(name)) { const mm = show(MASTER, mod); const mExp = exportsOf(mod, mm); if (!mExp.has(name)) r = union(r, reqsOf(mod, sf, st)); }
    }
    hubUnitReqCache.set(k, r);
    return r;
  }
  const o = owner.get(mod);
  if (!o) return EMPTY;
  if (!masterFiles.has(mod)) return new Set([mod]);
  if (name === '*') return EMPTY;
  return newExports(mod).has(name) ? new Set([mod]) : EMPTY;
}

function declNames(st: ts.Statement): string[] {
  if (ts.isVariableStatement(st)) return st.declarationList.declarations.flatMap(d => ts.isIdentifier(d.name) ? [d.name.text] : []);
  const n = (st as { name?: ts.Identifier }).name;
  return n && ts.isIdentifier(n) ? [n.text] : [];
}

const memberReqCache = new Map<string, Req>();
const memberInProgress = new Set<string>();
function memberReqs(name: string): Req {
  if (!newMembers.has(name)) return EMPTY;
  if (memberReqCache.has(name)) return memberReqCache.get(name)!;
  if (memberInProgress.has(name)) return EMPTY;
  memberInProgress.add(name);
  let r: Req = EMPTY;
  for (const f of gapMemberDecl.get(name) ?? []) if (owner.has(f)) r = union(r, new Set([f]));
  for (const f of classifiedIn.get(name) ?? []) if (owner.has(f)) r = union(r, new Set([f]));
  for (const hub of [...MEMBER_HUBS, ...EXTRA_HUBS]) {
    const g = show(GAP, hub); if (!g) continue;
    const sf = parsedGap(hub);
    for (const u of memberUnits(sf).get(name) ?? []) r = union(r, reqsOf(hub, sf, u, name));
  }
  memberInProgress.delete(name);
  memberReqCache.set(name, r);
  return r;
}
const parsedCache = new Map<string, ts.SourceFile>();
function parsedGap(p: string): ts.SourceFile { let s = parsedCache.get(p); if (!s) { s = parse(p, show(GAP, p)!); parsedCache.set(p, s); } return s; }
const memberUnitCache = new Map<ts.SourceFile, Map<string, ts.Node[]>>();
function memberUnits(sf: ts.SourceFile): Map<string, ts.Node[]> {
  let m = memberUnitCache.get(sf);
  if (m) return m;
  m = new Map();
  const visit = (n: ts.Node) => {
    if (ts.isInterfaceDeclaration(n) || ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
      for (const mem of (n as ts.ClassDeclaration).members) {
        const nm = mem.name && (ts.isIdentifier(mem.name) || ts.isStringLiteral(mem.name)) ? mem.name.text : null;
        if (nm) { const l = m!.get(nm) ?? []; l.push(mem); m!.set(nm, l); }
      }
    }
    n.forEachChild(visit);
  };
  visit(sf);
  memberUnitCache.set(sf, m);
  return m;
}

const reqCache = new WeakMap<ts.Node, Req>();
const WHY = new Map<string, string>(); // '<user file>|<needed file>' -> first member or import that pins it
function reqsOf(path: string, sf: ts.SourceFile, node: ts.Node, selfMember?: string): Req {
  const c = reqCache.get(node); if (c) return c;
  const im = importMap(path, sf);
  let r: Req = EMPTY;
  const add = (x: Req, why: string) => { for (const f of x) { const k = path + '|' + f; if (!WHY.has(k)) WHY.set(k, why); } r = union(r, x); };
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      const isProp = p && ts.isPropertyAccessExpression(p) && p.name === n;
      if (!isProp && im.has(n.text)) { const [mod, nm] = im.get(n.text)!; add(reqOf(mod, nm), `import ${nm} from ${mod}`); }
      if (n.text !== selfMember && newMembers.has(n.text)) add(memberReqs(n.text), `member ${n.text}`);
    } else if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && im.get(n.expression.text)?.[1] === '*') {
      add(reqOf(im.get(n.expression.text)![0], n.name.text), `import ${n.name.text} from ${im.get(n.expression.text)![0]}`);
    } else if (ts.isQualifiedName(n) && ts.isIdentifier(n.left) && im.get(n.left.text)?.[1] === '*') {
      add(reqOf(im.get(n.left.text)![0], n.right.text), `import ${n.right.text} from ${im.get(n.left.text)![0]}`);
    } else if (ts.isStringLiteralLike(n)) {
      const t = n.text;
      if (t !== selfMember && newMembers.has(t)) add(memberReqs(t), `member ${t} (named in a string)`);
      if (/^(src|test|scripts|rust|docs)\/[\w./-]+$/.test(t) && owner.has(t)) add(new Set([t]), `path ${t} (named in a string)`);
    }
    n.forEachChild(visit);
  };
  visit(node);
  reqCache.set(node, r);
  return r;
}
const avail = (r: Req) => [...r].every(f => S.has(owner.get(f) ?? '') );

// ---------- unit reconciliation for TS hubs ----------
type Unit = { key: string; node: ts.Node; list: boolean };
function unwrapInit(e: ts.Expression | undefined): ts.Node | null {
  while (e) {
    if (ts.isArrayLiteralExpression(e) || ts.isObjectLiteralExpression(e)) return e;
    if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression(e)) { e = e.expression; continue; }
    if ((ts.isNewExpression(e) || ts.isCallExpression(e)) && e.arguments && e.arguments.length >= 1) {
      const a = e.arguments.find(x => ts.isArrayLiteralExpression(x) || ts.isObjectLiteralExpression(x) || ts.isArrowFunction(x) || ts.isFunctionExpression(x));
      if (a && (ts.isArrowFunction(a) || ts.isFunctionExpression(a))) return ts.isBlock(a.body) ? a.body : null;
      e = a as ts.Expression | undefined; continue;
    }
    return null;
  }
  return null;
}
function children(n: ts.Node): ts.Node | null {
  // returns the node whose child units we reconcile
  if (ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n)) return n;
  if (ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isClassExpression(n)) return n;
  if (ts.isVariableStatement(n) && n.declarationList.declarations.length === 1) return unwrapInit(n.declarationList.declarations[0].initializer);
  if (ts.isExportAssignment(n)) return unwrapInit(n.expression);
  if (ts.isExpressionStatement(n) && ts.isCallExpression(n.expression)) return unwrapInit(n.expression);
  if (ts.isArrayLiteralExpression(n) || ts.isObjectLiteralExpression(n)) return n;
  if (ts.isPropertyAssignment(n)) return unwrapInit(n.initializer);
  if (ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type)) return n.type;
  return null;
}
function unitsOf(c: ts.Node): Unit[] {
  const out: Unit[] = [];
  const seen = new Map<string, number>();
  const push = (key: string, node: ts.Node, list: boolean) => { const i = seen.get(key) ?? 0; seen.set(key, i + 1); out.push({ key: i ? `${key}#${i}` : key, node, list }); };
  const keyOfStatement = (st: ts.Node): string => {
    if (ts.isImportDeclaration(st)) return 'import:' + (st.moduleSpecifier as ts.StringLiteral).text + ':' + (st.importClause?.isTypeOnly ? 't' : 'v') + (st.importClause?.namedBindings && ts.isNamespaceImport(st.importClause.namedBindings) ? '*' + st.importClause.namedBindings.name.text : '');
    if (ts.isVariableStatement(st)) return 'var:' + declNames(st).join(',');
    if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression)) {
      const a = st.expression.arguments[0];
      return 'call:' + st.expression.expression.getText() + ':' + (a && ts.isStringLiteralLike(a) ? a.text : a?.getText().slice(0, 80));
    }
    const nm = (st as { name?: ts.Node }).name;
    if (nm && (ts.isIdentifier(nm) || ts.isStringLiteral(nm))) return ts.SyntaxKind[st.kind] + ':' + nm.text;
    return 'stmt:' + st.getText().slice(0, 200);
  };
  if (ts.isSourceFile(c) || ts.isBlock(c) || ts.isModuleBlock(c)) for (const st of c.statements) push(keyOfStatement(st), st, false);
  else if (ts.isClassDeclaration(c) || ts.isInterfaceDeclaration(c) || ts.isClassExpression(c) || ts.isTypeLiteralNode(c)) for (const m of (c as ts.ClassDeclaration).members) {
    const nm = m.name; push('m:' + (nm ? nm.getText() : ts.SyntaxKind[m.kind] + ':' + m.getText().slice(0, 80)), m, false);
  } else if (ts.isArrayLiteralExpression(c)) for (const e of c.elements) push('e:' + (ts.isStringLiteralLike(e) ? e.text : e.getText().slice(0, 200)), e, true);
  else if (ts.isObjectLiteralExpression(c)) for (const p of c.properties) push('p:' + (p.name ? p.name.getText() : p.getText().slice(0, 200)), p, true);
  return out;
}
function unitName(u: Unit): string { return u.key.replace(/^(m|p|e):/, '').replace(/#\d+$/, '').replace(/^'(.*)'$/, '$1'); }

type Edit = { start: number; end: number; text: string };
const stats = { keptGapNew: 0, droppedGapNew: 0, revertedChanged: 0, keptBaseOnly: 0, removedBaseOnly: 0, baseOnlyKeys: [] as string[] };

function isMemberContainer(path: string, c: ts.Node): boolean {
  if (!MEMBER_HUBS.includes(path) && path !== 'src/core/rust-engine/members.ts' && !EXTRA_HUBS.has(path)) return false;
  if (ts.isInterfaceDeclaration(c)) return true;
  if (ts.isObjectLiteralExpression(c) && path.startsWith('src/core/rust-engine/members/')) return true;
  if (ts.isClassDeclaration(c) && c.name && /Engine$/.test(c.name.text)) return true;
  if (ts.isObjectLiteralExpression(c) && path === 'src/core/rust-engine/members.ts') return true;
  return false;
}
function baseOnlyRemovable(path: string, c: ts.Node, u: Unit): boolean {
  const name = unitName(u);
  if (u.key.startsWith('import:')) return false;
  if (isMemberContainer(path, c)) {
    // moved into an engine-members interface or a Rust family file the target holds
    for (const f of [...(gapMemberDecl.get(name) ?? []), ...(classifiedIn.get(name) ?? [])]) {
      if (f === path) continue;
      if (EXTRA_HUBS.has(f) && avail(memberReqs(name))) return true;
      if (owner.has(f) && S.has(owner.get(f)!)) return true;
    }
    // a member the gap no longer declares anywhere: removed with the files that stop using it; keep
  }
  return false;
}

function reconcile(path: string, gsf: ts.SourceFile, bsf: ts.SourceFile, gc: ts.Node, bc: ts.Node | null, edits: Edit[]): void {
  const gu = unitsOf(gc), bu = bc ? unitsOf(bc) : [];
  const bmap = new Map(bu.map(u => [u.key, u]));
  const gkeys = new Set(gu.map(u => u.key));
  const memberC = isMemberContainer(path, gc);
  const text = gsf.text;
  const delRange = (u: Unit): [number, number] => {
    let s = u.node.getFullStart(), e = u.node.end;
    if (u.list) { let j = e; while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++; if (text[j] === ',') e = j + 1; }
    return [s, e];
  };
  const unitAvail = (u: Unit): boolean => {
    if (u.key.startsWith('import:')) return true; // handled per specifier
    const name = unitName(u);
    let r = reqsOf(path, gsf, u.node, memberC ? name : undefined);
    if (memberC && newMembers.has(name)) r = union(r, memberReqs(name));
    return avail(r);
  };
  for (const g of gu) {
    const b = bmap.get(g.key);
    if (g.key.startsWith('import:')) { reconcileImport(path, gsf, g.node as ts.ImportDeclaration, b?.node as ts.ImportDeclaration | undefined, edits, text); continue; }
    if (b && g.node.getText() === b.node.getText()) continue;
    const gch = children(g.node), bch = b ? children(b.node) : null;
    if (b && gch && bch && gch.kind === bch.kind && g.node.kind === b.node.kind) {
      // descend, but heritage clauses of an interface/class are reconciled by name
      if ((ts.isInterfaceDeclaration(g.node) || ts.isClassDeclaration(g.node))) reconcileHeritage(path, gsf, g.node, b.node as ts.InterfaceDeclaration, edits);
      reconcile(path, gsf, bsf, gch, bch, edits);
      continue;
    }
    if (!b && gch && (isMemberContainer(path, gch) || (ts.isInterfaceDeclaration(g.node) && EXTRA_HUBS.has(path)) || (ts.isVariableStatement(g.node) && EXTRA_HUBS.has(path)))) {
      // a new container of members: keep the container, reconcile its members one by one
      if (ts.isInterfaceDeclaration(g.node) || ts.isClassDeclaration(g.node)) reconcileHeritage(path, gsf, g.node, null, edits);
      reconcile(path, gsf, bsf, gch, null, edits);
      continue;
    }
    if (unitAvail(g)) { if (!b) stats.keptGapNew++; continue; }
    if (b) { stats.revertedChanged++; edits.push({ start: g.node.getStart(), end: g.node.end, text: b.node.getText() }); }
    else { stats.droppedGapNew++; const [s, e] = delRange(g); edits.push({ start: s, end: e, text: '' }); }
  }
  // base-only units
  let prevG: Unit | null = null;
  const gByKey = new Map(gu.map(u => [u.key, u]));
  for (const b of bu) {
    if (gkeys.has(b.key)) { prevG = gByKey.get(b.key)!; continue; }
    if (b.key.startsWith('import:')) { // whole import declaration gone in the gap: keep it if its names still exist
      const kept = keptBaseImport(path, b.node as ts.ImportDeclaration);
      if (kept) edits.push({ start: importInsertPoint(gsf), end: importInsertPoint(gsf), text: '\n/*__BASE__*/' + kept });
      continue;
    }
    if (/#\d+$/.test(b.key) && gkeys.has(b.key.replace(/#\d+$/, ''))) { stats.removedBaseOnly++; continue; }
    if (bc && baseOnlyRemovable(path, bc, b)) { stats.removedBaseOnly++; continue; }
    stats.keptBaseOnly++; stats.baseOnlyKeys.push(path + ' ' + b.key.slice(0, 80));
    let at: number, t: string;
    if (prevG) {
      const [, e] = delRange(prevG);
      at = prevG.list ? e : prevG.node.end;
      t = prevG.list ? (text[e - 1] === ',' ? '' : ',') + b.node.getFullText() + ',' : b.node.getFullText();
    } else {
      const first = gu[0];
      at = first ? first.node.getFullStart() : (ts.isSourceFile(gc) ? 0 : gc.getStart() + 1);
      t = b.node.getFullText() + (b.list ? ',' : '');
    }
    edits.push({ start: at, end: at, text: t });
  }
}

function reconcileHeritage(path: string, gsf: ts.SourceFile, g: ts.InterfaceDeclaration | ts.ClassDeclaration, b: ts.InterfaceDeclaration | ts.ClassDeclaration | null, edits: Edit[]): void {
  for (const hc of g.heritageClauses ?? []) {
    const bhc = b?.heritageClauses?.find(x => x.token === hc.token);
    const bnames = new Set(bhc?.types.map(t => t.getText()) ?? []);
    const keep = hc.types.filter(t => bnames.has(t.getText()) || avail(reqsOf(path, gsf, t)));
    const extra = [...bnames].filter(n => !hc.types.some(t => t.getText() === n));
    const names = [...keep.map(t => t.getText()), ...extra];
    if (names.length === hc.types.length && !extra.length) continue;
    const s = hc.types.pos, e = hc.types.end;
    edits.push({ start: s, end: e, text: names.length ? ' ' + names.join(', ') : '' });
    if (!names.length) edits.push({ start: hc.getStart(), end: hc.types.pos, text: '' });
  }
}

function importInsertPoint(sf: ts.SourceFile): number {
  let p = 0;
  for (const st of sf.statements) if (ts.isImportDeclaration(st)) p = st.end;
  return p;
}
function moduleHasName(mod: string, name: string): boolean {
  if (name === 'default' || name === '*') return inTarget(mod);
  const t = targetText(mod);
  if (t == null) return false;
  return exportsOf(mod, t).has(name) || /export \*/.test(t);
}
function keptBaseImport(path: string, d: ts.ImportDeclaration): string | null {
  const mod = resolveModule(path, (d.moduleSpecifier as ts.StringLiteral).text);
  if (!mod) return d.getText();
  if (!inTarget(mod)) return null;
  const c = d.importClause;
  if (!c || !c.namedBindings || ts.isNamespaceImport(c.namedBindings)) return d.getText();
  const els = c.namedBindings.elements.filter(e => moduleHasName(mod, (e.propertyName ?? e.name).text));
  if (!els.length) return null;
  return `import ${c.isTypeOnly ? 'type ' : ''}{ ${els.map(e => e.getText()).join(', ')} } from ${d.moduleSpecifier.getText()};`;
}
function reconcileImport(path: string, gsf: ts.SourceFile, g: ts.ImportDeclaration, b: ts.ImportDeclaration | undefined, edits: Edit[], text: string): void {
  const mod = resolveModule(path, (g.moduleSpecifier as ts.StringLiteral).text);
  const c = g.importClause;
  if (!mod || !c) return;
  const ok = (name: string) => avail(reqOf(mod, name)) && inTarget(mod);
  const bNames = new Map<string, string>();
  if (b?.importClause?.namedBindings && ts.isNamedImports(b.importClause.namedBindings)) for (const e of b.importClause.namedBindings.elements) bNames.set(e.name.text, e.getText());
  if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) {
    if (!ok('*') && !b) edits.push({ start: g.getFullStart(), end: g.end, text: '' });
    return;
  }
  if (!c.namedBindings) { if (!ok('default') && !b) edits.push({ start: g.getFullStart(), end: g.end, text: '' }); return; }
  const els = (c.namedBindings as ts.NamedImports).elements;
  const keep = els.filter(e => ok((e.propertyName ?? e.name).text) || bNames.has(e.name.text)).map(e => e.getText());
  for (const [n, t] of bNames) if (!els.some(e => e.name.text === n) && moduleHasName(mod, n)) keep.push(t);
  if (keep.length === els.length && keep.every((t, i) => t === els[i].getText())) return;
  if (!keep.length) { edits.push({ start: g.getFullStart(), end: g.end, text: '' }); return; }
  edits.push({ start: c.namedBindings.getStart(), end: c.namedBindings.end, text: `{ ${keep.join(', ')} }` });
}

function applyEdits(text: string, edits: Edit[]): string {
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text; let last = Infinity;
  for (const e of edits) {
    if (e.end > last) { console.error(`overlapping edit skipped at ${e.start}-${e.end}`); continue; }
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    last = e.start;
  }
  return out;
}

function reconcileTsHub(path: string): string | null {
  const g = show(GAP, path), b = show(BASE, path);
  if (g == null) return b;
  if (b == null) {
    // new hub file: take gap units that are available
    const gsf = parse(path, g);
    return dedupeImports(path, applyEdits(g, reconcileNew(path, gsf)));
  }
  const gsf = parse(path, g), bsf = parse(path, b);
  const edits: Edit[] = [];
  reconcile(path, gsf, bsf, gsf, bsf, edits);
  return dedupeImports(path, pruneBaseImports(path, applyEdits(g, edits)));
}
function dedupeImports(path: string, text: string): string {
  const sf = parse(path, text);
  const seen = new Set<string>();
  const edits: Edit[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    const c = st.importClause;
    if (c.namedBindings && ts.isNamedImports(c.namedBindings)) {
      const els = c.namedBindings.elements.filter(e => !seen.has(e.name.text));
      els.forEach(e => seen.add(e.name.text));
      if (c.name) seen.add(c.name.text);
      if (els.length === c.namedBindings.elements.length) continue;
      if (!els.length && !c.name) edits.push({ start: st.getFullStart(), end: st.end, text: '' });
      else edits.push({ start: c.namedBindings.getStart(), end: c.namedBindings.end, text: `{ ${els.map(e => e.getText()).join(', ')} }` });
    } else {
      const n = c.name?.text ?? (c.namedBindings as ts.NamespaceImport | undefined)?.name.text;
      if (n && seen.has(n)) edits.push({ start: st.getFullStart(), end: st.end, text: '' }); else if (n) seen.add(n);
    }
  }
  return edits.length ? applyEdits(text, edits) : text;
}
// Re-added base imports (marked /*__BASE__*/): keep only names the file still uses and does not import elsewhere.
function pruneBaseImports(path: string, text: string): string {
  if (!text.includes('/*__BASE__*/')) return text;
  const sf = parse(path, text);
  const used = new Set<string>(); const imported = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      if (st.getFullText().includes('/*__BASE__*/')) continue;
      const c = st.importClause; if (c?.name) imported.add(c.name.text);
      if (c?.namedBindings) { if (ts.isNamespaceImport(c.namedBindings)) imported.add(c.namedBindings.name.text); else for (const e of c.namedBindings.elements) imported.add(e.name.text); }
      continue;
    }
    st.forEachChild(function w(n): void { if (ts.isIdentifier(n)) used.add(n.text); n.forEachChild(w); });
  }
  const edits: Edit[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.getFullText().includes('/*__BASE__*/')) continue;
    const c = st.importClause!;
    const keepName = (n: string) => used.has(n) && !imported.has(n);
    let t: string | null = null;
    if (c.namedBindings && ts.isNamedImports(c.namedBindings)) {
      const els = c.namedBindings.elements.filter(e => keepName(e.name.text));
      els.forEach(e => imported.add(e.name.text));
      if (els.length) t = `import ${c.isTypeOnly ? 'type ' : ''}{ ${els.map(e => e.getText()).join(', ')} } from ${st.moduleSpecifier.getText()};`;
    } else {
      const n = c.name?.text ?? (c.namedBindings as ts.NamespaceImport).name.text;
      if (keepName(n)) { imported.add(n); t = st.getText(); }
    }
    const fs = st.getFullStart(); const lead = text.slice(fs, st.getStart()).replace('/*__BASE__*/', '');
    edits.push({ start: fs, end: st.end, text: t == null ? '' : lead + t });
  }
  return applyEdits(text, edits).replaceAll('/*__BASE__*/', '');
}
function reconcileNew(path: string, gsf: ts.SourceFile): Edit[] {
  const empty = parse(path, '');
  const edits: Edit[] = [];
  reconcile(path, gsf, empty, gsf, empty, edits);
  return edits;
}

// ---------- line hubs ----------
function lineReqs(line: string): Req {
  let r: Req = EMPTY;
  for (const m of line.matchAll(/[\w./-]+/g)) {
    const t = m[0].replace(/^\.\//, '');
    if (owner.has(t)) r = union(r, new Set([t]));
    else if (newMembers.has(t)) r = union(r, memberReqs(t));
  }
  return r;
}
function reconcileLines(path: string): string | null {
  const g = show(GAP, path), b = show(BASE, path);
  if (g == null) return b;
  const gl = g.split('\n'), bl = b == null ? [] : b.split('\n');
  // LCS-based diff on lines (Myers would be nicer; files are small enough except goldens which we regenerate)
  const ops = diffLines(bl, gl);
  const out: string[] = [];
  for (const op of ops) {
    if (op.t === '=') out.push(...op.b);
    else if (op.t === '-') out.push(...op.b); // base line removed in gap: keep (owner unknown)
    else if (op.t === '+') { for (const l of op.g) if (avail(lineReqs(l))) out.push(l); }
    else { // replace
      if (op.g.every(l => avail(lineReqs(l)))) out.push(...op.g); else { out.push(...op.b); for (const l of op.g) if (!op.b.includes(l) && avail(lineReqs(l)) && lineReqs(l).size) out.push(l); }
    }
  }
  return out.join('\n');
}
type Op = { t: '=' | '-' | '+' | '~'; b: string[]; g: string[] };
function diffLines(a: string[], b: string[]): Op[] {
  const r = Bun.spawnSync(['bash', '-c', 'diff --unchanged-line-format="=%L" --old-line-format="-%L" --new-line-format="+%L" "$0" "$1"', tmpWrite('a', a.join('\n') + '\n'), tmpWrite('b', b.join('\n') + '\n')], { stdout: 'pipe' });
  const lines = r.stdout.toString().split('\n'); lines.pop();
  const ops: Op[] = [];
  for (const l of lines) {
    const t = l[0] as '=' | '-' | '+', v = l.slice(1);
    const last = ops[ops.length - 1];
    if (t === '=') { if (last?.t === '=') last.b.push(v); else ops.push({ t: '=', b: [v], g: [v] }); continue; }
    if (last && (last.t === '-' || last.t === '+' || last.t === '~')) {
      if (t === '-') { last.b.push(v); if (last.t === '+') last.t = '~'; }
      else { last.g.push(v); if (last.t === '-') last.t = '~'; }
    } else ops.push(t === '-' ? { t: '-', b: [v], g: [] } : { t: '+', b: [], g: [v] });
  }
  // the last line of each file has a trailing newline we added
  return ops;
}
let tmpN = 0;
function tmpWrite(tag: string, s: string): string { const p = `/var/tmp/p6/tmp/${process.pid}-${tag}-${tmpN++}`; mkdirSync('/var/tmp/p6/tmp', { recursive: true }); writeFileSync(p, s); return p; }

// ---------- main ----------
function write(path: string, content: string | null): void {
  const p = join(OUT, path);
  if (content == null) { if (existsSync(p)) rmSync(p); return; }
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}
const GENERATED = new Set([...HUBS].filter(h => /generated|\.json$|coverage\.tsv$|structural-suites\.tsv$|llms-full\.txt$/.test(h)));
const report: string[] = [];
if (!ONLY) {
  // owned files of S that differ between base and target
  for (const [path, o] of owner) {
    if (!S.has(o)) continue;
    const g = show(GAP, path), b = show(BASE, path);
    if (g !== b) write(path, g);
  }
}
for (const h of HUBS) {
  if (ONLY && h !== ONLY) continue;
  if (GENERATED.has(h)) { report.push(`generated: ${h}`); continue; }
  const content = /\.(ts|tsx)$/.test(h) ? reconcileTsHub(h) : reconcileLines(h);
  const b = show(BASE, h);
  if (content !== b) { write(h, content); report.push(`hub: ${h}`); }
}
report.push(JSON.stringify({ ...stats, baseOnlyKeys: undefined }));
report.push(...stats.baseOnlyKeys.map(k => 'base-only kept: ' + k));
if (args.get('report')) writeFileSync(args.get('report')!, report.join('\n') + '\n');
console.log(report.filter(l => !l.startsWith('base-only')).join('\n'));
console.log(`newMembers=${newMembers.size} masterMembers=${masterMembers.size}`);
if (args.get('explain')) for (const n of args.get('explain')!.split(',')) console.log('EXPLAIN', n, 'new=', newMembers.has(n), 'decl=', gapMemberDecl.get(n), 'class=', classifiedIn.get(n), 'reqs=', [...memberReqs(n)]);
if (args.get('audit')) {
  // File-level order check, then a pull-forward fixed point: a file another file needs moves to the earliest PR that needs it.
  const deps = readJson<Record<string, string[]>>('/var/tmp/p6/deps.json');
  const cloCache = new Map<string, Set<string>>();
  const clo = (p: string): Set<string> => { let c = cloCache.get(p); if (c) return c; c = new Set([p]); for (const d of deps[p] ?? []) for (const x of clo(d)) c.add(x); cloCache.set(p, c); return c; };
  const levelOf = (p: string): number => { let m = 0; for (const d of deps[p] ?? []) m = Math.max(m, levelOf(d) + 1); return m; };
  const fileReqs = new Map<string, Req>();
  for (const [path] of owner) {
    if (!/\.(ts|tsx)$/.test(path) || !gapFiles.has(path)) continue;
    const sf = parse(path, show(GAP, path)!);
    let r: Req = EMPTY;
    for (const st of sf.statements) r = union(r, reqsOf(path, sf, st));
    r.delete(path);
    fileReqs.set(path, r);
  }
  const prsAll = Object.keys(deps);
  const orig = new Map(owner);
  const moved = new Map<string, [string, string, string]>();
  const users = (): Map<string, Set<string>> => {
    const u = new Map<string, Set<string>>();
    for (const [f, r] of fileReqs) { if (/^test\//.test(f) || /^scripts\//.test(f)) continue; const o = owner.get(f)!; for (const n of r) { if (!owner.has(n)) continue; let s = u.get(n); if (!s) { s = new Set(); u.set(n, s); } s.add(o); } }
    return u;
  };
  const common0 = (us: Set<string>) => prsAll.filter(p => [...us].every(x => clo(x).has(p)));
  for (let round = 0; round < 100; round++) {
    let changed = 0;
    for (const [need, us] of users()) {
      const cur = owner.get(need)!;
      if ([...us].every(x => clo(x).has(cur)) && (cur === orig.get(need) || !common0(us).includes(orig.get(need)!))) continue;
      const common = prsAll.filter(p => [...us].every(x => clo(x).has(p)));
      if (!common.length) { console.error('no common PR for', need, [...us]); continue; }
      const o0 = orig.get(need)!;
      const target = common.includes(o0) && [...us].every(x => clo(x).has(o0)) ? o0 : common.sort((a, b) => levelOf(b) - levelOf(a))[0];
      if (target === cur) continue;
      owner.set(need, target); changed++;
      const why = [...fileReqs].filter(([f, r]) => r.has(need) && !/^(test|scripts)\//.test(f) && !clo(owner.get(f)!).has(cur)).map(([f]) => `${f} (${owner.get(f)}) ${WHY.get(f + '|' + need) ?? '?'}`).slice(0, 3).join('; ');
      moved.set(need, [orig.get(need)!, target, [...us].join('+') + '\t' + why]);
    }
    if (!changed) { console.log('fixed point after', round, 'rounds'); break; }
  }
  // test files: the earliest PR whose closure holds every PR the test needs (plus its own)
  const testMoves: string[] = [];
  for (const [f, r] of fileReqs) {
    if (!/^test\//.test(f)) continue;
    const o = owner.get(f)!;
    const need = new Set([o, ...[...r].map(x => owner.get(x)!).filter(Boolean)]);
    if ([...need].every(x => clo(o).has(x))) continue;
    const cand = prsAll.filter(p => [...need].every(x => clo(p).has(x))).sort((a, b) => levelOf(a) - levelOf(b));
    const t = cand[0] ?? 'NONE';
    const why = [...r].filter(x => owner.get(x) && !clo(o).has(owner.get(x)!)).map(x => `${x} (${owner.get(x)}) ${WHY.get(f + '|' + x) ?? '?'}`).slice(0, 4).join('; ');
    owner.set(f, t); testMoves.push([f, o, t, [...need].filter(x => !clo(o).has(x)).join('+'), why].join('\t'));
  }
  writeFileSync(args.get('audit')! + '.tests', testMoves.join('\n') + '\n');
  writeFileSync(args.get('audit')! + '.owner', [...owner].filter(([f, o]) => orig.get(f) !== o).map(([f, o]) => f + '\t' + o).join('\n') + '\n');
  const out = [...moved].map(([f, [a, b, why]]) => [f, a, b, why].join('\t'));
  writeFileSync(args.get('audit')!, out.join('\n') + '\n');
  console.log('moved src files', moved.size, 'moved test files', testMoves.length);
}
