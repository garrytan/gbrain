#!/usr/bin/env bun
// cut <id>: build the tree of one parts 5-9 PR: master + that PR + every PR before it in chain order.
//
//   bun docs/handoff/parts-cutter/cut.ts <id> --out <dir>      write the tree into <dir> (a new detached worktree at master,
//                                                              or an existing one made by this tool: every gap path is rewritten)
//   bun docs/handoff/parts-cutter/cut.ts <id> --list           print the paths this PR changes against the PR before it
//   options: --repo <path> (default: cwd), --plan <cut-plan.json> (default: next to this file)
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
if (!id || (!out && !listOnly)) { console.error('usage: cut.ts <id> (--out <dir> | --list) [--repo <path>] [--plan <file>]'); process.exit(2); }
process.env.CUT_TYPESCRIPT ??= join(repo, 'node_modules/typescript/lib/typescript.js');
const { rebuild } = await import('./units.ts');

type Plan = { mergeOf?: [string, string]; overrides?: Record<string, Record<string, string | null>>; master: string; merged: string; prs: string[]; files: Record<string, string>; hubs: Record<string, Record<string, string>>; masterOnly: string[] };
const plan: Plan = JSON.parse(readFileSync(planPath, 'utf8'));
const k = plan.prs.indexOf(id);
if (k < 0) { console.error(`unknown PR id ${id}; known: ${plan.prs.join(' ')}`); process.exit(2); }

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
const paths = [...new Set([...Object.keys(plan.files), ...Object.keys(plan.hubs), ...plan.masterOnly])].sort();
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
// master PRs cut from a named commit (PR-A): the file blobs of that commit (its base equals master's copy)
const patched = new Map<string, { pr: string; text: string }>();
for (const [pr, ov] of Object.entries(plan.overrides ?? {})) for (const [p, blob] of Object.entries(ov)) {
  if (!blob) continue;
  patched.set(p, { pr, text: git(['cat-file', 'blob', blob]).toString('utf8') });
}
const gapSet = new Set(paths);
const filePr = (p: string) => plan.files[p];
const has = (p: string) => (M.get(p) ?? G.get(p)) != null || existsSync(join(repo, p));

function contentAt(p: string, upto: number): string | null {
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
  const pt = patched.get(p);
  if (pt && plan.prs.indexOf(pt.pr) <= upto) return pt.text;
  return M.get(p) ?? null;
}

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
  const ovBlob = new Map<string, string>(); for (const ov of Object.values(plan.overrides ?? {})) for (const [p, b] of Object.entries(ov)) if (b) ovBlob.set(p, b);
  const want: [string, string][] = []; let rebuilt = 0, absent = 0;
  for (const p of paths) {
    const c = contentAt(p, k);
    if (c == null) { if (existsSync(join(out!, p))) { console.error(`blob check: ${p} should be absent`); process.exit(3); } absent++; continue; }
    const sha = c === G.get(p) ? gBlob.get(p) : c === M.get(p) ? mBlob.get(p) : ovBlob.get(p);
    if (sha) want.push([p, sha]); else rebuilt++;
  }
  const got = want.length ? git(['hash-object', '--no-filters', '--stdin-paths'], want.map(([p]) => join(out!, p)).join('\n') + '\n').toString().trim().split('\n') : [];
  const bad = want.filter(([, sha], i) => got[i] !== sha);
  for (const [p, sha] of bad) console.error(`blob check: ${p} is not blob ${sha.slice(0, 10)}`);
  console.log(`blob check ${id}: ${want.length - bad.length} of ${want.length} copied files match their source blob; ${rebuilt} rebuilt hub files; ${absent} absent`);
  if (bad.length) process.exit(3);
}
// late-member check (OFF unless --late-check or CUT_LATE_CHECK=1): a file placed at or before this cut that calls a store member,
// or asks for a capability, which the Rust engine serves only from a later cut. Static; see LATEMEMBER.md.
if (args.includes('--late-check') || process.env.CUT_LATE_CHECK === '1') {
  const r = Bun.spawnSync(['bun', join(dirname(new URL(import.meta.url).pathname), 'latemember.ts'), '--plan', planPath, '--repo', repo, '--cut', id], { stdout: 'inherit', stderr: 'inherit', env: process.env });
  if (r.exitCode !== 0) { console.error(`late-member check ${id}: FAILED (exit ${r.exitCode}); the tree is written, the cut is not accepted`); process.exit(r.exitCode === 4 ? 4 : 5); }
}
console.log(`cut ${id}: master ${plan.master.slice(0, 10)} + ${k + 1} PRs (${plan.prs.slice(0, k + 1).join(' ')}) -> ${out} (${wrote} written, ${removed} removed)`);
