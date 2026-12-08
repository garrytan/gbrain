#!/usr/bin/env bun
/**
 * Refuse Rust cuts that undo master. Approval: owner go-ahead, Dec 7.
 * Shared definition for CI, the parts cutter and the part driver:
 * `bun scripts/check-master-preserved.ts [--repo <path>] [--head <commit>] [--no-fetch]`.
 * Default: fetch origin/master, inspect committed trees only, exit 1 for drift,
 * 2 for unavailable history/invalid policy. --no-fetch is for offline fixtures
 * whose caller already fetched master; workflows fetch exactly once before calling.
 *
 * Inspect merge-base and cut-plan history, then compare differing paths against
 * all master history, including rename sources. Novel shared-file edits pass. Only stale copies
 * and unlisted deletions fail. Policy comes from trusted master and binds path,
 * current master blob/mode, candidate blob/mode and reason. A stale-copy exception
 * must name every undone masterCommit; path-only exemptions cannot hide reverts.
 * A deletion or resurrection exception expires once master changes the path after
 * its masterCommit, even back to the bound pair. Non-ancestor rows are reported and ignored.
 * Callers can import inspectMasterPreserved to inspect pinned commits without
 * checkout changes. This does not implement cutter stale-base/test-delete rules.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import type * as ts from 'typescript';

type TypeScript = typeof ts;

const PLAN = 'docs/handoff/parts-cutter/cut-plan.json';
const ALLOWLIST = 'scripts/master-preserved-allowlist.json';
type RevertedCommit = { commit: string; paths: string[] };

function git(root: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.error?.message ?? r.stderr.trim()}`);
  return r.stdout;
}
function commitId(root: string, ref: string): string {
  return git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
}
function tree(root: string, ref: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const row of git(root, 'ls-tree', '-r', '-z', ref).split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    entries.set(row.slice(tab + 1), row.slice(0, tab));
  }
  return entries;
}
function jsonFile(root: string, head: string, entries: Map<string, string>, path: string): unknown {
  if (!entries.has(path)) return undefined;
  if (!entries.get(path)!.startsWith('100644 blob ') && !entries.get(path)!.startsWith('100755 blob ')) {
    throw new Error(`${path} must be a regular JSON file`);
  }
  return JSON.parse(git(root, 'show', `${head}:${path}`));
}
type Exception = { path: string; masterBlob: string | null; masterMode: string | null; headBlob: string | null; headMode: string | null; reason: string; masterCommit?: string };
function exceptions(value: unknown, masterTree: Map<string, string>, headTree: Map<string, string>, root: string, master: string, ignored: Exception[]): Map<string, Exception[]> {
  if (value === undefined) return new Map();
  if (!Array.isArray(value)) throw new Error(`${ALLOWLIST} must contain change-bound entries`);
  const allowed = new Map<string, Exception[]>();
  for (const row of value as Exception[]) {
    if (!row || typeof row.path !== 'string' || !row.path || row.path.startsWith('/')
      || row.path.split('/').some(p => !p || p === '.' || p === '..') || /[*?\[\]\\\x00-\x1f]/.test(row.path)
      || (row.masterCommit !== undefined && !/^[a-f0-9]{40}$/.test(row.masterCommit))
      || typeof row.reason !== 'string' || !row.reason.trim()
      || !(row.masterBlob === null ? row.masterMode === null : typeof row.masterBlob === 'string' && /^[a-f0-9]{40}$/.test(row.masterBlob) && /^(100644|100755|120000|160000)$/.test(row.masterMode ?? ''))
      || !(row.headBlob === null ? row.headMode === null : typeof row.headBlob === 'string' && /^[a-f0-9]{40}$/.test(row.headBlob) && /^(100644|100755|120000|160000)$/.test(row.headMode ?? ''))) {
      throw new Error(`${ALLOWLIST}: invalid change-bound exception`);
    }
    const matches = (entry: string | undefined, blob: string | null, mode: string | null) =>
      blob === null ? entry === undefined : entry === `${mode} ${mode === '160000' ? 'commit' : 'blob'} ${blob}`;
    if (!matches(masterTree.get(row.path), row.masterBlob, row.masterMode) || !matches(headTree.get(row.path), row.headBlob, row.headMode)) continue;
    // A row naming a commit outside master history approves nothing; report it, never abort.
    if (row.masterCommit && spawnSync('git', ['merge-base', '--is-ancestor', row.masterCommit, master], { cwd: root }).status !== 0) ignored.push(row);
    else allowed.set(row.path, [...(allowed.get(row.path) ?? []), row]);
  }
  return allowed;
}

function uniqueMergeBase(root: string, a: string, b: string): string {
  const bases = git(root, 'merge-base', '--all', a, b).trim().split('\n').filter(Boolean);
  if (bases.length !== 1) throw new Error('multiple_merge_bases: ambiguous touched-path scope; merge current master plainly');
  return bases[0]!;
}

export function inspectMasterPreserved(root: string, headRef = 'HEAD', masterRef = 'origin/master', bootstrapPolicy = false) {
  root = git(root, 'rev-parse', '--show-toplevel').trim();
  if (git(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false') throw new Error('Full history required; shallow repository refused');
  const head = commitId(root, headRef);
  const master = commitId(root, masterRef);
  const bases = new Set([uniqueMergeBase(root, head, master)]);
  const headTree = tree(root, head);
  const masterTree = tree(root, master);
  const plan = jsonFile(root, head, headTree, PLAN);
  if (plan !== undefined) {
    if (!plan || typeof plan !== 'object' || !('master' in plan) || typeof plan.master !== 'string' || !/^[a-f0-9]{40}$/.test(plan.master)) {
      throw new Error(`${PLAN}: master must be a full commit SHA`);
    }
    const base = commitId(root, plan.master);
    // An unrelated or future plan base must not silently produce an empty range.
    git(root, 'merge-base', '--is-ancestor', base, master);
    bases.add(base);
  }
  // Merging master makes the ordinary merge-base too recent to see a tree reset.
  const branchCommits = git(root, 'rev-list', '--first-parent', '--reverse', head, '--not', master).trim().split('\n').filter(Boolean);
  if (branchCommits.length) {
    const first = branchCommits[0]!;
    const parents = git(root, 'rev-list', '--parents', '-n', '1', first).trim().split(' ').slice(1);
    if (!parents[0]) throw new Error('Cannot compute original branch fork');
    bases.add(git(root, 'merge-base', parents[0], master).trim());
  }
  // Policy comes from trusted master, never the candidate. Only initial rollout
  // may explicitly use candidate policy while master has no checker.
  if (bootstrapPolicy && masterTree.has('scripts/check-master-preserved.ts')) throw new Error('Bootstrap forbidden once master has the checker');
  const policyRef = bootstrapPolicy ? head : master;
  const ignoredExceptions: Exception[] = [];
  const allow = exceptions(jsonFile(root, policyRef, bootstrapPolicy ? headTree : masterTree, ALLOWLIST), masterTree, headTree, root, master, ignoredExceptions);
  const commits = new Set<string>();
  for (const base of bases) {
    if (!base) throw new Error('Cannot compute merge-base');
    for (const c of git(root, 'rev-list', '--reverse', `${base}..${master}`).trim().split('\n').filter(Boolean)) commits.add(c);
  }
  const fork = uniqueMergeBase(root, head, master);
  const touched = new Set(git(root, 'diff', '--name-only', '--no-renames', '-z', fork, head).split('\0').filter(Boolean));
  const differences = git(root, 'diff', '--name-only', '--no-renames', '-z', master, head).split('\0').filter(path => path && touched.has(path));
  const staleCopies: string[] = [];
  const unlistedDeletions: string[] = [];
  const undone = new Map<string, Set<string>>();
  const record = (commit: string, path: string) => {
    const paths = undone.get(commit) ?? new Set<string>(); paths.add(path); undone.set(commit, paths);
  };
  // Read master history once; per-path git log calls make large cuts quadratic.
  let firstParents: Set<string> | undefined;
  const mainline = () => firstParents ??= new Set(git(root, 'rev-list', '--first-parent', master).trim().split('\n'));
  const histories = new Map<string, { commit: string; blob: string; mode: string; oldBlob: string; oldMode: string }[]>();
  // Merges count only for what they changed against their first parent; side commits keep their own rows.
  const tokens = git(root, 'log', '--topo-order', '--diff-merges=first-parent', '--format=COMMIT:%H', '--raw', '-z', '--no-abbrev', '--find-renames', master).split('\0');
  const renamed = new Map<string, Set<string>>();
  let commit = '';
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!.trim();
    if (token.startsWith('COMMIT:')) { commit = token.slice(7); continue; }
    if (!token.startsWith(':')) continue;
    let path = tokens[++i]!; const fields = token.split(' ');
    if (fields[4]?.startsWith('R')) { const old = path; const deleted = histories.get(old) ?? []; deleted.push({ commit, mode: '000000', blob: '0'.repeat(40), oldBlob: fields[2]!, oldMode: fields[0]!.slice(1) }); histories.set(old, deleted); path = tokens[++i]!; const sources = renamed.get(path) ?? new Set<string>(); sources.add(old); renamed.set(path, sources); } const blob = fields[3]!; const mode = fields[1]!;
    const rows = histories.get(path) ?? []; rows.push({ commit, blob, mode, oldBlob: fields[2]!, oldMode: fields[0]!.slice(1) }); histories.set(path, rows);
  }
  // A byte-identical move is not an undo: the same mode and blob live at a path the other tree lacks.
  // One-to-one over paths this PR touched: a master file the stale branch merely lacks is no move source. Splits, plain deletes and the empty blob still fail.
  const only = (a: Map<string, string>, b: Map<string, string>) => { const n = new Map<string, number>(); for (const [p, e] of a) if (!b.has(p) && touched.has(p)) n.set(e, (n.get(e) ?? 0) + 1); return n; };
  const masterOnly = only(masterTree, headTree); const headOnly = only(headTree, masterTree);
  const moved = (entry: string, from: Map<string, number>, into: Map<string, number>) =>
    !entry.endsWith(' e69de29bb2d1d6434b8b29ae775ad8c2e48c5391') && (from.get(entry) ?? 0) <= (into.get(entry) ?? 0);
  for (const path of differences) {
    const current = masterTree.get(path); const candidate = headTree.get(path);
    // Include merged side branches and old paths across master renames.
    const sources = new Set([path]);
    for (const source of sources) for (const old of renamed.get(source) ?? []) sources.add(old);
    const history = [...sources].flatMap(source => histories.get(source) ?? []);
    const exactHistory = histories.get(path) ?? [];
    // Master's effective last change is its newest mainline row; a side re-add that a later merge discarded is not one.
    const latest = exactHistory.find(row => mainline().has(row.commit));
    const rows = allow.get(path) ?? [];
    const names = (undone: string) => rows.some(row => row.masterCommit === undone);
    // Bound to master as of masterCommit: any later change to the path, even a restore, expires it.
    // Unsimplified: a merge picking a side must not hide a master change. Commits count; merges only when they differ from every parent.
    const unchangedSince = () => rows.some(row => row.masterCommit
      && !git(root, '--literal-pathspecs', 'rev-list', '--full-history', '--no-merges', '-n', '1', `${row.masterCommit}..${master}`, '--', path).trim()
      && !git(root, '--literal-pathspecs', 'log', '--merges', '--full-history', '--cc', '--format=', '--name-only', `${row.masterCommit}..${master}`, '--', path).trim());
    if (current && !candidate) {
      if (moved(current, masterOnly, headOnly)) continue;
      if (!unchangedSince()) { unlistedDeletions.push(path); if (history[0]) record(history[0].commit, path); }
      continue;
    }
    if (!candidate || candidate === current) continue;
    if (!current && latest?.mode === '000000') {
      if (moved(candidate, headOnly, masterOnly)) continue;
      if (!unchangedSince()) { staleCopies.push(path); record(latest.commit, path); }
      continue;
    }
    const [mode, , blob] = candidate.split(' ');
    const combinedRollback = history.find(row => row.oldBlob !== row.blob && row.oldMode !== row.mode
      && ((blob === row.oldBlob && mode === row.mode) || (mode === row.oldMode && blob === row.blob)));
    if (combinedRollback && !names(combinedRollback.commit)) { staleCopies.push(path); record(combinedRollback.commit, path); }
    // First-parent rows omit a merge that kept its first parent over a side carrying this revision; it discarded it.
    const ancestor = (a: string, b: string) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root }).status === 0;
    const same = (a: string, b: string) => spawnSync('git', ['--literal-pathspecs', 'diff', '--quiet', a, b, '--', path], { cwd: root }).status === 0;
    // A revision on mainline cannot have been discarded by a later merge; only side revisions need the walk.
    // A component check compares only the mode (field 0) or blob (field 2): a merge that kept master's mode but wrote a third body still discarded the side's mode.
    const field = (commit: string, at: 0 | 2) => git(root, '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', path).split(/\s/)[at] ?? '';
    const keeps = (a: string, b: string, at?: 0 | 2) => at === undefined ? same(a, b) : field(a, at) === field(b, at);
    const discards = (revision: string, at?: 0 | 2) => mainline().has(revision) ? [] : git(root, '--literal-pathspecs', 'log', '--merges', '--full-history', '--ancestry-path', '--format=%H %P', `${revision}..${master}`, '--', path)
      .trim().split('\n').filter(Boolean).map(line => line.split(' ')).filter(([merge, first, ...sides]) => !ancestor(revision, first!)
        && keeps(first!, merge!, at) && sides.some(side => ancestor(revision, side) && !keeps(side, merge!, at))).map(([merge]) => merge!);
    // Content and mode also roll back alone: a later chmod must not hide a restored old body, nor a later edit a restored old mode.
    const [currentMode, , currentBlob] = (current ?? '').split(' ');
    if (current && !history.some(row => row.blob === blob && row.mode === mode)) {
      for (const [held, changed, part] of [[(row: typeof history[number]) => row.blob === blob && blob !== currentBlob, (row: typeof history[number]) => row.oldBlob !== row.blob, 2],
        [(row: typeof history[number]) => row.mode === mode && mode !== currentMode, (row: typeof history[number]) => row.oldMode !== row.mode, 0]] as const) {
        // A side row whose component a later merge discarded is not master's effective history: it neither holds nor changes that component.
        const kept = (row: typeof history[number]) => discards(row.commit, part).length === 0;
        const at = history.findIndex(row => held(row) && kept(row));
        const denied = at < 0 ? [] : history.slice(0, at).filter(row => changed(row) && kept(row)).map(row => row.commit).filter(undone => !names(undone));
        if (denied.length) { if (!staleCopies.includes(path)) staleCopies.push(path); for (const undone of denied) record(undone, path); }
      }
    }
    const newer: string[] = [];
    for (const revision of history) {
      if (revision.blob === blob && revision.mode === mode) {
        newer.push(...discards(revision.commit));
        // Approval is scoped to the undone commits a row names, never every newer commit.
        const denied = newer.filter(undone => !names(undone));
        if (denied.length) { staleCopies.push(path); for (const commit of denied) record(commit, path); }
        break;
      }
      newer.push(revision.commit);
    }
  }
  const reverted: RevertedCommit[] = [...undone].map(([commit, paths]) => ({ commit, paths: [...paths].sort() }));
  return { head, master, bases: [...bases], checked: new Set([...commits, ...undone.keys()]).size, reverted, staleCopies, unlistedDeletions, ignoredExceptions };
}

// Files that decide or wire an engine, not ordinary engine consumers.
const ENGINE_WIRING = new Set([
  'scripts/dev/rust-engine-bootstrap.sh', // installs the Rust engine development toolchain
  'src/core/engine-capabilities.ts', // defines reported capabilities and operation admission
  'src/core/sql-engine-kind.ts', // classifies SQL versus Rust execution
  'src/core/engine-factory.ts', // wraps the selected engine
  'src/core/engine-construct.ts', // chooses and constructs an engine
  'src/core/engine-connect.ts', // wires engine connection lifecycle
  'src/core/engine-open.ts', // opens the configured engine
  'src/core/engine.ts', // defines the engine wiring contract
  'src/core/embedded-engine.ts', // constructs the embedded engine wrapper
  'src/core/degraded-engine.ts', // wires the fallback engine wrapper
]);
export function isRustPullRequest(root: string, headRef: string, branch: string): boolean {
  root = git(root, 'rev-parse', '--show-toplevel').trim();
  const head = commitId(root, headRef); const master = commitId(root, 'origin/master');
  const bases = git(root, 'merge-base', '--all', master, head).trim().split('\n').filter(Boolean);
  const refs = [...new Set([head, ...bases, master])];
  for (const ref of refs) routingOptions(root, ref);
  if (/^(rust-engine\/|vorflux\/part)/.test(branch) || branch === 'vorflux/ci-refuse-master-undo') return true;
  // Criss-cross history has no single fork: route on what merging the candidate would change in master,
  // including every conflicted path, never on master's own commits.
  const changed = bases.length === 1 ? git(root, 'diff', '--name-only', '--no-renames', '-z', bases[0]!, head).split('\0').filter(Boolean) : mergedChanges(root, master, head);
  if (changed.some(path => ENGINE_WIRING.has(path) || /^(rust\/|src\/commands\/rust-|src\/core\/rust-engine|src\/shadow\/|test\/engine-parity\/|test\/rust-|docs\/handoff\/parts-cutter\/|scripts\/(check-master-preserved\.ts|master-preserved-allowlist\.json)$|\.github\/workflows\/rust-)/.test(path))) return true;
  // Scan both committed sides so deletion, rename and import removal still select.
  // Resolve each side's own tsconfig paths; never load or execute candidate code.
  return refs.some(ref => hasChangedAddonImporter(root, ref, changed));
}

function mergedChanges(root: string, master: string, head: string): string[] {
  const r = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', master, head], { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (r.error || (r.status !== 0 && r.status !== 1)) throw new Error(`git merge-tree failed: ${r.error?.message ?? r.stderr.trim()}`);
  const [tree, ...conflicted] = r.stdout.split('\0').filter(Boolean);
  if (!/^[0-9a-f]{40,64}$/.test(tree ?? '')) throw new Error('git merge-tree failed: no result tree');
  return [...new Set([...git(root, 'diff', '--name-only', '--no-renames', '-z', master, tree!).split('\0').filter(Boolean), ...conflicted])];
}
// tsconfig is JSONC: drop comments, then trailing commas, outside strings; JSON.parse still rejects the rest.
function parseJsonc(text: string): unknown {
  const bare = text.replace(/^\uFEFF/, '').replace(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n\r\u2028\u2029]*|[\u2028\u2029]|\/\*[\s\S]*?\*\//g, m => m.startsWith('"') ? m : ' ');
  return JSON.parse(bare.replace(/"(?:[^"\\\n]|\\.)*"|,(\s*[}\]])/g, (m, tail?: string) => tail ?? m));
}
function routingOptions(root: string, ref: string) {
  const config = tree(root, ref).has('tsconfig.json') ? parseJsonc(git(root, 'show', `${ref}:tsconfig.json`)) : {};
  const plain = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!plain(config) || (config.compilerOptions !== undefined && !plain(config.compilerOptions))) throw new Error('unsupported_tsconfig_object: expected plain tsconfig and compilerOptions objects');
  const options = config.compilerOptions ?? {};
  if (options.baseUrl !== undefined && options.baseUrl !== '.' && options.baseUrl !== './') throw new Error('unsupported_tsconfig_baseUrl: expected ".", "./" or absent');
  const paths = options.paths;
  if (paths !== undefined && (paths === null || typeof paths !== 'object' || Array.isArray(paths) ||
    Object.entries(paths).some(([pattern, targets]) => !pattern || (pattern.match(/\*/g)?.length ?? 0) > 1 ||
      !Array.isArray(targets) || targets.length === 0 || targets.some(target => typeof target !== 'string' || !target ||
        (target.match(/\*/g)?.length ?? 0) > (pattern.includes('*') ? 1 : 0)))))
    throw new Error('unsupported_tsconfig_paths: expected exact or single-wildcard keys with nonempty string target arrays');
  return options;
}

