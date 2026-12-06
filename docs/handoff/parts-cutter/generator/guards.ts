#!/usr/bin/env bun
// guards <tree> --pr <merged PR> --chain <merged PRs in order, comma-separated> --wiring <wiring.tsv> --g <merged sha> --repo <repo>
//
// The guard-row post-step of the parts cutter. Run it on a cut tree whose guard
// files hold the previous merged PR's output (master's copy for the first PR).
// It writes this PR's guard rows into the tree and fails when it cannot:
//   1. regenerate every generated file (bun run regen:all --goldens), unless --no-regen
//   2. ratchet baselines (silent-read-catches, engine-raw-sql, core-world-reads,
//      page-body-readers): --prune lowers stale rows; a missing row is copied
//      from the merged tree's baseline with the measured count, placed after its
//      nearest predecessor in the merged tree's order
//   3. module-size-limits.tsv: ceilings are set to the measured line count, never above it
//   4. check-engine-sql-dynamic.ts: an allowlist entry the tree needs is copied
//      verbatim from the merged tree's file, appended to its map in merged order
//   5. check-orphan-modules.mjs: a module that lands ahead of its caller gets a held
//      row naming the merged PR that wires it in (wiring.tsv); that PR removes the row.
//      A held row whose named PR is this PR or an earlier one fails if the module is
//      still an orphan, and is removed otherwise (no row outlives its wiring PR).
// Every guard check is re-run at the end; any failure exits 1. Never commits.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const tree = args[0];
const pr = opt('--pr')!, chain = (opt('--chain') ?? '').split(',').filter(Boolean);
const wiringPath = opt('--wiring')!, G = opt('--g')!, repo = opt('--repo')!;
const noRegen = args.includes('--no-regen');
const notesPath = opt('--notes'), genericNotes = args.includes('--generic-notes');
if (!tree || !pr || !chain.includes(pr) || !wiringPath || !G || !repo) {
  console.error('usage: guards.ts <tree> --pr <id> --chain <a,b,...> --wiring <tsv> --g <sha> --repo <path> [--no-regen]'); process.exit(2);
}
const at = (p: string) => chain.indexOf(p);
const log = (s: string) => console.log(`guards ${pr}: ${s}`);
const problems: string[] = [];

