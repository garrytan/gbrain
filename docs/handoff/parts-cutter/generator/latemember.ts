#!/usr/bin/env bun
// latemember: the static "late store member" check of the parts cutter (no cut is made: plan + merged head G only).
//
//   bun latemember.ts --plan <cut-plan.json> [--repo <git repo>] [--cut <id> ...] [--tsv <file>] [--members <json>] [--allow <tsv>] [--include-tests] [--baseline <tsv>] [--write-baseline <tsv>] [--quiet]
//
// Exit 0: clean. Exit 4: findings (with --baseline, or LATEMEMBER_BASELINE=<tsv>: findings that are NOT in the baseline; known ones are counted, not failed) (printed one per line as file:line message, and as TSV with --tsv). Exit 2: usage or setup error.
// Rule, allowlist and false-positive notes: LATEMEMBER.md next to this file.
//
// Two rules, both about the Rust arm, where a BrainEngine member the store does not serve refuses (rust-engine.ts `refuse`)
// and a capability with a refusing member is not reported (store-capabilities.ts `servedCapabilities`):
//  A. member-call: a source file (or hub unit) placed in cut X names a store member M (a call or property access `x.M`, an
//     import of M from a store-members module, or a quoted `Pick<BrainEngine, 'M'>` entry) while M is served from a later cut.
//  C. late-unit: a placed file (or hub unit) uses a name it imports from a hub module, and the plan places that name's unit in a
//     later cut: until then the cut carries master's version of the function or value, or none (forwardWholeOperation at 8.6).
//  D. late-route: a placed file names a BrainEngine member whose entry in a route table of owner-ipc/routes.ts (LOCAL, REFUSE,
//     OWNER_IPC_REMOTE_READS) is placed in a later cut: until then the owner socket routes the call differently.
//  F. late-parity-method (round p16 R6): a Rust-arm parity case (test/engine-parity/**, `methods: [...]`, no `requires`) that runs at cut X lists a
//     member served from a later cut: the case stops on that member until then. A case unit that is master text runs from the cut that lands the
//     harness (rust-tally.ts), a unit placed by a hub row from its own cut. The parity tests are scanned by default (they are the Rust arm's witness).
//  G. late-text: a placed file imports a module that the plan places whole in a later cut, master has an older text of that module, and the merged
//     text of the imported name reaches store members the older text does not: until then the importer runs master's text, which reaches the same data by
//     `executeRaw` (the Rust arm refuses it). Rule C sees only hub units; this is its whole-file form (sync-anchor.ts, round p16 R6).
//  B. capability-withheld: a capability C has every one of its own members served by cut a, but needs capability D
//     (CAPABILITY_REQUIRES) and D has a member served only from cut b > a: C is not reported from a until b.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