let typescript: TypeScript | undefined;
// Load the locked compiler by absolute path from the trusted install beside this checker: its own directory, or the
// checkout root when it runs from that checkout's scripts/. Nothing searches for it, so an ancestor node_modules,
// NODE_PATH or a --repo checkout (a local review can point it at a pull request) never supplies code.
function loadTypeScript(): TypeScript {
  if (typescript) return typescript;
  const dir = dirname(import.meta.path);
  const file = (basename(dir) === 'scripts' ? [dir, dirname(dir)] : [dir])
    .map(base => join(base, 'node_modules/typescript/lib/typescript.js')).find(path => existsSync(path));
  if (!file) throw new Error('typescript_unavailable: run bun install --frozen-lockfile in the trusted checkout beside this checker');
  return typescript = require(file) as TypeScript;
}

// What an expression can do to module loading. loader: calling or constructing it loads its first argument (require
// on any receiver, Module._load, Worker, SharedWorker, child_process.fork, and what createRequire returns). producer:
// calling it returns a loader (createRequire). root: an object holding those under some key (module, Module,
// globalThis, global, self, window, process, import.meta, the module, worker_threads and child_process modules).
// run: it runs text as code (eval, Function).
type Capability = 'loader' | 'producer' | 'root' | 'run' | undefined;
const LOAD_KEYS = new Set(['require', '_load', 'Worker', 'SharedWorker', 'fork']);
const ROOT_NAMES = new Set(['module', 'Module', 'globalThis', 'global', 'self', 'window', 'process']);
const ROOT_KEYS = new Set([...ROOT_NAMES, 'constructor', 'mainModule', 'default']);
const CAPABILITY_TEXTS = new Set([...LOAD_KEYS, 'createRequire', 'eval', 'Function', 'mainModule']);
const CAPABILITY_MODULE = /^(?:node:)?(?:module|worker_threads|child_process)$/;
const capabilityOfKey = (key: string): Capability => LOAD_KEYS.has(key) ? 'loader' : key === 'createRequire' ? 'producer'
  : key === 'eval' || key === 'Function' ? 'run' : undefined;