function run(cmd: string[], quiet = true): { code: number; out: string } {
  const r = Bun.spawnSync(cmd, { cwd: tree, stdout: 'pipe', stderr: 'pipe', env: { ...process.env } });
  const out = r.stdout.toString() + r.stderr.toString();
  if (!quiet) process.stdout.write(out);
  return { code: r.exitCode ?? 1, out };
}
function gShow(p: string): string {
  const r = Bun.spawnSync(['git', '-C', repo, 'show', `${G}:${p}`], { stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`git show ${G}:${p}: ${r.stderr}`);
  return r.stdout.toString();
}
const rd = (p: string) => readFileSync(join(tree, p), 'utf8');
const wr = (p: string, s: string) => writeFileSync(join(tree, p), s);

// 1. regenerate
if (!noRegen) {
  const r = run(['bun', 'run', 'regen:all', '--goldens']);
  if (r.code !== 0) { console.error(r.out); console.error(`guards ${pr}: regen:all failed`); process.exit(1); }
  log('regenerated');
}

// 2. ratchet baselines
type Ratchet = { script: string; tsv: string; keyCols: number; parse: (out: string) => string[][] };
const countFail = (out: string) => [...out.matchAll(/^FAIL: (\S+) (\S+): baseline 0, actual (\d+)$/gm)].map(m => [m[1], m[2], m[3]]);
const RATCHETS: Ratchet[] = [
  { script: 'scripts/check-silent-read-catches.ts', tsv: 'scripts/silent-read-catches-baseline.tsv', keyCols: 2, parse: countFail },
  { script: 'scripts/check-engine-raw-sql-ratchet.ts', tsv: 'scripts/engine-raw-sql-baseline.tsv', keyCols: 2, parse: countFail },
  { script: 'scripts/check-core-world-reads.ts', tsv: 'scripts/core-world-reads-baseline.tsv', keyCols: 2, parse: countFail },
  { script: 'scripts/check-page-body-readers.ts', tsv: 'scripts/page-body-readers-baseline.tsv', keyCols: 3,
    parse: out => [...out.matchAll(/^FAIL: ([^\s:]+):\d+ new page body reader in (\S+) \((\S+)\)$/gm)].map(m => [m[1], m[2], m[3]]) },
];
const isRow = (l: string) => l !== '' && !l.startsWith('#');
// place a new row in its sorted slot: the first place where the row above sorts before it and the row below after it
function insertSorted(lines: string[], row: string): string[] {
  const data = lines.map((l, i) => [l, i] as [string, number]).filter(([l]) => isRow(l));
  for (let k = 0; k < data.length; k++) {
    const above = k > 0 ? data[k - 1][0] : null, below = data[k][0];
    if ((above === null || above < row) && row < below) return [...lines.slice(0, data[k][1]), row, ...lines.slice(data[k][1])];
  }
  let end = lines.length; while (end > 0 && lines[end - 1] === '') end--;
  return [...lines.slice(0, end), row, ...lines.slice(end)];
}
for (const rt of RATCHETS) {
  run(['bun', rt.script, '--prune']);
  const r = run(['bun', rt.script]);
  if (r.code === 0) continue;
  const gLines = gShow(rt.tsv).split('\n');
  const key = (l: string) => l.split('\t').slice(0, rt.keyCols).join('\t');
  let lines = rd(rt.tsv).split('\n'); let added = 0;
  const want = new Map<string, string | null>();
  for (const f of rt.parse(r.out)) want.set(f.join('\t').split('\t').slice(0, rt.keyCols).join('\t'), rt.keyCols === 2 ? f[2] : null);
  for (const [k, count] of want) {
    const g = gLines.find(l => isRow(l) && key(l) === k);
    if (!g) { problems.push(`${rt.tsv}: ${k} needs a new row and the merged tree has none to copy (needs a written justification)`); continue; }
    const cols = g.split('\t'); if (count !== null) cols[2] = count;
    lines = insertSorted(lines, cols.join('\t')); added++;
  }
  wr(rt.tsv, lines.join('\n'));
  log(`${rt.tsv}: pruned, ${added} row(s) added`);
}

// 3. module size ceilings: set to the measured count
{
  const tsv = 'scripts/module-size-limits.tsv';
  const r = run(['bash', 'scripts/check-module-size.sh']);
  if (r.code !== 0) {
    const set = new Map<string, string>();
    for (const m of r.out.matchAll(/^FAIL: (\S+) is (\d+) lines, over its (\d+) ceiling\.$/gm)) set.set(m[1], m[2]);
    for (const m of r.out.matchAll(/^FAIL: (\S+) shrank to (\d+) lines but its ceiling is still (\d+)\.$/gm)) set.set(m[1], m[2]);
    const gone = [...r.out.matchAll(/^FAIL: \S+ lists (\S+) but the file does not exist/gm)].map(m => m[1]);
    for (const m of r.out.matchAll(/^FAIL: (\S+) is (\d+) lines, over the \d+ cap for files not listed/gm)) problems.push(`${tsv}: ${m[1]} (${m[2]} lines) is unlisted and over the new-file cap`);
    const notes = new Map<string, string>();
    if (notesPath) for (const l of readFileSync(notesPath, 'utf8').split('\n').filter(Boolean)) { const [np, path, reason] = l.split('\t'); if (np === pr) notes.set(path, reason); }
    const lines = rd(tsv).split('\n').filter(l => !gone.includes(l.split('\t')[0])).map(l => {
      const c = l.split('\t'); if (!isRow(l) || !set.has(c[0])) return l;
      const old = c[1], now = set.get(c[0])!; c[1] = now;
      const verb = +now > +old ? 'raised' : 'lowered';
      const reason = notes.get(c[0]) ?? (genericNotes ? (verb === 'raised' ? 'the lines this landing PR adds to the module' : 'the module shrank') : null);
      if (reason === null) problems.push(`${tsv}: ${c[0]} ${verb} ${old} -> ${now} needs a reason row in the notes file`);
      else c[3] = `${c[3] ?? ''}; Rust engine ${pr}: ${verb} ${old} -> ${now} (measured): ${reason}`;
      return c.join('\t');
    });
    wr(tsv, lines.join('\n'));
    log(`${tsv}: ${set.size} ceiling(s) set to measured, ${gone.length} row(s) for deleted files removed`);
  }
}

// 4. engine-sql dynamic allowlist entries, copied from the merged tree
{
  const file = 'scripts/check-engine-sql-dynamic.ts';
  const gText = gShow(file);
  const entryRe = /^  ([A-Za-z_$][\w$]*): /;
  const mapOf = (text: string) => { // name -> { map, line }
    const res = new Map<string, { map: string; line: string }>(); let cur: string | null = null;
    for (const l of text.split('\n')) {
      const h = l.match(/^const ([A-Z_]+): Record<string, (string|number)> = \{/); if (h) { cur = h[1]; continue; }
      if (l.startsWith('};')) { cur = null; continue; }
      const m = cur && l.match(entryRe); if (m) res.set(m[1], { map: cur!, line: l });
    }
    return res;
  };
  const gEntries = mapOf(gText); const gOrder = [...gEntries.keys()];
  const baseText = rd(file); const rdBase = (_: string) => baseText;
  let total = 0;
  for (let pass = 0; pass < 10; pass++) {
    const r = run(['bun', file]); if (r.code === 0) break;
    const have = mapOf(rd(file));
    const idents = new Set<string>();
    const srcCache = new Map<string, string>();
    const addIds = (text: string, file: string, depth: number) => {
      for (const id of text.match(/[A-Za-z_$][\w$]*/g) ?? []) {
        if (idents.has(id)) continue; idents.add(id);
        if (depth >= 3) continue;
        if (!srcCache.has(file)) srcCache.set(file, existsSync(join(tree, file)) ? rd(file) : '');
        // a local or module binding: follow its initializer
        const d = srcCache.get(file)!.match(new RegExp(`(?:const|let|var)\\s+${id.replace('$', '\\$')}\\b[^=;]*=([^;]*);`));
        if (d) addIds(d[1], file, depth + 1);
      }
    };
    for (const m of r.out.matchAll(/^FAIL: ([^\s:]+):\d+ (.*?) (?:splices text that is not constant|in SQL passed to .*)$/gm)) addIds(m[2], m[1], 0);
    const need = gOrder.filter(n => idents.has(n) && !have.has(n));
    if (!need.length) break;
    let lines = rd(file).split('\n');
    for (const n of need) {
      const { map, line } = gEntries.get(n)!;
      const start = lines.findIndex(l => l.startsWith(`const ${map}: Record<`));
      const end = lines.findIndex((l, i) => i > start && l.startsWith('};'));
      lines = [...lines.slice(0, end), line, ...lines.slice(end)];
    }
    wr(file, lines.join('\n')); total += need.length;
  }
  // keep only the entries the check needs: drop each added entry the check passes without
  if (run(['bun', file]).code === 0) {
    const base = mapOf(rdBase(file));
    for (const n of [...gOrder].reverse()) {
      if (base.has(n) || !mapOf(rd(file)).has(n)) continue;
      const before = rd(file);
      wr(file, before.split('\n').filter(l => l !== gEntries.get(n)!.line).join('\n'));
      if (run(['bun', file]).code === 0) total--; else wr(file, before);
    }
  }
  log(`${file}: ${total} allowlist entr(ies) copied from the merged tree`);
}

// 5. orphan modules: held rows named for their wiring PR
{
  const file = 'scripts/check-orphan-modules.mjs';
  const wiring = new Map<string, { from: string; to: string }>();
  for (const l of readFileSync(wiringPath, 'utf8').split('\n').filter(Boolean)) { const [from, mod, to] = l.split('\t'); if (from === pr) wiring.set(mod, { from, to }); }
  const heldRe = /^  \['([^']+)', 'held: Rust engine (\S+) lands this module ahead of its caller; the (\S+) landing PR wires it in and removes this entry'\],$/;
  let lines = rd(file).split('\n');
  // rows whose wiring PR has arrived leave now; the check below proves the module is reachable
  const leaving: string[] = [];
  lines = lines.filter(l => { const m = l.match(heldRe); if (m && at(m[3]) >= 0 && at(m[3]) <= at(pr)) { leaving.push(m[1]); return false; } return true; });
  wr(file, lines.join('\n'));
  let r = run(['node', file]);
  const fails = (rule: string) => [...r.out.matchAll(new RegExp(`^FAIL \\[orphan-modules/${rule}\\] (\\S+)$`, 'gm'))].map(m => m[1]);
  for (const mod of fails('hard-orphan')) if (leaving.includes(mod)) problems.push(`${file}: ${mod} is still an orphan at ${pr}, the PR its held row names`);
  const newHeld = fails('hard-orphan').filter(m => !leaving.includes(m)).sort();
  const add: string[] = [];
  for (const mod of newHeld) {
    const w = wiring.get(mod);
    if (!w || w.to === 'NEVER' || at(w.to) <= at(pr)) { problems.push(`${file}: ${mod} is an orphan at ${pr} with no later wiring PR`); continue; }
    add.push(`  ['${mod}', 'held: Rust engine ${pr} lands this module ahead of its caller; the ${w.to} landing PR wires it in and removes this entry'],`);
  }
  const stalePerm = fails('stale-permitted-entry'), staleAllow = fails('stale-allowlist-entry');
  for (const u of fails('unpermitted-test-only')) problems.push(`${file}: ${u} is reachable only from tests (needs a PERMITTED_TEST_ONLY entry)`);
  lines = rd(file).split('\n');
  let inPerm = false, inAllow = false;
  lines = lines.filter(l => {
    if (l.startsWith('const PERMITTED_TEST_ONLY')) inPerm = true; else if (l.startsWith('const ALLOWLIST')) inAllow = true; else if (/^\]\);?$|^\];$/.test(l)) inPerm = inAllow = false;
    if (inPerm && stalePerm.some(p => l.includes(`path: '${p}'`))) return false;
    if (inAllow) { const m = l.match(/^  \['([^']+)'/); if (m && staleAllow.includes(m[1])) { const h = l.match(heldRe); if (h && at(h[3]) > at(pr)) { problems.push(`${file}: ${m[1]} is wired in before ${h[3]}, the PR its held row names`); return true; } return false; } }
    return true;
  });
  if (add.length) {
    const start = lines.findIndex(l => l.startsWith('const ALLOWLIST'));
    let end = lines.findIndex((l, i) => i > start && /^\]\);/.test(l));
    const empty = lines.findIndex((l, i) => i > start && i < end && l.startsWith('  // Empty:'));
    if (empty >= 0) end = empty;
    lines = [...lines.slice(0, end), ...add, ...lines.slice(end)];
  }
  wr(file, lines.join('\n'));
  log(`${file}: ${add.length} held row(s) added, ${leaving.length} removed at their wiring PR, ${stalePerm.length + staleAllow.length} stale entr(ies) removed`);
}

// final: every guard check passes
const finals: [string, string[]][] = [
  ...RATCHETS.map(rt => [rt.script, ['bun', rt.script]] as [string, string[]]),
  ['module-size', ['bash', 'scripts/check-module-size.sh']],
  ['engine-sql-dynamic', ['bun', 'scripts/check-engine-sql-dynamic.ts']],
  ['orphan-modules', ['node', 'scripts/check-orphan-modules.mjs']],
];
for (const [name, cmd] of finals) { const r = run(cmd); if (r.code !== 0) problems.push(`${name} still fails:\n${r.out.split('\n').filter(l => l.startsWith('FAIL')).slice(0, 10).join('\n')}`); }
if (problems.length) { console.error(`guards ${pr}: FAILED\n- ${problems.join('\n- ')}`); process.exit(1); }
log('every guard check passes');
