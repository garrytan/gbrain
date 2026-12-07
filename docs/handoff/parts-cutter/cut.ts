#!/usr/bin/env bun
// cut <id>: build the tree of one parts 5-9 PR: master + that PR + every PR before it in chain order.
//
//   bun docs/handoff/parts-cutter/cut.ts <id> --out <dir>      write the tree into <dir> (a new detached worktree at master,
//                                                              or an existing one made by this tool: every gap path is rewritten)
//   bun docs/handoff/parts-cutter/cut.ts <id> --list           print the paths this PR changes against the PR before it
//   bun docs/handoff/parts-cutter/cut.ts <id|all> --bounded-check  run only the bounded-list check (boundedlist.ts) on that cut or on every cut
//   options: --repo <path> (default: cwd), --plan <cut-plan.json> (default: next to this file)
//   A cut written with --out runs the bounded-list check too (exit 6 on findings; CUT_BOUNDED_CHECK=0 skips it).
//   --count-check (or CUT_COUNT_CHECK=1) with --out also runs countcheck.ts on the tree (count-check.tsv; exit 7 on a failed row).
//
// Needs both commits of cut-plan.json (master and the merged main) in the repo, and node_modules/typescript.
// The tool never commits, pushes or deletes branches.
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const id = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && args[i - 1] !== '--list'));
const repo = opt('--repo') ?? process.cwd();
const planPath = opt('--plan') ?? join(dirname(new URL(import.meta.url).pathname), 'cut-plan.json');
const out = opt('--out');
const listOnly = args.includes('--list');
const boundedOnly = args.includes('--bounded-check');
if (!id || (!out && !listOnly && !boundedOnly)) { console.error('usage: cut.ts <id> (--out <dir> | --list) [--repo <path>] [--plan <file>]'); process.exit(2); }
process.env.CUT_TYPESCRIPT ??= join(repo, 'node_modules/typescript/lib/typescript.js');
const { rebuild } = await import('./units.ts');

type Plan = { mergeOf?: [string, string]; overrides?: Record<string, Record<string, string | null>>; master: string; merged: string; prs: string[]; files: Record<string, string>; hubs: Record<string, Record<string, string>>; masterOnly: string[] };
const plan: Plan = JSON.parse(readFileSync(planPath, 'utf8'));
const k = plan.prs.indexOf(id);
if (k < 0 && !(boundedOnly && id === 'all')) { console.error(`unknown PR id ${id}; known: ${plan.prs.join(' ')}`); process.exit(2); }