const strongest = (a: Capability, b: Capability): Capability =>
  (['run', 'loader', 'producer', 'root'] as const).find(k => a === k || b === k);
// A URL, an escape or a query can name the loader in text no path comparison sees. A leading `#` is a package
// subpath import, which hasChangedAddonImporter resolves.
const urlLike = (text: string): boolean => /[%?]/.test(text) || text.slice(1).includes('#') || (/^[a-z][a-z0-9+.-]+:/i.test(text) && !/^(?:node|bun):/.test(text));

// Every module path a parsed file can name, and whether the file can load a module this cannot name (`unresolved`).
// Positive: import/export declarations (type-only too), import-equals, `typeof import()` (JSDoc types and `@import`
// tags too), triple-slash path references, and every argument of any call or `new`. Strings, templates, `+` and
// values bound to a same-file name (every scope shares one name, values deduplicated) fold to text.
// Fail closed: `unresolved` is set when the argument of a dynamic import or a loader is not a fully folded string
// (an unknown or imported name, a parameter, a function or method result, a compound assignment, a value past the
// fold budget) or folds to a URL, an escape or a query; when a loader, producer or root escapes into a value the
// analysis does not follow; when code runs text (eval, Function, a `.constructor` call); or when a string names one.
function loadedSpecifiers(tsc: TypeScript, path: string, source: string): { specifiers: string[]; modules: string[]; unresolved: boolean } {
  const kind = /\.tsx$/.test(path) ? tsc.ScriptKind.TSX : /\.jsx$/.test(path) ? tsc.ScriptKind.JSX : /\.[cm]?js$/.test(path) ? tsc.ScriptKind.JS : tsc.ScriptKind.TS;
  const file = tsc.createSourceFile(path, source, tsc.ScriptTarget.Latest, true, kind);
  const S = tsc.SyntaxKind;
  const bindings = new Map<string, ts.Expression[]>();
  // Names that can also hold a value outside the file's text or the folded assignments: parameters, destructured,
  // imported, declared without a value, function and class names, compound and destructuring assignment targets.
  const open = new Set<string>();
  const destructured = new Map<string, ts.BindingElement[]>();
  const imported = new Map<string, Capability>();
  const bind = (name: string, value: ts.Expression) => { const values = bindings.get(name); if (values) values.push(value); else bindings.set(name, [value]); };
  const push = <T>(map: Map<string, T[]>, name: string, value: T) => { const values = map.get(name); if (values) values.push(value); else map.set(name, [value]); };
  const openTargets = (node: ts.Node): void => { if (tsc.isIdentifier(node)) open.add(node.text); else tsc.forEachChild(node, openTargets); };
  const collect = (node: ts.Node): void => {
    if (tsc.isVariableDeclaration(node) && tsc.isIdentifier(node.name)) {
      if (node.initializer) bind(node.name.text, node.initializer); else open.add(node.name.text);
    } else if ((tsc.isParameter(node) || tsc.isBindingElement(node)) && tsc.isIdentifier(node.name)) {
      open.add(node.name.text);
      if (node.initializer) bind(node.name.text, node.initializer);
      if (tsc.isBindingElement(node)) push(destructured, node.name.text, node);
    } else if (tsc.isBinaryExpression(node) && tsc.isIdentifier(node.left)) {
      if (node.operatorToken.kind === S.EqualsToken) bind(node.left.text, node.right);
      else if (node.operatorToken.kind >= S.FirstCompoundAssignment && node.operatorToken.kind <= S.LastCompoundAssignment) open.add(node.left.text);
    } else if (tsc.isBinaryExpression(node) && node.operatorToken.kind === S.EqualsToken) openTargets(node.left);
    else if ((tsc.isPrefixUnaryExpression(node) || tsc.isPostfixUnaryExpression(node)) && tsc.isIdentifier(node.operand)) open.add(node.operand.text);
    else if ((tsc.isForOfStatement(node) || tsc.isForInStatement(node)) && !tsc.isVariableDeclarationList(node.initializer)) openTargets(node.initializer);
    else if ((tsc.isFunctionLike(node) || tsc.isClassLike(node)) && node.name && tsc.isIdentifier(node.name)) open.add(node.name.text);
    else if (tsc.isImportDeclaration(node) && node.importClause) {
      const fromCapability = tsc.isStringLiteral(node.moduleSpecifier) && CAPABILITY_MODULE.test(node.moduleSpecifier.text);
      const clause = node.importClause; const named = clause.namedBindings;
      if (clause.name) { open.add(clause.name.text); if (fromCapability) imported.set(clause.name.text, 'root'); }
      if (named && tsc.isNamespaceImport(named)) { open.add(named.name.text); if (fromCapability) imported.set(named.name.text, 'root'); }
      if (named && tsc.isNamedImports(named)) for (const element of named.elements) {
        open.add(element.name.text);
        const key = (element.propertyName ?? element.name).text;
        if (fromCapability) imported.set(element.name.text, capabilityOfKey(key) ?? (ROOT_KEYS.has(key) ? 'root' : undefined));
      }
    } else if (tsc.isImportEqualsDeclaration(node)) {
      open.add(node.name.text);
      const reference = node.moduleReference;
      if (tsc.isExternalModuleReference(reference) && tsc.isStringLiteral(reference.expression) && CAPABILITY_MODULE.test(reference.expression.text)) imported.set(node.name.text, 'root');
    }
    tsc.forEachChild(node, collect);
  };
  collect(file);
  const bare = (node: ts.Expression): ts.Expression => {
    while (tsc.isParenthesizedExpression(node) || tsc.isNonNullExpression(node) || tsc.isAsExpression(node) || tsc.isSatisfiesExpression(node)
      || tsc.isTypeAssertionExpression(node) || (tsc.isBinaryExpression(node) && node.operatorToken.kind === S.CommaToken))
      node = tsc.isBinaryExpression(node) ? node.right : node.expression;
    return node;
  };
  // Every known text the expression can take, or undefined when a part is not a compile-time string, a product of
  // parts passes 64 texts or a text passes 1024 characters. A name folds to the deduplicated texts of its values; one
  // with an unknown value or more than 64 texts keeps its known texts (so positive matches survive) and sets `lossy`.
  // Names are memoized (a name still being folded reads as unknown), so minified bundles stay linear.
  const named = new Map<string, string[] | undefined>();
  const partial = new Set<string>();
  let lossy = false;
  const fold = (node: ts.Expression): string[] | undefined => {
    node = bare(node);
    const cross = (a: string[] | undefined, b: string[] | undefined) => a && b && a.length * b.length <= 64 &&
      a.every(x => b.every(y => x.length + y.length <= 1024)) ? a.flatMap(x => b.map(y => x + y)) : undefined;
    if (tsc.isStringLiteralLike(node)) return [node.text];
    if (tsc.isTemplateExpression(node)) return node.templateSpans.reduce<string[] | undefined>((texts, span) => cross(cross(texts, fold(span.expression)), [span.literal.text]), [node.head.text]);
    if (tsc.isBinaryExpression(node) && node.operatorToken.kind === S.PlusToken) return cross(fold(node.left), fold(node.right));
    if (!tsc.isIdentifier(node) || !bindings.has(node.text)) return undefined;
    const name = node.text;
    if (!named.has(name)) {
      named.set(name, undefined);
      const outer = lossy; lossy = false;
      const texts = new Set<string>(); let lost = open.has(name);
      for (const value of bindings.get(name)!) {
        const folded = fold(value);
        if (folded) for (const text of folded) texts.add(text); else lost = true;
      }
      if (lost || lossy || texts.size > 64) partial.add(name);
      named.set(name, texts.size ? [...texts] : undefined); lossy = outer;
    }
    if (partial.has(name)) lossy = true;
    return named.get(name);
  };
  // Texts only when every part folded and no name lost a value.
  const exact = (node: ts.Expression): string[] | undefined => {
    const outer = lossy; lossy = false;
    const texts = fold(node); const whole = lossy ? undefined : texts;
    lossy = outer;
    return whole;
  };
  const strip = (node: ts.Expression): ts.Expression => { node = bare(node); while (tsc.isAwaitExpression(node)) node = bare(node.expression); return node; };
  const member = (receiver: Capability, keys: string[] | undefined): Capability => {
    // A computed key on a root or loader can reach any of its members.
    if (!keys) return receiver === 'root' || receiver === 'loader' || receiver === 'producer' ? 'loader' : receiver === 'run' ? 'run' : undefined;
    let found: Capability;
    for (const key of keys) found = strongest(found, receiver && receiver !== 'root' && (key === 'call' || key === 'apply' || key === 'bind') ? receiver
      : capabilityOfKey(key) ?? (receiver === 'root' && key === 'then' ? 'run' : receiver === 'root' && ROOT_KEYS.has(key) ? 'root' : undefined));
    return found;
  };
  const keyOf = (node: ts.Expression): string[] | undefined =>
    tsc.isPropertyAccessExpression(node) ? [node.name.text] : tsc.isElementAccessExpression(node) ? exact(node.argumentExpression) : undefined;
  const capabilities = new Map<string, Capability>();
  const destructuredCapability = (element: ts.BindingElement): Capability => {
    const pattern = element.parent; const owner = pattern.parent;
    const receiver = tsc.isBindingElement(owner) ? destructuredCapability(owner)
      : tsc.isVariableDeclaration(owner) && owner.initializer ? capability(owner.initializer) : undefined;
    if (!receiver || element.dotDotDotToken) return receiver;
    if (tsc.isArrayBindingPattern(pattern)) return member(receiver, undefined);
    const key = element.propertyName ?? element.name;
    return member(receiver, tsc.isIdentifier(key) || tsc.isStringLiteralLike(key) || tsc.isNumericLiteral(key) ? [key.text]
      : tsc.isComputedPropertyName(key) ? exact(key.expression) : undefined);
  };
  const capability = (node: ts.Expression): Capability => {
    node = strip(node);
    if (tsc.isIdentifier(node)) {
      const name = node.text;
      if (!capabilities.has(name)) {
        capabilities.set(name, undefined);
        let found: Capability = imported.get(name) ?? (name === 'require' || LOAD_KEYS.has(name) ? 'loader' : name === 'createRequire' ? 'producer'
          : ROOT_NAMES.has(name) ? 'root' : name === 'eval' || name === 'Function' ? 'run' : undefined);
        for (const value of bindings.get(name) ?? []) found = strongest(found, capability(value));
        for (const element of destructured.get(name) ?? []) found = strongest(found, destructuredCapability(element));
        capabilities.set(name, found);
      }
      return capabilities.get(name);
    }
    if (tsc.isMetaProperty(node)) return node.keywordToken === S.ImportKeyword ? 'root' : undefined;
    if (tsc.isPropertyAccessExpression(node) || tsc.isElementAccessExpression(node)) return member(capability(node.expression), keyOf(node));
    if (tsc.isCallExpression(node)) {
      const callee = capability(node.expression);
      if (callee === 'producer') return 'loader';
      if (callee === 'loader' && keyOf(strip(node.expression))?.includes('bind')) return 'loader';
      if ((callee === 'loader' || node.expression.kind === S.ImportKeyword) && node.arguments[0] && exact(node.arguments[0])?.some(text => CAPABILITY_MODULE.test(text))) return 'root';
    }
    return undefined;
  };
  // A capability may sit where the analysis follows it: called or constructed (the call is checked as a load),
  // a member read (the member is checked itself), typeof, a comparison, a statement of its own, an assignment
  // target, or a declaration or plain assignment that binds a same-file name (whose uses are checked). Anything
  // else (an argument, a return, an array or object member, a default, a tagged template) hands it to code this
  // analysis does not follow.
  const escapes = (node: ts.Node): boolean => {
    let child = node; let parent = node.parent;
    while (parent && (tsc.isParenthesizedExpression(parent) || tsc.isNonNullExpression(parent) || tsc.isAsExpression(parent) || tsc.isSatisfiesExpression(parent)
      || tsc.isTypeAssertionExpression(parent) || tsc.isAwaitExpression(parent) || (tsc.isBinaryExpression(parent) && parent.operatorToken.kind === S.CommaToken && parent.right === child))) {
      child = parent; parent = parent.parent;
    }
    if ((tsc.isCallExpression(parent) || tsc.isNewExpression(parent) || tsc.isPropertyAccessExpression(parent) || tsc.isElementAccessExpression(parent)) && parent.expression === child) return false;
    if (tsc.isTypeOfExpression(parent) || tsc.isExpressionStatement(parent) || (tsc.isVariableDeclaration(parent) && parent.initializer === child)) return false;
    if (!tsc.isBinaryExpression(parent)) return true;
    const op = parent.operatorToken.kind;
    if (op === S.EqualsToken && parent.right === child) return !tsc.isIdentifier(parent.left);
    if (parent.left === child && op >= S.FirstAssignment && op <= S.LastAssignment) return false;
    return !(op === S.EqualsEqualsEqualsToken || op === S.ExclamationEqualsEqualsToken || op === S.EqualsEqualsToken || op === S.ExclamationEqualsToken
      || (op === S.InstanceOfKeyword && parent.right === child));
  };
  // An identifier that reads a value, not a declared, property, label or type name.
  const reads = (node: ts.Identifier): boolean => {
    const parent = node.parent as ts.Node & { name?: ts.Node; propertyName?: ts.Node };
    // `extends` evaluates its expression: a class extending a loader is a loader, so the expression escapes.
    if (tsc.isExpressionWithTypeArguments(parent) && tsc.isHeritageClause(parent.parent) && parent.parent.token === S.ExtendsKeyword) return true;
    if (tsc.isTypeNode(parent) || tsc.isQualifiedName(parent) || tsc.isLabeledStatement(parent) || tsc.isBreakOrContinueStatement(parent) || tsc.isJsxAttribute(parent)) return false;
    if (tsc.isShorthandPropertyAssignment(parent)) return parent.name === node;
    if (tsc.isExportSpecifier(parent)) return parent.propertyName ? parent.propertyName === node : true;
    return parent.name !== node && parent.propertyName !== node;
  };
  const namesCapability = (texts: string[] | undefined) => texts?.some(text => CAPABILITY_TEXTS.has(text)) ?? false;
  const mentions = new Map<string, boolean>();
  const bodies = new Map<ts.Node, boolean>();
  // A function the path expression calls: its body produces the path, so loader text there counts.
  const bodyNamesLoader = (fn: ts.Node): boolean => {
    if (!bodies.has(fn)) { bodies.set(fn, false); bodies.set(fn, tsc.forEachChild(fn, child => namesLoader(child) || undefined) === true); }
    return bodies.get(fn)!;
  };
  const calleeNamesLoader = (callee: ts.Expression): boolean => {
    callee = bare(callee);
    if (tsc.isFunctionLike(callee)) return bodyNamesLoader(callee);
    if (!tsc.isIdentifier(callee)) return false;
    return (bindings.get(callee.text) ?? []).some(value => tsc.isFunctionLike(bare(value)) && bodyNamesLoader(bare(value)));
  };
  const namesLoader = (node: ts.Node): boolean => {
    if (tsc.isStringLiteralLike(node) || tsc.isTemplateLiteralToken(node)) return node.text.includes('addon-loader');
    if (tsc.isIdentifier(node)) {
      if (!mentions.has(node.text)) { mentions.set(node.text, false); mentions.set(node.text, (bindings.get(node.text) ?? []).some(namesLoader)); }
      return mentions.get(node.text)!;
    }
    if (tsc.isCallExpression(node) && calleeNamesLoader(node.expression)) return true;
    // A callback argument is code, not a path: its body never names the loaded module.
    return !tsc.isFunctionLike(node) && !tsc.isClassLike(node) && tsc.forEachChild(node, child => namesLoader(child) || undefined) === true;
  };
  const specifiers = file.referencedFiles.map(ref => ref.fileName.startsWith('.') ? ref.fileName : `./${ref.fileName}`);
  const modules: string[] = [];
  let unresolved = false;
  // `strict`: the expression is the module a load names, so it must fold exactly to plain path text.
  const add = (node: ts.Expression, strict = false): void => {
    lossy = false;
    const texts = fold(node);
    if (texts) specifiers.push(...texts);
    if (texts && strict) modules.push(...texts);
    if (strict ? !texts || lossy || texts.some(urlLike) : (!texts || lossy) && namesLoader(node)) unresolved = true;
    if (!lossy && namesCapability(texts)) unresolved = true;
  };
  const visit = (node: ts.Node, doc = false): void => {
    if ((tsc.isImportDeclaration(node) || tsc.isExportDeclaration(node)) && node.moduleSpecifier) add(node.moduleSpecifier, true);
    else if (tsc.isImportEqualsDeclaration(node) && tsc.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression, true);
    else if (tsc.isImportTypeNode(node) && tsc.isLiteralTypeNode(node.argument) && tsc.isStringLiteral(node.argument.literal)) add(node.argument.literal, true);
    else if (tsc.isJSDocImportTag(node)) add(node.moduleSpecifier, true);
    else if (tsc.isCallExpression(node) || tsc.isNewExpression(node)) {
      const args = node.arguments ?? [];
      for (const argument of args) add(argument);
      const callee = strip(node.expression); const keys = keyOf(callee);
      if (node.expression.kind === S.ImportKeyword) { if (args[0]) add(args[0], true); }
      else if (capability(callee) === 'loader') {
        // call, apply and bind move the module to the second argument; an unknown member key checks both.
        const moved = keys?.map(key => key === 'call' || key === 'apply' || key === 'bind');
        const picked = !tsc.isPropertyAccessExpression(callee) && !tsc.isElementAccessExpression(callee) ? args.slice(0, 1)
          : moved?.length && moved.every(Boolean) ? args.slice(1, 2) : moved?.length && !moved.some(Boolean) ? args.slice(0, 1) : args.slice(0, 2);
        for (const argument of picked) add(argument, true);
      }
      if (keys?.includes('constructor')) unresolved = true;
    }
    if (!doc && !unresolved) {
      const value = tsc.isIdentifier(node) ? reads(node) : tsc.isMetaProperty(node) || tsc.isPropertyAccessExpression(node) || tsc.isElementAccessExpression(node) || tsc.isCallExpression(node);
      const found = value ? capability(node as ts.Expression) : undefined;
      if (found === 'run' || (found && escapes(node))) unresolved = true;
      if (tsc.isStringLiteralLike(node) && CAPABILITY_TEXTS.has(node.text) && (node.parent as { name?: ts.Node }).name !== node
        && !tsc.isLiteralTypeNode(node.parent) && !tsc.isImportDeclaration(node.parent) && !tsc.isExportDeclaration(node.parent)) unresolved = true;
    }
    // forEachChild skips attached JSDoc, whose `import()` types and `@import` tags the compiler resolves.
    for (const jsDoc of (node as { jsDoc?: ts.Node[] }).jsDoc ?? []) visit(jsDoc, true);
    tsc.forEachChild(node, child => visit(child, doc));
  };
  visit(file);
  return { specifiers, modules, unresolved };
}

