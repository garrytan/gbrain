#!/usr/bin/env bun
/**
 * The served remote proof inventory (multi-user lane L3b): one row per member of OWNER_IPC_REMOTE_READS
 * (src/core/rust-engine/owner-ipc/routes.ts) saying whether a served parity file already proves that a remote caller's
 * read of it answers what the in-process remote read answers, and if not, where the proof goes and who owns it.
 *
 *   bun scripts/served-remote-proof-inventory.ts [--ref <commit>] [--trace <route>=<dir>]... [--overrides <tsv>]
 *     [--out <tsv>] [--check]
 *
 * --ref        read every input at this commit (git show), not the working tree. Default: the working tree.
 * --trace      a run of the served set gate on one route with the trace preload (scripts/served-remote-proof-trace.ts):
 *              <dir> holds the preload's *.jsonl files and the gate's summary.tsv (RUST_SERVED_SET_LOG_DIR). Repeat it
 *              for both routes (env, config).
 * --overrides  rows that name a held proof, an exclusion or a named difference: member, status (held | excluded |
 *              difference), owner, date, case, reason. A row whose case is `-` sets the member's status (held, excluded);
 *              a `difference` row, or a row that names one case, only adds a note: the member keeps the status its proof
 *              gives it. Default: internal/docs/research/served-remote-proof-overrides.tsv when it exists.
 * --out        where the TSV goes (default: stdout). A summary goes to stderr.
 * --check      with --out: fail when the file differs from what the tool writes now (nothing is written).
 *
 * A member is `proven` when, on every traced route, a remote caller's call of it was answered by the brain server inside
 * a parityTest case that the served arm compared with PGLite: the case is in a `served` row of
 * test/engine-parity/rust-served-set.tsv, its file passed on that route (gate summary exit 0, the rust-mu route line
 * present), the arm did not stop it on a typed refusal (the harness `stopped:` ledger line in the gate log), and it is not
 * a multi-writer (`mwCase`) case. A call in a hook or a plain test() is reported, not counted. The parity harness compares each case's answer on the served arm with
 * the PGLite arm, which runs the same case in process with the same remote caller, so a passing case is the byte-compare.
 * With no --trace the tool falls back to a static reading: a served-set case that declares the member in its `methods`
 * and whose body (or a file-local helper it calls) sets a remote caller (`withRemoteCaller(true`, `remote: true`).
 * A static row is a lead, not a proof; the TSV names its basis.
 *
 * `exclusion candidate`: no file under src/ outside the engine implementations names the member, so no remote operation
 * can reach it. It stays a candidate until an overrides row (or a list move, which is L3's DECISION) settles it.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const ROOT = join(import.meta.dir, '..');
const ROUTES = 'src/core/rust-engine/owner-ipc/routes.ts';
const LISTS = 'test/fixtures/served-member-lists';
const SERVED_SET = 'test/engine-parity/rust-served-set.tsv';
const DEFAULT_OVERRIDES = 'internal/docs/research/served-remote-proof-overrides.tsv';
/** Engine implementation trees: a mention there is the member itself, not a caller. */
const ENGINE_TREES = [/^src\/core\/rust-engine\//, /^src\/core\/engine-sql\//, /^src\/core\/(postgres|pglite)-engine/, /^src\/core\/engine(-members)?[./]/,
  /^src\/core\/engine-capabilities\.ts$/, /^src\/shadow\//];

interface Args { ref: string | null; traces: Array<{ route: string; dir: string }>; overrides: string | null; out: string | null; check: boolean }

function parseArgs(argv: string[]): Args {
  const args: Args = { ref: null, traces: [], overrides: null, out: null, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--ref') args.ref = next();
    else if (a === '--trace') { const [route, dir] = next().split('='); if (!route || !dir) throw new Error('--trace takes <route>=<dir>'); args.traces.push({ route, dir }); }
    else if (a === '--overrides') args.overrides = next();
    else if (a === '--out') args.out = next();
    else if (a === '--check') args.check = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

function makeReader(ref: string | null) {
  const read = (path: string): string | null => {
    if (ref === null) return existsSync(join(ROOT, path)) ? readFileSync(join(ROOT, path), 'utf8') : null;
    try { return execFileSync('git', ['show', `${ref}:${path}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
  };
  const list = (dir: string): string[] => {
    if (ref === null) {
      const out: string[] = [];
      const walk = (d: string) => { for (const e of readdirSync(join(ROOT, d), { withFileTypes: true })) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else out.push(p); } };
      walk(dir);
      return out.sort();
    }
    return execFileSync('git', ['ls-tree', '-r', '--name-only', ref, '--', dir], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 }).split('\n').filter(Boolean).sort();
  };
  return { read, list };
}

const strings = (node: ts.Node): string[] => {
  const out: string[] = [];
  const visit = (n: ts.Node) => { if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text); ts.forEachChild(n, visit); };
  visit(node);
  return out;
};

/** The remote read lists of routes.ts, read from its source text (no import, so any commit can be read). */
function routeLists(source: string) {
  const sf = ts.createSourceFile(ROUTES, source, ts.ScriptTarget.Latest, true);
  const decls = new Map<string, ts.Expression>();
  const visit = (n: ts.Node) => { if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) decls.set(n.name.text, n.initializer); ts.forEachChild(n, visit); };
  visit(sf);
  const need = (name: string) => { const d = decls.get(name); if (!d) throw new Error(`${ROUTES} has no ${name}`); return d; };
  const hand = strings(need('OWNER_IPC_REMOTE_HAND_READS'));
  const typed = strings(need('OWNER_IPC_REMOTE_TYPED_READS'));
  const sideWrites = strings(need('OWNER_IPC_REMOTE_SIDE_WRITES'));
  const deny = new Set<string>();
  const denyInit = need('OWNER_IPC_REMOTE_DENY');
  const obj = ts.isAsExpression(denyInit) ? denyInit.expression : denyInit;
  if (!ts.isObjectLiteralExpression(obj)) throw new Error('OWNER_IPC_REMOTE_DENY is not an object literal');
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) deny.add(p.name.text);
    else if (ts.isSpreadAssignment(p)) {
      // ...Object.fromEntries([...names].map(m => [m, REASON]))
      const call = p.expression;
      const arr = ts.isCallExpression(call) ? call.arguments[0] : undefined;
      const inner = arr && ts.isCallExpression(arr) && ts.isPropertyAccessExpression(arr.expression) ? arr.expression.expression : undefined;
      if (!inner || !ts.isArrayLiteralExpression(inner)) throw new Error('OWNER_IPC_REMOTE_DENY has a spread this tool cannot read');
      for (const s of strings(inner)) deny.add(s);
    }
  }
  return { hand, typed, sideWrites, deny };
}

function tsvRows(text: string | null, header: string): string[][] {
  if (text === null) return [];
  return text.split('\n').filter(l => l !== '' && !l.startsWith('#') && l !== header).map(l => l.split('\t'));
}

interface ParityCase { file: string; line: number; name: string; matches: (test: string) => boolean; methods: string[]; remote: boolean; mw: boolean }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const REMOTE_MARK = /withRemoteCaller\(\s*true|\bremote:\s*true\b/;

/** The parityTest cases of a file: their line, declared methods, and whether their body sets a remote caller. */
function parityCases(file: string, source: string): ParityCase[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  // File-local helpers (functions and arrow consts): name -> body text, closed over the helpers they call.
  const helpers = new Map<string, string>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) helpers.set(st.name.text, st.getText(sf));
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) helpers.set(d.name.text, d.initializer.getText(sf));
  }
  const remoteHelpers = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, text] of helpers) {
      if (remoteHelpers.has(name)) continue;
      if (REMOTE_MARK.test(text) || [...remoteHelpers].some(h => new RegExp(`\\b${h}\\b`).test(text))) { remoteHelpers.add(name); changed = true; }
    }
  }
  const bodyIsRemote = (text: string) => REMOTE_MARK.test(text) || [...remoteHelpers].some(h => new RegExp(`\\b${h}\\b`).test(text));
  const cases: ParityCase[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) ? callee.expression.text : '';
      if (name === 'parityTest' && n.arguments.length >= 2) {
        const opts = n.arguments[1]!;
        const methods: string[] = [];
        let mw = false;
        if (ts.isObjectLiteralExpression(opts)) {
          for (const p of opts.properties) {
            if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'methods') methods.push(...strings(p.initializer));
            if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name) && p.name.text === 'mwCase') mw = true;
          }
        }
        const title = n.arguments[0]!;
        const body = n.arguments.slice(2).map(a => a.getText(sf)).join('\n');
        // The runtime test name: a literal title as is; a template title with each substitution read as any text.
        const literal = ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title) ? title.text : null;
        const pattern = literal === null && ts.isTemplateExpression(title)
          ? new RegExp(`^${escapeRe(title.head.text)}${title.templateSpans.map(sp => `.*${escapeRe(sp.literal.text)}`).join('')}$`, 's') : null;
        const matches = (test: string) => (literal !== null ? test === literal : pattern !== null && pattern.test(test));
        cases.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
          name: literal ?? title.getText(sf), matches, methods, remote: bodyIsRemote(body), mw });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return cases;
}

interface TraceRow { file: string | null; member: string; outcome: 'answered' | 'refused'; code: unknown; test: string | null }

function readTrace(dir: string) {
  const rows: TraceRow[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) if (line) rows.push(JSON.parse(line) as TraceRow);
  }
  const green = new Set<string>();
  const ran = new Set<string>();
  // Cases the Rust arm stopped on a typed refusal (the harness ledger line `<file> stopped: "<name>" on <member>`): their
  // answer was never compared, so a call inside them proves nothing.
  const stopped = new Set<string>();
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.log')) continue;
    for (const m of readFileSync(join(dir, f), 'utf8').matchAll(/ arm\] (test\/\S+\.test\.ts) stopped: "(.*)" on \S+ \(/g)) stopped.add(`${m[1]}\t${m[2]}`);
  }
  const summary = join(dir, 'summary.tsv');
  if (!existsSync(summary)) throw new Error(`${dir} has no summary.tsv: pass the gate's RUST_SERVED_SET_LOG_DIR`);
  for (const [file, rc, mode] of tsvRows(readFileSync(summary, 'utf8'), '')) { if (!file) continue; ran.add(file); if (rc === '0' && mode === 'yes') green.add(file); }
  return { rows, green, ran, stopped };
}

/** member -> capability class, from the member-to-family maps of src/core/rust-engine/members/*.ts. */
function memberClasses(reader: ReturnType<typeof makeReader>): Map<string, { group: string; cls: string }> {
  const out = new Map<string, { group: string; cls: string }>();
  for (const path of reader.list('src/core/rust-engine/members')) {
    if (!path.endsWith('.ts')) continue;
    const group = path.replace(/^.*\//, '').replace(/\.ts$/, '');
    for (const m of (reader.read(path) ?? '').matchAll(/^\s+(\w+):\s*'(\w+)',/gm)) if (!out.has(m[1]!)) out.set(m[1]!, { group, cls: m[2]! });
  }
  return out;
}

/** member -> the store-members file that defines it (`export const <member>: StoreMember`). */
function storeMemberFiles(reader: ReturnType<typeof makeReader>, members: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const path of reader.list('src/core/rust-engine/store-members')) {
    if (!path.endsWith('.ts')) continue;
    for (const m of (reader.read(path) ?? '').matchAll(/^export (?:const|async function|function) (\w+)\b/gm)) {
      if (members.has(m[1]!) && !out.has(m[1]!)) out.set(m[1]!, path.replace(/^.*\//, '').replace(/\.ts$/, ''));
    }
  }
  return out;
}

/** member -> the src files outside the engine implementations that name it as a call or a string. */
function srcCallers(reader: ReturnType<typeof makeReader>, members: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>(members.map(m => [m, []]));
  const patterns = members.map(m => [m, new RegExp(`\\.${m}\\b|['"\`]${m}['"\`]`)] as const);
  for (const path of reader.list('src')) {
    if (!path.endsWith('.ts') || ENGINE_TREES.some(re => re.test(path))) continue;
    const text = reader.read(path) ?? '';
    for (const [m, re] of patterns) if (re.test(text)) out.get(m)!.push(path);
  }
  return out;
}

const AREA_ALIASES: Record<string, string> = {};

/** The pages-class members split into served-remote-pages-policy.test.ts (rank 1 of the accepted dated split, 2026-11-29). */
const PAGES_POLICY = new Set(['getPageSealState', 'listExactIdentityCandidates', 'listIdentityDecisions', 'listNameVariantCandidates',
  'listNameVariantCardCandidates', 'listRestrictedIdentityMembers', 'readGuestMarks', 'readPrivateOnlySlugs', 'readSeedTitleSlugs',
  'readWriteVisibilityProbe']);

interface Override { status: string; owner: string; date: string; case: string; reason: string }

function main() {
  const args = parseArgs(process.argv.slice(2));
  const reader = makeReader(args.ref);
  const routes = reader.read(ROUTES);
  if (routes === null) throw new Error(`${ROUTES} is missing`);
  const { hand, typed, deny } = routeLists(routes);
  const handSet = new Set(hand);
  const remote = [...new Set([...hand, ...typed])].sort();
  const overlap = hand.filter(m => typed.includes(m));

  const a1Hand = new Map(tsvRows(reader.read(`${LISTS}/a1-hand-reads.tsv`), 'member\tclass\tevidence').map(r => [r[0]!, r[1] ?? '']));
  const a1Args = new Set(tsvRows(reader.read(`${LISTS}/a1-arg-guards.tsv`), 'member\thazard').map(r => r[0]!));
  const servedRows = tsvRows(reader.read(SERVED_SET), 'file\tstatus\treason');
  const servedFiles = servedRows.filter(r => r[1] === 'served').map(r => r[0]!);
  const servedSet = new Set(servedFiles);

  const cases: ParityCase[] = [];
  const casesByFile = new Map<string, ParityCase[]>();
  for (const f of servedFiles) { const src = reader.read(f); if (src !== null) { const cs = parityCases(f, src); cases.push(...cs); casesByFile.set(f, cs); } }
  const staticLeads = new Map<string, ParityCase[]>();
  for (const c of cases) for (const m of c.methods) if (c.remote) (staticLeads.get(m) ?? staticLeads.set(m, []).get(m)!).push(c);
  const declaredLocal = new Map<string, ParityCase[]>();
  for (const c of cases) for (const m of c.methods) if (!c.remote) (declaredLocal.get(m) ?? declaredLocal.set(m, []).get(m)!).push(c);

  const traces = args.traces.map(t => ({ route: t.route, ...readTrace(t.dir) }));
  const classes = memberClasses(reader);
  const storeFiles = storeMemberFiles(reader, new Set(remote));
  const callers = srcCallers(reader, remote);

  const overridesPath = args.overrides ?? (reader.read(DEFAULT_OVERRIDES) !== null ? DEFAULT_OVERRIDES : null);
  const overrides = new Map<string, Override[]>();
  for (const r of tsvRows(overridesPath ? (args.overrides ? readFileSync(args.overrides, 'utf8') : reader.read(overridesPath)) : null,
    'member\tstatus\towner\tdate\tcase\treason')) {
    const o: Override = { status: r[1]!, owner: r[2]!, date: r[3]!, case: r[4] ?? '-', reason: r[5] ?? '' };
    if (!remote.includes(r[0]!)) throw new Error(`overrides row ${r[0]} is not a remote read`);
    if (!['held', 'excluded', 'difference'].includes(o.status)) throw new Error(`overrides row ${r[0]}: unknown status ${o.status}`);
    const list = overrides.get(r[0]!) ?? overrides.set(r[0]!, []).get(r[0]!)!;
    if (o.case === '-' && o.status !== 'difference' && list.some(x => x.case === '-' && x.status !== 'difference')) {
      throw new Error(`overrides: ${r[0]} has two member status rows`);
    }
    list.push(o);
  }

  const header = ['member', 'list', 'a1_status', 'proof', 'proof_basis', 'status', 'capability_class', 'store_members_file', 'proposed_test_file', 'owner', 'note'];
  const rows: string[][] = [];
  const counts = { proven: 0, unproven: 0, exclusion: 0, held: 0, excluded: 0 };
  for (const member of remote) {
    const a1 = [a1Hand.has(member) ? `a1-hand-reads:${a1Hand.get(member)}` : '', a1Args.has(member) ? 'a1-arg-guards' : ''].filter(Boolean).join('; ') || 'none';
    let proof = 'none';
    let basis = 'none';
    const notes: string[] = [];
    if (traces.length > 0) {
      const perRoute = traces.map(t => {
        const hits = t.rows.filter(r => r.member === member && r.file !== null && servedSet.has(r.file) && t.green.has(r.file));
        const answered = hits.filter(r => r.outcome === 'answered');
        // A proof is an answered call inside a parity case the served arm compared with PGLite: not a multi-writer case
        // (its own matrix decides), not a case the arm stopped, not a plain test() or a hook.
        const compared = answered.flatMap(r => {
          const c = r.test === null ? undefined : (casesByFile.get(r.file!) ?? []).find(x => x.matches(r.test!));
          return c && !c.mw && !t.stopped.has(`${r.file}\t${r.test}`) ? [c] : [];
        });
        const outside = answered.filter(r => !compared.some(c => c.file === r.file));
        const refused = t.rows.filter(r => r.member === member && r.outcome === 'refused');
        return { route: t.route, answered, compared, outside, refused };
      });
      for (const r of perRoute) if (r.refused.length > 0) notes.push(`${r.route}: ${r.refused.length} remote call(s) refused (${[...new Set(r.refused.map(x => String(x.code)))].join(',')})`);
      if (perRoute.every(r => r.compared.length > 0)) {
        // Prefer a case every route compared, the one that declares the member first.
        const keys = perRoute.map(r => new Set(r.compared.map(c => `${c.file}:${c.line}`)));
        const pool = perRoute[0]!.compared.filter((c, i, all) => all.findIndex(x => x === c) === i);
        const common = pool.filter(c => keys.every(k => k.has(`${c.file}:${c.line}`)));
        const pick = (xs: ParityCase[]) => [...xs].sort((a, b) => Number(b.methods.includes(member)) - Number(a.methods.includes(member))
          || a.file.localeCompare(b.file) || a.line - b.line)[0]!;
        const c = pick(common.length > 0 ? common : pool);
        proof = `${c.file}:${c.line}`;
        basis = `traced:${perRoute.map(r => r.route).join('+')}`;
        if (common.length === 0) notes.push('no single case compared it on every route');
        if (!c.methods.includes(member)) notes.push('reached through a production caller; the case does not declare it');
      } else {
        for (const r of perRoute) {
          if (r.compared.length > 0) notes.push(`compared on ${r.route}`);
          else if (r.answered.length > 0) {
            const x = r.answered[0]!;
            notes.push(`${r.route}: answered only outside a compared parity case (${r.answered.length} call(s), e.g. ${x.file}: ${x.test === null ? 'a hook' : `"${x.test.slice(0, 80)}"`})`);
          }
        }
      }
    } else {
      const lead = staticLeads.get(member)?.[0];
      if (lead) { proof = `${lead.file}:${lead.line}`; basis = 'static'; }
    }
    if (proof === 'none') {
      const lead = staticLeads.get(member)?.[0];
      const local = declaredLocal.get(member)?.[0];
      if (traces.length > 0 && lead) notes.push(`static lead ${lead.file}:${lead.line} not confirmed by the trace`);
      else if (local) notes.push(`declared without a remote caller at ${local.file}:${local.line}`);
    }
    const rowsFor = overrides.get(member) ?? [];
    const override = rowsFor.find(o => o.case === '-' && o.status !== 'difference');
    let status: string;
    if (override?.status === 'held') status = 'held';
    else if (proof !== 'none' && basis.startsWith('traced')) status = 'proven';
    else if (proof !== 'none') status = 'static lead';
    else if (override?.status === 'excluded') status = 'excluded';
    else if ((callers.get(member) ?? []).length === 0) status = 'exclusion candidate';
    else status = 'unproven';
    if (override && status !== 'held' && status !== 'excluded') notes.push(`override ${override.status} ignored: the member is ${status}`);
    for (const o of rowsFor) {
      if (o.case === '-' && o.status !== 'difference') notes.push(`${o.status} by ${o.owner} ${o.date}: ${o.reason}`);
      else if (o.case === '-') notes.push(`named difference (not a proof), owner ${o.owner} ${o.date}: ${o.reason}`);
      else notes.push(`${o.status} case "${o.case}", owner ${o.owner} ${o.date}: ${o.reason}`);
    }
    if (status === 'exclusion candidate') notes.push('no src file outside the engine implementations names it');
    if (status === 'proven') counts.proven++;
    else if (status === 'held') counts.held++;
    else if (status === 'excluded') counts.excluded++;
    else if (status === 'exclusion candidate') counts.exclusion++;
    else counts.unproven++;
    const cls = classes.get(member);
    const area = PAGES_POLICY.has(member) ? 'pages-policy' : AREA_ALIASES[cls?.cls ?? ''] ?? (cls?.cls ?? 'unclassified').replace(/_/g, '-');
    const proposed = status === 'proven' ? '-' : `test/engine-parity/served-remote-${area}.test.ts`;
    const owner = override?.owner ?? (status === 'proven' ? '-' : 'L3b');
    rows.push([member, handSet.has(member) ? 'HAND' : 'TYPED', a1, proof, basis, status, cls ? `${cls.group}/${cls.cls}` : 'unclassified',
      storeFiles.get(member) ?? '-', proposed, owner, notes.join('; ') || '-']);
  }
  const tsv = [
    `# The served remote proof inventory (lane L3b), written by scripts/served-remote-proof-inventory.ts; do not edit by hand.`,
    `# Inputs at ${args.ref ?? 'the working tree'}; traces: ${traces.map(t => `${t.route} (${t.green.size}/${t.ran.size} files green)`).join(', ') || 'none (static reading)'}.`,
    header.join('\t'), ...rows.map(r => r.join('\t')), '',
  ].join('\n');
  const summary = [
    `OWNER_IPC_REMOTE_READS ${remote.length} (HAND ${hand.length} + TYPED ${typed.length}${overlap.length ? `, ${overlap.length} on both` : ''}); OWNER_IPC_REMOTE_DENY ${deny.size}`,
    `served set: ${servedFiles.length} served rows, ${cases.length} parity cases read`,
    `a1-hand-reads ${a1Hand.size} rows (${[...a1Hand.values()].filter(v => v === 'a1 row').length} 'a1 row'); a1-arg-guards ${a1Args.size} rows`,
    `proven ${counts.proven}; unproven ${counts.unproven}; exclusion candidates ${counts.exclusion}; held ${counts.held}; excluded ${counts.excluded}`,
  ].join('\n');
  if (args.out && args.check) {
    const now = existsSync(args.out) ? readFileSync(args.out, 'utf8') : '';
    console.error(summary);
    if (now !== tsv) { console.error(`${args.out} is stale: run the tool without --check`); process.exit(1); }
    return;
  }
  if (args.out) writeFileSync(args.out, tsv); else process.stdout.write(tsv);
  console.error(summary);
}

main();