function git(a: string[], input?: string): Buffer {
  const r = Bun.spawnSync(['git', '-C', repo, ...a], { stdin: input ? Buffer.from(input) : undefined, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout as Buffer;
}
for (const sha of [plan.master, ...(plan.mergeOf ?? [plan.merged])]) {
  if (Bun.spawnSync(['git', '-C', repo, 'cat-file', '-e', sha + '^{commit}']).exitCode !== 0) { console.error(`missing commit ${sha}: git fetch origin master rust-engine/main first`); process.exit(2); }
}
// The merged tree: a clean merge of rust-engine/main and master, computed in memory (no commit, no ref).
if (plan.mergeOf) {
  const r = Bun.spawnSync(['git', '-C', repo, 'merge-tree', '--write-tree', ...plan.mergeOf], { stdout: 'pipe', stderr: 'pipe' });
  const tree = r.stdout.toString().split('\n')[0].trim();
  if (r.exitCode !== 0 || tree !== plan.merged) { console.error(`merge of ${plan.mergeOf.join(' and ')} gave ${tree || r.stderr.toString()}, expected tree ${plan.merged}`); process.exit(2); }
}
// read every gap path at both commits with one cat-file
// p16: a path that only an override names (master's copy elsewhere) is a gap path too, so the override can write it
const paths = [...new Set([...Object.keys(plan.files), ...Object.keys(plan.hubs), ...plan.masterOnly, ...Object.values(plan.overrides ?? {}).flatMap(o => Object.keys(o))])].sort();
function readAll(sha: string): Map<string, string | null> {
  const buf = git(['cat-file', '--batch'], paths.map(p => `${sha}:${p}`).join('\n') + '\n');
  const res = new Map<string, string | null>(); let at = 0;
  for (const p of paths) {
    const nl = buf.indexOf(10, at); const head = buf.subarray(at, nl).toString(); at = nl + 1;
    if (head.endsWith(' missing')) { res.set(p, null); continue; }
    const size = +head.split(' ')[2]; const raw = buf.subarray(at, at + size); const txt = raw.toString('utf8');
    // a blob that is not UTF-8 (a binary fixture) is kept as bytes: decoding it would replace invalid sequences with U+FFFD
    res.set(p, Buffer.from(txt, 'utf8').equals(raw) ? txt : (Buffer.from(raw) as unknown as string)); at += size + 1;
  }
  return res;
}
const M = readAll(plan.master), G = readAll(plan.merged);
// Overrides: plan.overrides[<cut>][<path>] = blob text that path has FROM that cut on. For one path the latest entry at or
// before the cut being built is the active one; a null entry ends the override (the default rules apply again: master's
// copy, G's copy, hub or masterOnly). A text that is not G's or master's copy is written as a blob with `git hash-object -w`.
// Where an override is active it wins over masterOnly, over a hub rebuild and over master's copy. It never wins once the
// path's own `files` cut has landed G's copy (that is how a single PR-A override always behaved).
// (p16: several entries per path, a null entry, and the override beating masterOnly and hubs are new; plans with one
// non-null entry per path and no masterOnly/hub path behave exactly as before.)
const ovByPath = new Map<string, { idx: number; blob: string | null }[]>();
for (const [pr, ov] of Object.entries(plan.overrides ?? {})) for (const [p, blob] of Object.entries(ov)) {
  const idx = plan.prs.indexOf(pr);
  if (idx < 0) { console.error(`overrides: unknown PR ${pr} for ${p}`); process.exit(2); }
  (ovByPath.get(p) ?? ovByPath.set(p, []).get(p)!).push({ idx, blob: blob || null });
}
for (const l of ovByPath.values()) l.sort((a, b) => a.idx - b.idx);
const ovText = new Map<string, string>();
function ovFor(p: string, upto: number): { blob: string; text: string } | null {
  const l = ovByPath.get(p); if (!l) return null;
  let act: { idx: number; blob: string | null } | null = null;
  for (const e of l) if (e.idx <= upto) act = e;
  if (!act || !act.blob) return null;
  const fp = plan.files[p];
  if (fp !== undefined && plan.prs.indexOf(fp) <= upto) return null;
  if (!ovText.has(act.blob)) ovText.set(act.blob, git(['cat-file', 'blob', act.blob]).toString('utf8'));
  return { blob: act.blob, text: ovText.get(act.blob)! };
}
const gapSet = new Set([...Object.keys(plan.files), ...Object.keys(plan.hubs), ...plan.masterOnly]); // not the override-only paths: a module an override alone names is master's copy
const filePr = (p: string) => plan.files[p];
const has = (p: string) => (M.get(p) ?? G.get(p)) != null || existsSync(join(repo, p));

function contentAt(p: string, upto: number): string | null {
  const ov = ovFor(p, upto);
  if (ov) return ov.text;
  if (plan.masterOnly.includes(p)) return M.get(p) ?? null;
  const hub = plan.hubs[p];
  if (hub) {
    const g = G.get(p) ?? '', m = M.get(p) ?? null;
    const include = (key: string) => { const pr = hub[key]; return pr === undefined ? true : plan.prs.indexOf(pr) <= upto; };
    const prsIn = Object.values(hub).map(pr => plan.prs.indexOf(pr) <= upto);
    if (!prsIn.some(Boolean)) return m;            // nothing of this hub file landed yet: master's text
    if (prsIn.every(Boolean)) return G.get(p) ?? null; // all of it landed: the merged text
    const present = (mod: string) => !gapSet.has(mod) || !!plan.hubs[mod] || (filePr(mod) !== undefined && plan.prs.indexOf(filePr(mod)) <= upto);
    let txt = rebuild(p, g, m ?? '', include, present, has, (mod: string) => M.get(mod) != null);
    if (/\.tsx?$/.test(p) && /^\s*(import|export)\s/m.test(g) && !/^\s*(import|export)\s/m.test(txt)) txt += '\nexport {};\n';
    return txt;
  }
  const pr = filePr(p);
  if (pr !== undefined && plan.prs.indexOf(pr) <= upto) return G.get(p) ?? null;
  return M.get(p) ?? null;
}

// bounded-list check: every src file of a cut (gap paths as this cut writes them, every other src file as master has it)
async function boundedCheck(cuts: string[]): Promise<number> {
  const { check, BOUNDED_FILE } = await import(process.env.BOUNDEDLIST_IMPL ?? './boundedlist.ts') as typeof import('./boundedlist.ts');
  const gap = new Set(paths);
  const extra = git(['ls-tree', '-r', '--name-only', plan.master, '--', 'src']).toString().split('\n').filter(p => p && !gap.has(p) && /\.tsx?$/.test(p));
  const buf = git(['cat-file', '--batch'], extra.map(p => `${plan.master}:${p}`).join('\n') + '\n');
  const extraText = new Map<string, string>(); let at = 0;
  for (const p of extra) { const nl = buf.indexOf(10, at); const size = +buf.subarray(at, nl).toString().split(' ')[2]; at = nl + 1; extraText.set(p, buf.subarray(at, at + size).toString('utf8')); at += size + 1; }
  const filesAt = (u: number) => {
    const m = new Map<string, string | null>(extraText);
    for (const p of paths) if (p.startsWith('src/')) { const c = contentAt(p, u); m.set(p, typeof c === 'string' ? c : null); }
    return m;
  };
  const master = filesAt(-1); const ref = G.get(BOUNDED_FILE) ?? null; let n = 0;
  // bounded-allow.tsv (next to this file): cut, set, name, file, reason; an accepted finding (a member cut whose merged PR's end cut lists the name)
  const allowPath = join(dirname(new URL(import.meta.url).pathname), 'bounded-allow.tsv');
  const allow = new Set(existsSync(allowPath) ? readFileSync(allowPath, 'utf8').split('\n').filter(l => l && !l.startsWith('#')).map(l => l.split('\t').slice(0, 4).join('\t')) : []);
  for (const c of cuts) {
    const all = check(filesAt(plan.prs.indexOf(c)), master, typeof ref === 'string' ? ref : null);
    const f = all.filter(x => !allow.has(`${c}\t${x.set}\t${x.name}\t${x.file}`));
    for (const x of f) console.log(`bounded\t${c}\t${x.set}\t${x.name}\t${x.file}`);
    console.log(`bounded check ${c}: ${f.length} findings${all.length > f.length ? ` (${all.length - f.length} allowed by bounded-allow.tsv)` : ''}`); n += f.length;
  }
  return n;
}
if (boundedOnly) process.exit((await boundedCheck(id === 'all' ? plan.prs : [id])) ? 6 : 0);
if (listOnly) {
  for (const p of paths) { const a = contentAt(p, k - 1), b = contentAt(p, k); if (a !== b) console.log(`${b == null ? 'D' : a == null ? 'A' : 'M'}\t${p}`); }
  process.exit(0);
}
if (!existsSync(join(out!, '.git'))) {
  git(['worktree', 'add', '--detach', out!, plan.master]);
} else {
  const head = Bun.spawnSync(['git', '-C', out!, 'rev-parse', 'HEAD'], { stdout: 'pipe' }).stdout.toString().trim();
  if (head !== plan.master) { console.error(`${out} is not a worktree at master ${plan.master}`); process.exit(2); }
}
let wrote = 0, removed = 0;
for (const p of paths) {
  const c = contentAt(p, k); const f = join(out!, p);
  if (c == null) { if (existsSync(f)) { rmSync(f); removed++; } continue; }
  if (existsSync(f) && (typeof c === 'string' ? readFileSync(f, 'utf8') === c : readFileSync(f).equals(c as unknown as Buffer))) continue;
  mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, c); wrote++;
}
// blob check: every file the cut copies whole must hash to the same blob as its source commit
// (merged head G for placed and fully landed files, master for masterOnly and not-yet-landed files, the override
// blob for overrides). Rebuilt hub files differ from both on purpose and are only counted.
{
  const lsTree = (sha: string) => { const m = new Map<string, string>(); for (const l of git(['ls-tree', '-r', '-z', sha]).toString().split('\0')) { if (!l) continue; const t = l.indexOf('\t'); m.set(l.slice(t + 1), l.slice(0, t).split(' ')[2]); } return m; };
  const gBlob = lsTree(plan.merged), mBlob = lsTree(plan.master);
  const want: [string, string][] = []; let rebuilt = 0, absent = 0;
  for (const p of paths) {
    const c = contentAt(p, k);
    if (c == null) { if (existsSync(join(out!, p))) { console.error(`blob check: ${p} should be absent`); process.exit(3); } absent++; continue; }
    const ov = ovFor(p, k);
    const sha = ov ? ov.blob : c === G.get(p) ? gBlob.get(p) : c === M.get(p) ? mBlob.get(p) : undefined;
    if (sha) want.push([p, sha]); else rebuilt++;
  }
  const got = want.length ? git(['hash-object', '--no-filters', '--stdin-paths'], want.map(([p]) => join(out!, p)).join('\n') + '\n').toString().trim().split('\n') : [];
  const bad = want.filter(([, sha], i) => got[i] !== sha);
  for (const [p, sha] of bad) console.error(`blob check: ${p} is not blob ${sha.slice(0, 10)}`);
  console.log(`blob check ${id}: ${want.length - bad.length} of ${want.length} copied files match their source blob; ${rebuilt} rebuilt hub files; ${absent} absent`);
  if (bad.length) process.exit(3);
}
if (process.env.CUT_BOUNDED_CHECK !== '0' && await boundedCheck([id])) { console.error(`bounded-list check ${id}: FAILED; the tree is written, the cut is not accepted`); process.exit(6); }
// late-member check (OFF unless --late-check or CUT_LATE_CHECK=1): a file placed at or before this cut that calls a store member,
// or asks for a capability, which the Rust engine serves only from a later cut. Static; see LATEMEMBER.md.
if (args.includes('--late-check') || process.env.CUT_LATE_CHECK === '1') {
  const r = Bun.spawnSync(['bun', join(dirname(new URL(import.meta.url).pathname), 'latemember.ts'), '--plan', planPath, '--repo', repo, '--cut', id], { stdout: 'inherit', stderr: 'inherit', env: process.env });
  if (r.exitCode !== 0) { console.error(`late-member check ${id}: FAILED (exit ${r.exitCode}); the tree is written, the cut is not accepted`); process.exit(r.exitCode === 4 ? 4 : 5); }
}
if (args.includes('--count-check') || process.env.CUT_COUNT_CHECK === '1') {
  const r = Bun.spawnSync(['bun', join(dirname(new URL(import.meta.url).pathname), 'countcheck.ts'), out!], { stdout: 'inherit', stderr: 'inherit', env: process.env });
  if (r.exitCode !== 0) { console.error(`count check ${id}: FAILED (exit ${r.exitCode}); the tree is written, the cut is not accepted`); process.exit(7); }
}
console.log(`cut ${id}: master ${plan.master.slice(0, 10)} + ${k + 1} PRs (${plan.prs.slice(0, k + 1).join(' ')}) -> ${out} (${wrote} written, ${removed} removed)`);