function hasChangedAddonImporter(root: string, ref: string, changed: string[]): boolean {
  const entries = tree(root, ref);
  const options = routingOptions(root, ref);
  const aliases = Object.entries(options.paths ?? {}) as [string, string[]][];
  const isLoader = (path: string): boolean =>
    posix.normalize(path.replaceAll('\\', '/')).replace(/\.(?:js|ts)$/, '').replace(/\/index$/, '') === 'src/core/rust-engine/addon-loader';
  // A resolver can take its base from another argument (createRequire, Bun.resolveSync, new URL), so any folded
  // path with an `addon-loader` segment selects.
  const namesLoaderFile = (specifier: string): boolean => specifier.split('/').some(segment => /^addon-loader(?:\.[cm]?[jt]sx?)?$/.test(segment));
  // Matches an exact or single-`*` key and returns the capture.
  const match = (pattern: string, specifier: string): string | undefined => {
    const star = pattern.indexOf('*');
    if (star < 0) return specifier === pattern ? '' : undefined;
    const prefix = pattern.slice(0, star); const suffix = pattern.slice(star + 1);
    return specifier.startsWith(prefix) && specifier.endsWith(suffix) && specifier.length >= prefix.length + suffix.length
      ? specifier.slice(prefix.length, specifier.length - suffix.length) : undefined;
  };
  let manifest: Record<string, unknown> | undefined;
  // `#name` (package.json imports) and the package's own name (package.json exports) resolve through the candidate
  // manifest; a key it does not map, or a map it does not have, selects.
  const viaManifest = (specifier: string): boolean | undefined => {
    if (!manifest) {
      const parsed: unknown = entries.has('package.json') ? JSON.parse(git(root, 'show', `${ref}:package.json`)) : {};
      manifest = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    }
    const name = manifest.name;
    let map: unknown; let key: string;
    if (specifier.startsWith('#')) { map = manifest.imports; key = specifier; }
    else if (typeof name === 'string' && name && (specifier === name || specifier.startsWith(`${name}/`))) {
      const exports = manifest.exports;
      map = exports && typeof exports === 'object' && !Array.isArray(exports) && Object.keys(exports).some(k => k.startsWith('.')) ? exports : { '.': exports };
      key = `.${specifier.slice(name.length)}`;
    } else return undefined;
    if (!map || typeof map !== 'object') return true;
    const leaves = (value: unknown): string[] => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(leaves) : [];
    for (const [pattern, target] of Object.entries(map)) {
      const capture = match(pattern, key);
      if (capture !== undefined) return leaves(target).some(path => { const resolved = path.split('*').join(capture); return namesLoaderFile(resolved) || isLoader(resolved); });
    }
    return true;
  };
  // Direct importers only; transitive importers are outside scope. Any call argument naming the loader counts, so this can over-select.
  return changed.some(path => {
    if (!/\.[cm]?[jt]sx?$/.test(path) || !/^100(644|755) blob /.test(entries.get(path) ?? '')) return false;
    const { specifiers, modules, unresolved } = loadedSpecifiers(loadTypeScript(), path, git(root, 'show', `${ref}:${path}`));
    if (unresolved || modules.some(viaManifest)) return true;
    // The compiler reads a backslash as a path separator, so resolve the normalized text, and match alias keys
    // against the text as written too.
    for (const written of specifiers) for (const specifier of new Set([written.replaceAll('\\', '/'), written])) {
      if (namesLoaderFile(specifier.split(/[?#]/)[0]!)) return true;
      const resolved = specifier.startsWith('.') ? posix.normalize(posix.join(posix.dirname(path), specifier)) : specifier;
      if (isLoader(resolved)) return true;
      for (const [pattern, targets] of aliases) {
        const capture = match(pattern, specifier);
        if (capture !== undefined && targets.some(target => isLoader(posix.join(options.baseUrl ?? '.', target.split('*').join(capture))))) return true;
      }
    }
    return false;
  });
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    let head = 'HEAD'; let fetch = true; let bootstrap = false; let root = process.cwd(); let branch: string | undefined;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--no-fetch') fetch = false;
      else if (args[i] === '--bootstrap-policy') bootstrap = true;
      else if (args[i] === '--branch' && args[i + 1]) branch = args[++i]!;
      else if (args[i] === '--repo' && args[i + 1]) root = args[++i]!;
      else if (args[i] === '--head' && args[i + 1]) head = args[++i]!;
      else throw new Error(`Unknown or incomplete argument: ${args[i]}`);
    }
    if (fetch) git(root, 'fetch', '--no-tags', 'origin', '+refs/heads/master:refs/remotes/origin/master');
    if (branch !== undefined && !isRustPullRequest(root, head, branch)) { console.log('master-preserved: PASS (not a Rust PR)'); process.exit(0); }
    const result = inspectMasterPreserved(root, head, 'origin/master', bootstrap);
    for (const path of result.staleCopies) console.log(`STALE_COPY ${JSON.stringify(path)}`);
    for (const path of result.unlistedDeletions) console.log(`UNLISTED_DELETION ${JSON.stringify(path)}`);
    for (const row of result.ignoredExceptions) console.log(`IGNORED_EXCEPTION ${JSON.stringify(row.path)} ${row.masterCommit} (not a master ancestor; approves nothing)`);
    const failed = result.reverted.length > 0 || result.staleCopies.length > 0 || result.unlistedDeletions.length > 0;
    for (const item of result.reverted) {
      console.log(`REVERTED ${item.commit}`);
      for (const path of item.paths) console.log(`  ${JSON.stringify(path)}`);
    }
    console.log(`master-preserved: ${failed ? 'FAIL' : 'PASS'} (${result.reverted.length}/${result.checked} master commits have unapproved tree differences)`);
    process.exitCode = failed ? 1 : 0;
  } catch (error) {
    console.error(`master-preserved: ERROR: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 2;
  }
}