type Plan = { master: string; merged: string; prs: string[]; files: Record<string, string>; hubs: Record<string, Record<string, string>>; masterOnly: string[]; mergeOf?: [string, string] };
type Members = { store: Record<string, { files: string[]; cls: string | null }>; classes: Record<string, string>; requires: Record<string, string[]>; held: string[] };
export type Finding = { rule: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G'; file: string; line: number; cut: string; member: string; unit: string; memberCut: string; memberFile: string; note: string; until: string };

const STORE_DIR = 'src/core/rust-engine/store-members/';
const INDEX = STORE_DIR + 'index.ts';
/** Files that implement PGLite or Postgres members: their `this.M` and delegate calls never run on the Rust arm. */
export const DEFAULT_IGNORE: RegExp[] = [/^src\/core\/pglite-engine\.ts$/, /^src\/core\/postgres-engine\.ts$/, /^src\/core\/engine-sql\//, /^test\//, /^scripts\//, /^rust\//];
/** Receivers that are the native StoreBrain (its methods share names with a few members) and never the engine. */
const STORE_RECEIVER = /^(brain|this\.brain|store\.brain|native|this\.native|storeBrain)$/;

/** Calls that ask the engine for a capability (rust-engine/errors.ts, engine-capabilities.ts, owner-ipc): helper name -> capability. */
export const CAPABILITY_HELPERS: Record<string, string> = {
  requireTransactions: 'transactions', servesTransactions: 'transactions',
  requireManagedPersistence: 'managed_persistence', managesWorktrees: 'managed_persistence',
  requireRawSql: 'raw_sql', servesRawSql: 'raw_sql', lacksRawSql: 'raw_sql',
  rustOwnerServesPersistence: 'persistence_journal',
};

export function unitNameOf(key: string): string | null {
  const m = /^(?:var|function|const|let|class):([A-Za-z_$][\w$]*)(?:#\d+)?$/.exec(key);
  return m ? m[1] : null;
}


/** Route tables of the owner socket (owner-ipc/routes.ts): a member's route is a runtime table entry, not a call. */
/** Rule E: files that list the members a path needs, by name, and refuse the whole path at run time when the engine cannot serve one of them (the purge's pre-write check). */
export const REGISTRY_FILES: RegExp = /^src\/core\/persistence\/(fact-)?purge-path-members\.ts$/;

export const ROUTES_FILE = 'src/core/rust-engine/owner-ipc/routes.ts';
export const ROUTE_TABLES: Record<string, string> = {
  LOCAL: 'the client answers it itself; before this cut it is forwarded to the owner (a callback argument cannot cross the socket and refuses)',
  REFUSE: 'the client refuses it by name; before this cut it is forwarded to the owner',
  OWNER_IPC_REMOTE_READS: 'a remote caller may send it to the owner; before this cut a remote caller is refused with engine_capability_missing',
};
/** member -> [table, cut index] of its latest route-table unit, from hub keys `var:TABLE / member` of routes.ts */
export function routeCuts(plan: Plan): Map<string, { table: string; at: number; key: string }> {
  const out = new Map<string, { table: string; at: number; key: string }>(); const hub = plan.hubs[ROUTES_FILE] ?? {};
  for (const [k, pr] of Object.entries(hub)) {
    const m = /^var:([A-Z_]+) \/ ([A-Za-z_$][\w$]*)$/.exec(k); if (!m || !ROUTE_TABLES[m[1]]) continue;
    const at = plan.prs.indexOf(pr); const prev = out.get(m[2]); if (!prev || at > prev.at) out.set(m[2], { table: m[1], at, key: k });
  }
  return out;
}
/** Uses of names bound by a non-type import from a relative module, inside one parsed node: [name, line, module spec]. */
export function importedUses(ts: typeof import('typescript'), root: import('typescript').Node, sf: import('typescript').SourceFile): { name: string; line: number; spec: string; imported: string }[] {
  const bound = new Map<string, { spec: string; imported: string }>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith('.') || st.importClause?.isTypeOnly) continue;
    const nb = st.importClause?.namedBindings; if (!nb || !ts.isNamedImports(nb)) continue;
    for (const el of nb.elements) if (!el.isTypeOnly) bound.set(el.name.text, { spec: st.moduleSpecifier.text, imported: (el.propertyName ?? el.name).text });
  }
  const out: { name: string; line: number; spec: string; imported: string }[] = []; const seen = new Set<string>();
  const visit = (n: import('typescript').Node) => {
    if (ts.isImportDeclaration(n) || ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
    if (ts.isIdentifier(n) && bound.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) {
      const b = bound.get(n.text)!; const k = n.text; if (!seen.has(k)) { seen.add(k); out.push({ name: n.text, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, ...b }); }
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

/** Cut index of a PR id; masters and unplaced files are -1. */
export class Placement {
  constructor(readonly plan: Plan, readonly members: Members, readonly indexText: string) {
    for (const m of indexText.matchAll(/^import \* as (\w+) from '\.\/([\w.-]+\.ts)';/gm)) this.nsFile.set(STORE_DIR + m[2], m[1]);
  }
  nsFile = new Map<string, string>();
  idx = (pr: string | undefined) => (pr === undefined ? -1 : this.plan.prs.indexOf(pr));
  /** cut of a whole file or -1 when it is neither placed nor a hub */
  fileCut(f: string): number { return this.idx(this.plan.files[f]); }
  private cache = new Map<string, { at: number; unit: string; file: string } | null>();
  /** The cut from which the store serves member m: its definition, and the entry that puts it in STORE_MEMBERS. */
  servedAt(m: string): { at: number; unit: string; file: string } | null {
    if (this.cache.has(m)) return this.cache.get(m)!;
    const info = this.members.store[m]; let best: { at: number; unit: string; file: string } | null = null;
    if (info) {
      // definition: the one module that declares it (a hub's unit, a whole file, or master's text when the hub has no unit for it)
      const f = (info.defs?.length ? info.defs : info.files)[0]; let def = -1; let unit = '(whole file)';
      const hub = this.plan.hubs[f];
      if (f === undefined) def = -1;
      else if (this.plan.files[f] !== undefined) def = this.fileCut(f);
      else if (hub) {
        for (const [k, pr] of Object.entries(hub)) if (unitNameOf(k) === m) { def = Math.max(def, this.idx(pr)); unit = k; }
        if (unit === '(whole file)') unit = '(master text)';
      }
      // the entry in STORE_MEMBERS: `...ns` of any module that exports it, or an explicit `m: ns.m` / `m` entry
      const ih = this.plan.hubs[INDEX]; let entry = -1;
      if (ih) {
        const cands: number[] = [];
        const explicit = ih[`var:STORE_MEMBERS / ${m}`]; if (explicit !== undefined) cands.push(this.idx(explicit));
        for (const g of info.files) { const ns = this.nsFile.get(g); const sp = ns ? ih[`var:STORE_MEMBERS / ...${ns}`] : undefined; if (sp !== undefined) cands.push(this.idx(sp)); else if (ns) cands.push(-1); }
        entry = cands.length ? Math.min(...cands) : -1;
      } else if (this.plan.files[INDEX] !== undefined) entry = this.fileCut(INDEX);
      best = { at: Math.max(def, entry), unit, file: f ?? '' };
    }
    this.cache.set(m, best);
    return best;
  }
}

export type Source = { path: string; cut: string; unit: string; text: string; node?: import('typescript').Node; sf?: import('typescript').SourceFile };

/** References of store members in one parsed node. */
export function referencesIn(ts: typeof import('typescript'), root: import('typescript').Node, sf: import('typescript').SourceFile, names: Set<string>, exportedFrom: (spec: string) => Set<string> | null): { name: string; line: number; kind: string; cap?: string }[] {
  const out: { name: string; line: number; kind: string; cap?: string }[] = [];
  const at = (n: import('typescript').Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visit = (n: import('typescript').Node) => {
    if (ts.isCallExpression(n)) {
      const callee = ts.isIdentifier(n.expression) ? n.expression.text : ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : '';
      const lit = (i: number) => { const a = n.arguments[i]; return a && ts.isStringLiteralLike(a) ? a.text : null; };
      if (CAPABILITY_HELPERS[callee] !== undefined && !(ts.isPropertyAccessExpression(n.expression) && !/^(this|errors|engine)$/.test(n.expression.expression.getText(sf)))) out.push({ name: callee, line: at(n), kind: 'capability-guard', cap: CAPABILITY_HELPERS[callee] });
      else if (callee === 'hasCapability' && lit(1)) out.push({ name: callee, line: at(n), kind: 'capability-guard', cap: lit(1)! });
      else if (callee === 'has' && ts.isPropertyAccessExpression(n.expression) && /capabilit|\bcaps\b/i.test(n.expression.expression.getText(sf)) && lit(0)) out.push({ name: 'capabilities.has', line: at(n), kind: 'capability-guard', cap: lit(0)! });
    }
    if (ts.isPropertyAccessExpression(n) && names.has(n.name.text)) {
      const recv = n.expression.getText(sf).replace(/\s+/g, '');
      if (!STORE_RECEIVER.test(recv)) out.push({ name: n.name.text, line: at(n.name), kind: 'access' });
    } else if (ts.isImportSpecifier(n)) {
      const decl = n.parent.parent.parent;
      if (ts.isImportDeclaration(decl) && ts.isStringLiteral(decl.moduleSpecifier) && !decl.importClause?.isTypeOnly && !n.isTypeOnly) {
        const ex = exportedFrom(decl.moduleSpecifier.text);
        const imported = (n.propertyName ?? n.name).text;
        if (ex && ex.has(imported) && names.has(imported)) out.push({ name: imported, line: at(n), kind: 'import' });
      }
    } else if (ts.isTypeReferenceNode(n) && /^(Pick|Omit)$/.test(n.typeName.getText(sf)) && n.typeArguments?.length === 2 && /Engine/.test(n.typeArguments[0].getText(sf)) && n.typeName.getText(sf) === 'Pick') {
      const lits: import('typescript').LiteralTypeNode[] = [];
      const collect = (t: import('typescript').TypeNode) => { if (ts.isUnionTypeNode(t)) t.types.forEach(collect); else if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) lits.push(t); };
      collect(n.typeArguments[1]);
      for (const l of lits) { const nm = (l.literal as import('typescript').StringLiteral).text; if (names.has(nm)) out.push({ name: nm, line: at(l), kind: 'pick' }); }
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

export async function check(opts: { repo: string; plan: Plan; members: Members; cuts?: string[]; includeTests?: boolean; allow?: Set<string> }): Promise<Finding[]> {
  const { repo, plan, members } = opts;
  process.env.CUT_TYPESCRIPT ??= join(repo, 'node_modules/typescript/lib/typescript.js');
  const { ts, unitsOf, collapseSet } = await import(existsSync(join(dirname(new URL(import.meta.url).pathname), 'units.ts')) ? './units.ts' : '../units.ts') as typeof import('../units.ts');
  const git = (a: string[], input?: string) => { const r = Bun.spawnSync(['git', '-C', repo, ...a], { stdin: input ? Buffer.from(input) : undefined, stdout: 'pipe', stderr: 'pipe', maxBuffer: 1 << 30 }); if (r.exitCode !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.toString()}`); return r.stdout as Buffer; };
  const readAll = (sha: string, paths: string[]) => {
    const buf = git(['cat-file', '--batch'], paths.map(p => `${sha}:${p}`).join('\n') + '\n'); const res = new Map<string, string | null>(); let at = 0;
    for (const p of paths) {
      const nl = buf.indexOf(10, at); const head = buf.subarray(at, nl).toString(); at = nl + 1;
      if (head.endsWith(' missing')) { res.set(p, null); continue; }
      const size = +head.split(' ')[2]; res.set(p, buf.subarray(at, at + size).toString('utf8')); at += size + 1;
    }
    return res;
  };
  const ignored = (p: string) => DEFAULT_IGNORE.some(r => r.test(p) && !(opts.includeTests && r.source.startsWith('^test')));
  const isTs = (p: string) => /\.tsx?$/.test(p);
  const paths = [...new Set([...Object.keys(plan.files), ...Object.keys(plan.hubs), INDEX])].filter(p => isTs(p) && !ignored(p)).sort();
  const G = readAll(plan.merged, paths);
  const hubPaths = paths.filter(p => plan.hubs[p]);
  const M = readAll(plan.master, hubPaths);
  const Mt = M;
  const place = new Placement(plan, members, G.get(INDEX) ?? '');
  const names = new Set(Object.keys(members.store));
  // what each store-members module exports as a member (for `import { M } from './store-members/x.ts'`)
  const exportsOf = new Map<string, Set<string>>();
  for (const [m, v] of Object.entries(members.store)) for (const f of v.files) (exportsOf.get(f) ?? exportsOf.set(f, new Set()).get(f)!).add(m);
  const routes = routeCuts(plan); const routeNames = new Set([...routes.keys()]);
  const rx = new RegExp(`\\b(${[...names, ...routeNames, ...Object.keys(CAPABILITY_HELPERS), 'hasCapability', 'capabilities'].sort((a, b) => b.length - a.length).join('|')})\\b`);
  const wanted = opts.cuts ? new Set(opts.cuts) : null;
  const findings: Finding[] = [];
  const add = (rule: Finding['rule'], file: string, line: number, cutIdx: number, m: string, note: string) => {
    const at = place.servedAt(m); if (!at) return;
    if (at.at <= cutIdx) return;
    const cut = plan.prs[cutIdx];
    const key = `${file}\t${m}`; if (opts.allow?.has(key) || opts.allow?.has(`${file}\t*`)) return;
    findings.push({ rule, file, line, cut, member: m, unit: at.unit, memberCut: plan.prs[at.at] ?? '(never)', memberFile: at.file, note, until: plan.prs[at.at] });
  };
  // Rule C: the cut of the latest unit named `name` in hub module `mod` (functions and values; master's text counts as -1)
  const unitCut = (mod: string, name: string): { at: number; key: string } | null => {
    const hub = plan.hubs[mod]; if (!hub) return null; let best: { at: number; key: string } | null = null;
    for (const [k, pr] of Object.entries(hub)) if (unitNameOf(k) === name) { const at = plan.prs.indexOf(pr); if (!best || at > best.at) best = { at, key: k }; }
    return best;
  };
  const modOf = (from: string, spec: string) => { const b = join(dirname(from), spec).replace(/\.js$/, '.ts'); return /\.tsx?$/.test(b) ? b : b + '.ts'; };
  const lateUnits = (file: string, root: import('typescript').Node, sf: import('typescript').SourceFile, cutIdx: number, unitKey: string) => {
    for (const u of importedUses(ts, root, sf)) {
      const mod = modOf(file, u.spec); const uc = unitCut(mod, u.imported); if (!uc || uc.at <= cutIdx) continue;
      if (mod === file || opts.allow?.has(`${file}\t${u.imported}`) || opts.allow?.has(`${file}\t*`)) continue;
      const inMaster = (Mt.get(mod) ?? '') !== '' && new RegExp(`\\b(function|const|let|var|class)\\s+${u.imported.replace(/\$/g, '\\$')}\\b`).test(Mt.get(mod)!);
      findings.push({ rule: 'C', file, line: u.line, cut: plan.prs[cutIdx], member: u.imported, unit: uc.key, memberCut: plan.prs[uc.at], memberFile: mod, until: plan.prs[uc.at],
        note: `uses ${u.imported} imported from ${u.spec}${unitKey ? ` in unit ${unitKey}` : ''}; until ${plan.prs[uc.at]} the cut carries ${inMaster ? "master's older version" : 'no definition (master has none)'} of it` });
    }
  };
  const lateRoutes = (file: string, root: import('typescript').Node, sf: import('typescript').SourceFile, cutIdx: number, unitKey: string) => {
    if (file === ROUTES_FILE || !routeNames.size) return;
    const seen = new Set<string>();
    for (const r of referencesIn(ts, root, sf, routeNames, () => null)) {
      if (r.cap || (r.kind !== 'access' && r.kind !== 'pick') || seen.has(r.name)) continue; const rc = routes.get(r.name)!;
      if (rc.at <= cutIdx || opts.allow?.has(`${file}\t${r.name}`) || opts.allow?.has(`${file}\t*`)) continue; seen.add(r.name);
      findings.push({ rule: 'D', file, line: r.line, cut: plan.prs[cutIdx], member: r.name, unit: rc.key, memberCut: plan.prs[rc.at], memberFile: ROUTES_FILE, until: plan.prs[rc.at],
        note: `${r.kind}${unitKey ? ` in unit ${unitKey}` : ''}; route table ${rc.table}: ${ROUTE_TABLES[rc.table]}` });
    }
  };
  // Rule G: a whole-file module placed later than its importer, with an older text in master that lacks the store members the merged text reaches.
  // per exported name of a module: the store members its body reaches, through the same-file functions it calls (transitively)
  const reachOf = (file: string, text: string): Map<string, Set<string>> => {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const decl = new Map<string, import('typescript').Node>();
    for (const st of sf.statements) {
      if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) decl.set(st.name.text, st);
      else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) decl.set(d.name.text, d);
    }
    const direct = new Map<string, Set<string>>(), calls = new Map<string, Set<string>>();
    for (const [n, node] of decl) {
      direct.set(n, new Set(referencesIn(ts, node, sf, names, () => null).filter(r => !r.cap && r.kind === 'access').map(r => r.name)));
      const c = new Set<string>(); const v = (x: import('typescript').Node) => { if (ts.isIdentifier(x) && decl.has(x.text) && x.text !== n) c.add(x.text); ts.forEachChild(x, v); }; v(node); calls.set(n, c);
    }
    const out = new Map<string, Set<string>>();
    for (const n of decl.keys()) {
      const acc = new Set<string>(); const seen = new Set<string>(); const st = [n];
      while (st.length) { const x = st.pop()!; if (seen.has(x)) continue; seen.add(x); for (const m of direct.get(x) ?? []) acc.add(m); for (const y of calls.get(x) ?? []) st.push(y); }
      out.set(n, acc);
    }
    return out;
  };
  const wholeMemo = new Map<string, { g: Map<string, Set<string>>; m: Map<string, Set<string>> } | null>();
  /** the store members the merged text of `mod` reaches under `name` and master's text does not (empty when master has no such text) */
  const newMembersOf = (mod: string, name: string): string[] => {
    if (!wholeMemo.has(mod)) {
      const gt = readAll(plan.merged, [mod]).get(mod); const mt = readAll(plan.master, [mod]).get(mod);
      wholeMemo.set(mod, gt && mt && gt !== mt ? { g: reachOf(mod, gt), m: reachOf(mod, mt) } : null);
    }
    const r = wholeMemo.get(mod); if (!r) return [];
    const g = r.g.get(name); if (!g) return []; const m = r.m.get(name) ?? new Set<string>();
    return [...g].filter(x => !m.has(x)).sort();
  };
  const lateText = (file: string, root: import('typescript').Node, sf: import('typescript').SourceFile, cutIdx: number, unitKey: string) => {
    for (const u of importedUses(ts, root, sf)) {
      const mod = modOf(file, u.spec); const mc = plan.files[mod]; if (mc === undefined || mod === file) continue;
      const at = plan.prs.indexOf(mc); if (at <= cutIdx) continue;
      if (opts.allow?.has(`${file}\t${mod}`) || opts.allow?.has(`${file}\t*`)) continue;
      // a member of a capability that depends on others (members.requires: persistence_journal, managed_persistence) is refused on the Rust arm until that
      // capability is reported as a whole (8.7), whichever text runs: not a text lateness
      const nm = newMembersOf(mod, u.imported).filter(x => { const cls = members.classes[x]; return !cls || !(cls in members.requires) || capsAt[cutIdx].has(cls); }); if (!nm.length) continue;
      findings.push({ rule: 'G', file, line: u.line, cut: plan.prs[cutIdx], member: nm[0], unit: '(whole file)', memberCut: plan.prs[at], memberFile: mod, until: plan.prs[at],
        note: `imports ${u.imported} from ${u.spec}${unitKey ? ` in unit ${unitKey}` : ''}; until ${plan.prs[at]} the cut carries master's text of ${mod}, where ${u.imported} does not reach the store member${nm.length > 1 ? 's' : ''} ${nm.slice(0, 4).join(', ')}${nm.length > 4 ? ', ...' : ''} the merged text reaches (master's text uses executeRaw, which the Rust arm refuses)` });
    }
  };
  // Rule E reads the registry at the cut of its first consumer too: the registry's rows only refuse a path some placed code asks them about
  // (`requirePurgePathServed`, `requireFactPurgeServed`, `*Stops`), so a listed member that lands by that consumer's cut is not late.
  let consumerCut: Map<string, number> | null = null;
  const consumersOf = (registry: string): number => {
    if (!consumerCut) {
      consumerCut = new Map();
      const exportsOfReg = new Map<string, RegExp>();
      for (const r of paths.filter(p => REGISTRY_FILES.test(p))) {
        const t = G.get(r) ?? ''; const ns = [...t.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(\w*(?:Served|Stops))\b/gm)].map(m => m[1]);
        if (ns.length) exportsOfReg.set(r, new RegExp(`\\b(${ns.join('|')})\\s*\\(`));
      }
      const note = (r: string, c: number) => consumerCut!.set(r, Math.min(consumerCut!.get(r) ?? Infinity, c));
      for (const p of paths) {
        if (REGISTRY_FILES.test(p) || /^test\//.test(p)) continue; const t = G.get(p); if (!t) continue;
        const hits = [...exportsOfReg].filter(([, re]) => re.test(t)); if (!hits.length) continue;
        if (plan.files[p] !== undefined) for (const [r] of hits) note(r, plan.prs.indexOf(plan.files[p]));
        else if (plan.hubs[p]) {
          const tree = unitsOf(p, t, collapseSet(p, t, M.get(p) ?? ''));
          for (const [key, pr] of Object.entries(plan.hubs[p])) { const u = tree.units.get(key); if (!u) continue; const ut = t.slice(u.node.getStart(tree.sf), u.node.getEnd()); for (const [r, re] of hits) if (re.test(ut)) note(r, plan.prs.indexOf(pr)); }
        }
      }
    }
    return consumerCut.get(registry) ?? -1;
  };
  const lateRegistry = (file: string, root: import('typescript').Node, sf: import('typescript').SourceFile, cutIdx0: number, unitKey: string) => {
    if (!REGISTRY_FILES.test(file)) return;
    const cutIdx = Math.max(cutIdx0, consumersOf(file));
    const seen = new Set<string>();
    const visit = (n: import('typescript').Node) => {
      if (ts.isStringLiteralLike(n) && names.has(n.text) && !seen.has(n.text) && !ts.isImportDeclaration(n.parent)) {
        seen.add(n.text); const at = place.servedAt(n.text);
        if (at && at.at > cutIdx && !opts.allow?.has(`${file}\t${n.text}`) && !opts.allow?.has(`${file}\t*`))
          findings.push({ rule: 'E', file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, cut: plan.prs[cutIdx], member: n.text, unit: at.unit, memberCut: plan.prs[at.at] ?? '(never)', memberFile: at.file, until: plan.prs[at.at],
            note: `listed by name in the member registry${unitKey ? ` (unit ${unitKey})` : ''}; the pre-write check refuses the whole path on an engine that cannot serve a listed member, so until ${plan.prs[at.at]} a Rust brain stops there` });
      }
      ts.forEachChild(n, visit);
    };
    visit(root);
  };
  const resolveFrom = (from: string) => (spec: string) => {
    if (!spec.startsWith('.')) return null;
    const base = join(dirname(from), spec).replace(/\.js$/, '.ts'); return exportsOf.get(base.endsWith('.ts') ? base : base + '.ts') ?? null;
  };
  // Rule B: the capability a guard asks for is not reported (servedCapabilities, evaluated for the members each cut has) at the guard's cut.
  // At cut c the engine's member table (members/*.ts) holds the members whose row is placed by c, and STORE_MEMBERS those served by c.
  const classes = members.classes; const MEMBER_TABLES = 'src/core/rust-engine/members/';
  const classCutOf = new Map<string, number>();
  {
    const tablePaths = Object.keys({ ...plan.files, ...plan.hubs }).filter(f => f.startsWith(MEMBER_TABLES) && isTs(f));
    const tt = readAll(plan.merged, tablePaths);
    for (const f of tablePaths) {
      const t = tt.get(f) ?? '';
      for (const m of Object.keys(classes)) {
        if (classCutOf.has(m) || !new RegExp(`^\\s+'?${m.replace(/\$/g, '\\$')}'?:\\s*'`, 'm').test(t)) continue;
        const hub = plan.hubs[f]; let c = -1;
        if (plan.files[f] !== undefined) c = plan.prs.indexOf(plan.files[f]);
        else if (hub) for (const [k, pr] of Object.entries(hub)) if (k.endsWith(' / ' + m)) c = Math.max(c, plan.prs.indexOf(pr));
        classCutOf.set(m, c);
      }
    }
  }
  const servedCaps = (c: number): Set<string> => {
    const present = new Set<string>(), refusing = new Set<string>(members.held);
    for (const [m, cls] of Object.entries(classes)) {
      if (cls === 'implemented' || (classCutOf.get(m) ?? -1) > c) continue;
      present.add(cls); const s = members.store[m] ? place.servedAt(m) : null;
      if (!s || s.at > c) refusing.add(cls);
    }
    const out = new Set([...present].filter(x => !refusing.has(x)));
    for (const [cap, needs] of Object.entries(members.requires)) if (needs.some(n => !out.has(n))) out.delete(cap);
    return out;
  };
  const capsAt: Set<string>[] = plan.prs.map((_, c) => servedCaps(c));
  const closure = (cap: string, seen = new Set<string>()): string[] => { if (seen.has(cap)) return []; seen.add(cap); return [cap, ...(members.requires[cap] ?? []).flatMap(d => closure(d, seen))]; };
  function addCap(file: string, line: number, cutIdx: number, cap: string, via: string) {
    if (capsAt[cutIdx].has(cap)) return;
    const from = capsAt.findIndex((s, i) => i > cutIdx && s.has(cap)); if (from < 0) return; // never reported, on G too: not a lateness
    const cut = plan.prs[cutIdx];
    if (opts.allow?.has(`${file}\t*`) || opts.allow?.has(`${file}\tcapability:${cap}`)) return;
    const caps = new Set(closure(cap));
    const lag = Object.entries(classes).filter(([m, c]) => c !== 'implemented' && caps.has(c) && (classCutOf.get(m) ?? -1) <= cutIdx && members.store[m] && place.servedAt(m)!.at > cutIdx)
      .map(([m]) => ({ m, at: place.servedAt(m)!.at })).sort((x, y) => y.at - x.at || x.m.localeCompare(y.m));
    const top = lag.filter(x => x.at === lag[0]?.at).map(x => x.m);
    const m = top[0] ?? '(member table)'; const s = top[0] ? place.servedAt(top[0]) : null;
    findings.push({ rule: 'B', file, line, cut, member: m, unit: s?.unit ?? '', memberCut: plan.prs[s?.at ?? from], memberFile: s?.file ?? '', until: plan.prs[from],
      note: `${via} asks for capability ${cap}, which the Rust engine reports only from ${plan.prs[from]} (${top.length ? `lagging member${top.length > 1 ? 's' : ''}: ${top.slice(0, 4).join(', ')}${top.length > 4 ? ', ...' : ''}` : 'no member of it is in the table yet'})` });
  }
  for (const p of paths) {
    const text = G.get(p); if (text == null || !(rx.test(text) || /^import\s/m.test(text))) continue;
    if (plan.masterOnly.includes(p)) continue;
    const exp = resolveFrom(p);
    if (plan.files[p] !== undefined) {
      const c = plan.prs.indexOf(plan.files[p]);
      const sf = ts.createSourceFile(p, text, ts.ScriptTarget.Latest, true, p.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      lateUnits(p, sf, sf, c, ''); lateText(p, sf, sf, c, ''); lateRoutes(p, sf, sf, c, ''); lateRegistry(p, sf, sf, c, '');
      const seen = new Set<string>();
      for (const r of referencesIn(ts, sf, sf, names, exp)) { if (r.cap) { addCap(p, r.line, c, r.cap, r.name); continue; } if (seen.has(r.name) || ((members.store[r.name].defs ?? members.store[r.name].files).includes(p))) continue; seen.add(r.name); add('A', p, r.line, c, r.name, r.kind); }
    } else if (plan.hubs[p]) {
      const tree = unitsOf(p, text, collapseSet(p, text, M.get(p) ?? ''));
      const seen = new Set<string>();
      for (const [key, pr] of Object.entries(plan.hubs[p])) {
        const u = tree.units.get(key); if (!u) continue;
        const c = plan.prs.indexOf(pr);
        if (p === INDEX) continue; // the table of members is the placement itself
        lateUnits(p, u.node, tree.sf, c, key); lateText(p, u.node, tree.sf, c, key); if (p !== ROUTES_FILE) lateRoutes(p, u.node, tree.sf, c, key); lateRegistry(p, u.node, tree.sf, c, key);
        for (const r of referencesIn(ts, u.node, tree.sf, names, exp)) {
          if (r.cap) { addCap(p, r.line, c, r.cap, `${r.name} in unit ${key}`); continue; }
          if ((members.store[r.name].defs ?? members.store[r.name].files).includes(p) && unitNameOf(key) === r.name) continue; // a member naming itself
          const k = key + '\0' + r.name; if (seen.has(k)) continue; seen.add(k);
          add('A', p, r.line, c, r.name, `${r.kind} in unit ${key}`);
        }
      }
    }
  }
  // Rule F: the parity cases (test/engine-parity/*.test.ts) name the members they cover (`methods: [...]`); on the Rust arm each must be served.
  // A case with `requires` is skipped there when the capability is missing, so it is not read. Scanned whatever --include-tests says.
  {
    const PARITY = /^test\/engine-parity\/[^/]+\.test\.ts$/;
    const listed = git(['ls-tree', '-r', '--name-only', plan.merged, 'test/engine-parity/']).toString().split('\n').filter(f => PARITY.test(f) && !plan.masterOnly.includes(f));
    const harnessAt = (() => { // the cut that lands the Rust arm's tally (rust-tally.ts, the first cut where the arm runs against pins)
      const f = 'test/engine-parity/rust-tally.ts'; if (plan.files[f] !== undefined) return plan.prs.indexOf(plan.files[f]);
      const h = plan.hubs[f]; return h ? Math.min(...Object.values(h).map(pr => plan.prs.indexOf(pr))) : 0;
    })();
    const texts = readAll(plan.merged, listed);
    for (const p of listed) {
      const text = texts.get(p); if (!text || !/methods\s*:/.test(text)) continue;
      const sf = ts.createSourceFile(p, text, ts.ScriptTarget.Latest, true);
      const whole = plan.files[p]; const hub = plan.hubs[p];
      let ranges: { start: number; end: number; cut: number; key: string }[] = [];
      if (whole === undefined && hub) {
        const tree = unitsOf(p, text, collapseSet(p, text, M.get(p) ?? readAll(plan.master, [p]).get(p) ?? ''));
        for (const [key, pr] of Object.entries(hub)) { const u = tree.units.get(key); if (u) ranges.push({ start: u.node.getStart(tree.sf), end: u.node.getEnd(), cut: plan.prs.indexOf(pr), key }); }
      }
      const seen = new Set<string>();
      const visit = (n: import('typescript').Node) => {
        if (ts.isObjectLiteralExpression(n)) {
          const prop = (k: string) => n.properties.find(x => ts.isPropertyAssignment(x) && (ts.isIdentifier(x.name) || ts.isStringLiteral(x.name)) && x.name.text === k) as import('typescript').PropertyAssignment | undefined;
          const ms = prop('methods');
          if (ms && ts.isArrayLiteralExpression(ms.initializer) && !prop('requires')) {
            const pos = n.getStart(sf);
            const inner = ranges.filter(r => r.start <= pos && pos < r.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
            const c = Math.max(whole !== undefined ? plan.prs.indexOf(whole) : inner ? inner.cut : -1, harnessAt);
            for (const el of ms.initializer.elements) if (ts.isStringLiteralLike(el) && names.has(el.text)) {
              const k = `${inner?.key ?? ''}\0${pos}\0${el.text}`; if (seen.has(k)) continue; seen.add(k);
              const at = place.servedAt(el.text);
              if (!at || at.at <= c || opts.allow?.has(`${p}\t${el.text}`) || opts.allow?.has(`${p}\t*`)) continue;
              findings.push({ rule: 'F', file: p, line: sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1, cut: plan.prs[c], member: el.text, unit: at.unit, memberCut: plan.prs[at.at] ?? '(never)', memberFile: at.file, until: plan.prs[at.at],
                note: `a parity case${inner ? ` (unit ${inner.key})` : ''} lists ${el.text} in \`methods\`; on the Rust arm it stops on that member until ${plan.prs[at.at]}` });
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
  }
  // a cut X is hit by a finding when the file is placed at or before X and the member (or the capability) is served only after X
  const hit = (f: Finding) => !wanted || [...wanted].some(x => { const xi = plan.prs.indexOf(x); return plan.prs.indexOf(f.cut) <= xi && xi < plan.prs.indexOf(f.until); });
  return findings.filter(hit).sort((a, b) => plan.prs.indexOf(a.cut) - plan.prs.indexOf(b.cut) || a.file.localeCompare(b.file) || a.line - b.line);
}

export function format(f: Finding): string {
  if (f.rule === 'C') return `${f.file}:${f.line}: late unit ${f.member}: placed at ${f.cut} but ${f.member} (${f.unit} in ${f.memberFile}) is placed at ${f.memberCut}; ${f.note}`;
  if (f.rule === 'E') return `${f.file}:${f.line}: late registry member ${f.member}: placed at ${f.cut} but ${f.member} (${f.unit} in ${f.memberFile}) lands in ${f.memberCut}; ${f.note}`;
  if (f.rule === 'F') return `${f.file}:${f.line}: late parity method ${f.member}: the case runs from ${f.cut} but ${f.member} (${f.unit} in ${f.memberFile}) lands in ${f.memberCut}; ${f.note}`;
  if (f.rule === 'G') return `${f.file}:${f.line}: late text ${f.memberFile}: placed at ${f.cut} but the merged text of ${f.memberFile} lands in ${f.memberCut}; ${f.note}`;
  if (f.rule === 'D') return `${f.file}:${f.line}: late route ${f.member}: placed at ${f.cut} but the route entry of ${f.member} (${f.unit}) is placed at ${f.memberCut}; ${f.note}`;
  return f.rule === 'A'
    ? `${f.file}:${f.line}: late member ${f.member}: placed at ${f.cut} but ${f.member} (${f.unit} in ${f.memberFile}) lands in ${f.memberCut}; on the Rust arm the store lacks it until ${f.memberCut} [${f.note}]`
    : `${f.file}:${f.line}: late capability: placed at ${f.cut}, ${f.note}; gating member ${f.member} (${f.unit} in ${f.memberFile}) is placed at ${f.memberCut}`;
}
export const TSV_HEADER = ['rule', 'file', 'line', 'cut', 'member', 'member_unit', 'member_cut', 'member_file', 'resolved_at', 'note'].join('\t');
export const tsvRow = (f: Finding) => [f.rule, f.file, f.line, f.cut, f.member, f.unit, f.memberCut, f.memberFile, f.until, f.note].join('\t');

export function loadMembers(path: string): Members { return JSON.parse(readFileSync(path, 'utf8')); }
export function defaultMembersPath(plan: Plan): string {
  return process.env.LATEMEMBER_MEMBERS ?? join(dirname(new URL(import.meta.url).pathname), `late-members.${plan.merged.slice(0, 10)}.json`);
}
export function loadAllow(path: string | undefined): Set<string> {
  const s = new Set<string>(); if (!path || !existsSync(path)) return s;
  for (const l of readFileSync(path, 'utf8').split('\n')) { if (!l.trim() || l.startsWith('#')) continue; const [file, member] = l.split('\t'); s.add(`${file}\t${member}`); }
  return s;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const optAll = (k: string) => args.flatMap((a, i) => (a === k ? [args[i + 1]] : []));
  const planPath = opt('--plan'); if (!planPath) { console.error('usage: latemember.ts --plan <cut-plan.json> [--repo <path>] [--cut <id>]... [--tsv <file>] [--members <json>] [--allow <tsv>] [--include-tests] [--baseline <tsv>] [--write-baseline <tsv>] [--quiet]'); process.exit(2); }
  const plan: Plan = JSON.parse(readFileSync(planPath, 'utf8'));
  const mp = opt('--members') ?? defaultMembersPath(plan);
  if (!existsSync(mp)) { console.error(`late-member check: no member map ${mp} for merged tree ${plan.merged}; make one with dump-members.ts (see LATEMEMBER.md)`); process.exit(2); }
  const cuts = optAll('--cut'); for (const c of cuts) if (!plan.prs.includes(c)) { console.error(`unknown PR id ${c}`); process.exit(2); }
  const found = await check({ repo: opt('--repo') ?? process.cwd(), plan, members: loadMembers(mp), cuts: cuts.length ? cuts : undefined, includeTests: args.includes('--include-tests'), allow: loadAllow(opt('--allow') ?? join(dirname(new URL(import.meta.url).pathname), 'late-member-allow.tsv')) });
  const tsv = opt('--tsv'); if (tsv) writeFileSync(tsv, [TSV_HEADER, ...found.map(tsvRow)].join('\n') + '\n');
  const bkey = (f: Finding) => `${f.rule}\t${f.file}\t${f.member}\t${f.cut}`;
  const wb = opt('--write-baseline'); if (wb) writeFileSync(wb, ['# late-member baseline: findings known (not triaged, not accepted) when it was written; key = rule, file, member, cut', ...[...new Set(found.map(bkey))].sort()].join('\n') + '\n');
  const bp = opt('--baseline') ?? process.env.LATEMEMBER_BASELINE; const known = new Set<string>();
  if (bp) { if (!existsSync(bp)) { console.error(`late-member check: no baseline ${bp}`); process.exit(2); } for (const l of readFileSync(bp, 'utf8').split('\n')) if (l.trim() && !l.startsWith('#')) known.add(l); }
  const fresh = bp ? found.filter(f => !known.has(bkey(f))) : found;
  if (!args.includes('--quiet')) for (const f of fresh) console.error(format(f));
  console.log(`late-member check: ${found.length} finding(s) over ${cuts.length ? cuts.join(' ') : 'all cuts'}${bp ? `; ${found.length - fresh.length} in the baseline, ${fresh.length} new` : ''}`);
  process.exit(fresh.length ? 4 : 0);
}
