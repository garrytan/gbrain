/**
 * gbrain skills check: test a skill folder (a draft or a live skill) before it
 * goes live. Lint (frontmatter, size caps, placeholders), secrets
 * (secret-scan.ts; values are never printed), and routing: the draft's own
 * trigger phrases and its example requests (.gbrain-examples.json, worded
 * differently from the triggers) run through resolveSkills over a transient
 * catalog of the draft plus the harness's skill folders, word ranking only
 * (offline: no text leaves the machine). The same catalog measures overlap:
 * how many of the nearest installed skills' phrases the draft would take.
 * Overlap is advisory until a calibration run reports its false-refusal rate.
 * The receipt hashes every file the check read, so activate and share can
 * refuse files that changed after the check. Engine-free; no key.
 */
import { isUtf8 } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve as resolvePath, sep } from 'node:path';
import { parseSkillDoc, parseSkillJobs, yamlFields } from './resolver/frontmatter.ts';
import { PROPOSE_SIGNALS } from '../onboard/propose-signals.ts';
import { scanText } from '../secret-scan.ts';
import { loadWorkspaceAllowlist } from '../secret-scan.ts';
import { buildSkillIndex, resolveSkills, type TurnOutput } from './resolver/index.ts';
import { readReceipt } from './resolver/catalog-files.ts';
import { readDirSources, type SkillRecord } from './resolver/sources.ts';
import { resolverHome } from './resolver/paths.ts';
import type { KnownPerson } from '../ops/known-names.ts';
import { scanKnownNames, type NameHit } from './sync-bundle.ts';
import { parseSkillBudgets } from '../skill-health.ts';
import skillBudgetsTsv from '../../../skills/skill-budgets.tsv' with { type: 'text' };

export const CHECK_SCHEMA_VERSION = 1 as const;
export const SKILL_MD_MAX_BYTES = 16 * 1024;
/** The bundled skills allowed past that cap: skills/skill-budgets.tsv (embedded), the ceilings skill health and CI apply to the same names. */
const BUNDLED_SKILL_MD_CEILINGS = parseSkillBudgets(skillBudgetsTsv).rows;
export const DESCRIPTION_MAX_BYTES = 1024;
export const INVENTORY_MAX_FILES = 64;
export const INVENTORY_MAX_BYTES = 1024 * 1024;
export const INVENTORY_MAX_DEPTH = 4;
export const OVERLAP_ADVISORY = 0.75;
export const STOLEN_SHARE_ADVISORY = 1 / 3;
export const EXAMPLES_FILE = '.gbrain-examples.json';
export const CHECK_RECEIPT_FILE = '.gbrain-check.json';
const EXAMPLES_MAX_BYTES = 64 * 1024;
const NEAREST_MAX = 10;
const PHRASES_PER_SKILL = 8;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type CheckHarness = 'claude-code' | 'codex';
export type CheckTarget = 'local' | 'personal' | 'shared';
export interface InventoryFile { path: string; sha256: string; bytes: number }
export interface LintFinding { code: string; level: 'error' | 'warn'; message: string }
export interface OverlapRow { skill: string; dir: string | null; score: number; stolen: string[]; tested: number }
export interface CheckResult {
  schema_version: 1;
  verdict: 'pass' | 'advisory' | 'fail';
  name: string | null;
  dir: string;
  target: CheckTarget;
  harness: CheckHarness | null;
  catalog: 'harness' | 'transient' | 'none';
  ranker: 'words';
  routing: { own_phrases: number; phrases_skipped: number; routed: number; examples: number; examples_routed: number; misses: string[] };
  overlap: OverlapRow[];
  overlap_mode: 'advisory';
  privacy: { secrets: { file: string; line: number; pattern: string }[]; names: number; names_source: 'g8' | 'unavailable'; name_hits?: NameHit[] };
  lint: LintFinding[];
  inventory: InventoryFile[];
  inventory_sha256: string;
  receipt_sha256: string;
}

export class SkillCheckError extends Error {
  constructor(public code: string, message: string, public fix?: string) { super(message); }
}

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Every regular file under dir (dot entries and node_modules skipped; with live, the optimizer's own top-level skillopt/ too, any case, checked only for symlinks), bounded; a symlink or an oversize tree is a lint error, never followed. */
/** Reads each file once; contents holds those exact bytes, so lint, the secret scan and the copy all see what was hashed. */
export function skillInventory(dir: string, opts: { live?: boolean } = {}): { files: InventoryFile[]; lint: LintFinding[]; contents: Map<string, Buffer> } {
  const files: InventoryFile[] = [];
  const contents = new Map<string, Buffer>();
  const lint: LintFinding[] = [];
  let total = 0;
  const symlink = (p: string) => lint.push({ code: 'skill_file_symlink', level: 'error', message: relative(dir, p) + ' is a symlink; a skill folder holds regular files only.' });
  const links = (d: string) => { for (const ent of readdirSync(d, { withFileTypes: true })) { const p = join(d, ent.name); if (ent.isSymbolicLink()) symlink(p); else if (ent.isDirectory()) links(p); } };
  const walk = (d: string, depth: number) => {
    for (const ent of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const p = join(d, ent.name);
      const rel = relative(dir, p);
      if (opts.live && depth === 0 && isOptimizerPath(ent.name) && ent.isDirectory()) { links(p); continue; }
      if (ent.isSymbolicLink()) { symlink(p); continue; }
      if (ent.isDirectory()) {
        if (depth >= INVENTORY_MAX_DEPTH) { lint.push({ code: 'skill_tree_too_deep', level: 'error', message: rel + ' is nested deeper than ' + INVENTORY_MAX_DEPTH + ' folders.' }); continue; }
        walk(p, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      if (files.length >= INVENTORY_MAX_FILES) { lint.push({ code: 'skill_tree_too_large', level: 'error', message: 'More than ' + INVENTORY_MAX_FILES + ' files.' }); return; }
      if (total + statSync(p).size > INVENTORY_MAX_BYTES) { lint.push({ code: 'skill_tree_too_large', level: 'error', message: 'More than ' + INVENTORY_MAX_BYTES + ' bytes of files.' }); return; }
      const buf = readFileSync(p);
      total += buf.length;
      if (total > INVENTORY_MAX_BYTES) { lint.push({ code: 'skill_tree_too_large', level: 'error', message: 'More than ' + INVENTORY_MAX_BYTES + ' bytes of files.' }); return; }
      if (buf.includes(0) || !isUtf8(buf)) lint.push({ code: 'skill_file_unscannable', level: 'error', message: rel + ' is not UTF-8 text, so it cannot be scanned for secrets; a skill folder holds text files only.' });
      files.push({ path: rel, sha256: sha256(buf), bytes: buf.length });
      contents.set(rel, buf);
    }
  };
  walk(dir, 0);
  return { files, lint, contents };
}

export const inventoryHash = (files: readonly InventoryFile[]) => sha256(files.map(f => f.path + '\0' + f.sha256).join('\n'));
/** skillopt/ holds the optimizer's own history: activate and undo never write it, so a live skill's version leaves it out. */
export const isOptimizerPath = (p: string) => p.split(sep)[0].toLowerCase() === 'skillopt';
/** A live version's identity: each file's path, bytes and execute bits, skillopt/ left out. A file with no mode counts as not executable, so a version without scripts hashes as its inventory does. */
export const versionHash = (files: readonly (InventoryFile & { mode?: number })[]) => sha256(files.filter(f => !isOptimizerPath(f.path)).map(f => f.path + '\0' + f.sha256 + ((f.mode ?? 0) & 0o111 ? '\0x' + ((f.mode ?? 0) & 0o111).toString(8) : '')).join('\n'));
/** A folder's inventory files with their modes as they are now on disk. */
export const withModes = (dir: string, files: readonly InventoryFile[]) => files.map(f => ({ ...f, mode: statSync(join(dir, f.path)).mode & 0o777 }));

function lintSkill(dir: string, files: readonly InventoryFile[], contents: Map<string, Buffer>): { lint: LintFinding[]; name: string | null; triggers: string[]; text: string } {
  const lint: LintFinding[] = [];
  if (!files.some(f => f.path === 'SKILL.md')) return { lint: [{ code: 'skill_md_missing', level: 'error', message: 'No SKILL.md in ' + dir + '.' }], name: null, triggers: [], text: '' };
  const text = contents.get('SKILL.md')!.toString('utf8');
  const ceiling = BUNDLED_SKILL_MD_CEILINGS.get(basename(dir))?.max ?? SKILL_MD_MAX_BYTES;
  if (Buffer.byteLength(text) > ceiling) lint.push({ code: 'skill_md_too_large', level: 'error', message: 'SKILL.md is ' + Buffer.byteLength(text) + ' bytes; the limit is ' + ceiling + '.' });
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.replace(/^\uFEFF/, ''));
  const fm = m ? yamlFields(m[1]!) : null;
  if (!fm) return { lint: [...lint, { code: 'skill_frontmatter_missing', level: 'error', message: 'SKILL.md has no YAML frontmatter.' }], name: null, triggers: [], text };
  const name = typeof fm.name === 'string' ? fm.name.trim() : null;
  if (!name || !NAME_RE.test(name)) lint.push({ code: 'skill_name_invalid', level: 'error', message: 'frontmatter name must be lowercase letters, digits and dashes (up to 64).' });
  else if (name !== basename(dir)) lint.push({ code: 'skill_name_folder_mismatch', level: 'warn', message: 'frontmatter name "' + name + '" differs from the folder name "' + basename(dir) + '"; harnesses load by folder.' });
  const description = typeof fm.description === 'string' ? fm.description.trim() : '';
  if (!description) lint.push({ code: 'skill_description_missing', level: 'error', message: 'frontmatter description is empty.' });
  else if (Buffer.byteLength(description) > DESCRIPTION_MAX_BYTES) lint.push({ code: 'skill_description_too_long', level: 'error', message: 'description is over ' + DESCRIPTION_MAX_BYTES + ' bytes.' });
  const triggers = parseSkillDoc(text).triggers;
  if (triggers.length === 0) lint.push({ code: 'skill_triggers_missing', level: 'warn', message: 'No triggers; the skill can only be found by its description.' });
  if (/\bTODO\b/.test(description) || triggers.some(t => /\bTODO\b/.test(t))) lint.push({ code: 'skill_placeholder_left', level: 'error', message: 'A TODO placeholder is left in the description or triggers.' });
  const declared = parseSkillJobs(fm.gbrain_jobs);
  for (const p of declared.problems) lint.push({ code: 'skill_jobs_invalid', level: 'warn', message: p + ' gbrain propose ignores that entry.' });
  for (const j of declared.jobs) if (!(PROPOSE_SIGNALS as readonly string[]).includes(j.signal)) lint.push({ code: 'skill_jobs_unknown_signal', level: 'warn', message: 'gbrain_jobs names the signal "' + j.signal + '", which this gbrain does not know (it knows ' + PROPOSE_SIGNALS.join(', ') + '); gbrain propose ignores it.' });
  return { lint, name, triggers, text };
}

function readExamples(dir: string, extra: readonly string[]): { examples: string[]; lint: LintFinding[]; raw: string } {
  const lint: LintFinding[] = [];
  let fromFile: string[] = [];
  let raw = '';
  const p = join(dir, EXAMPLES_FILE);
  if (existsSync(p) && lstatSync(p).isFile() && statSync(p).size > EXAMPLES_MAX_BYTES) lint.push({ code: 'skill_examples_invalid', level: 'error', message: EXAMPLES_FILE + ' is over ' + EXAMPLES_MAX_BYTES + ' bytes.' });
  else if (existsSync(p) && lstatSync(p).isFile()) {
    raw = readFileSync(p, 'utf8');
    try {
      const doc = JSON.parse(raw) as { examples?: unknown };
      fromFile = Array.isArray(doc.examples) ? doc.examples.filter((x): x is string => typeof x === 'string' && x.trim() !== '' && !/\bTODO\b/.test(x)) : [];
    } catch { lint.push({ code: 'skill_examples_invalid', level: 'warn', message: EXAMPLES_FILE + ' is not valid JSON ({"examples": ["..."]}).' }); }
  }
  const examples = [...new Set([...fromFile, ...extra].map(s => s.trim()).filter(Boolean))].slice(0, 20);
  if (examples.length < 3) lint.push({ code: 'skill_examples_missing', level: 'warn', message: 'Fewer than 3 example requests; write 3 to 5 in ' + EXAMPLES_FILE + ', worded differently from the triggers, so check can test real routing.' });
  return { examples, lint, raw };
}

/** The folders a harness loads user skills from: the built catalog's source when there is one, else the harness defaults. */
export function harnessDirs(harness: CheckHarness | null, home: string, env: NodeJS.ProcessEnv): { dirs: string[]; catalog: 'harness' | 'transient' | 'none' } {
  if (!harness) return { dirs: [], catalog: 'none' };
  const receipt = readReceipt(home, harness + '-user');
  const fromReceipt = receipt?.catalog.source.kind === 'dir' ? receipt.catalog.source.dirs ?? [] : [];
  const userHome = env.HOME?.trim() || '';
  const defaults = harness === 'claude-code'
    ? [join(env.CLAUDE_CONFIG_DIR?.trim() || join(userHome, '.claude'), 'skills')]
    : [join(userHome, '.agents', 'skills'), join(env.CODEX_HOME?.trim() || join(userHome, '.codex'), 'skills')];
  const dirs = (fromReceipt.length ? fromReceipt : defaults).filter(d => existsSync(d));
  return { dirs, catalog: fromReceipt.length ? 'harness' : dirs.length ? 'transient' : 'none' };
}

const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2));
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
}
const skillWords = (s: Pick<SkillRecord, 'name' | 'description' | 'triggers'>) => tokens([s.name, s.description, ...s.triggers].join(' '));

export interface CheckOptions { harness?: CheckHarness | null; target?: CheckTarget; examples?: readonly string[]; env: NodeJS.ProcessEnv; home?: string; extraDirs?: readonly string[]; knownNames?: readonly KnownPerson[] | null; live?: boolean }

export async function checkSkill(dirArg: string, opts: CheckOptions): Promise<CheckResult> {
  return (await checkSkillBytes(dirArg, opts)).result;
}

/** The check plus the exact bytes it read, so activate stages what was scanned. */
export async function checkSkillBytes(dirArg: string, opts: CheckOptions): Promise<{ result: CheckResult; contents: Map<string, Buffer> }> {
  const dir = resolvePath(dirArg);
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) throw new SkillCheckError('skill_check_failed', dir + ' is not a skill folder.', 'Pass the folder that holds SKILL.md (gbrain skills draft <name> prints one).');
  const home = opts.home ?? resolverHome(opts.env);
  const harness = opts.harness ?? null;
  const target = opts.target ?? 'local';
  const inv = skillInventory(dir, { live: opts.live });
  const base = lintSkill(dir, inv.files, inv.contents);
  const ex = readExamples(dir, opts.examples ?? []);
  const lint = [...inv.lint, ...base.lint, ...ex.lint];
  for (const f of inv.files) if (f.path !== 'SKILL.md' && basename(f.path) === 'SKILL.md') lint.push({ code: 'skill_nested_manifest', level: 'error', message: f.path + ' is a second SKILL.md; the harness would load it as its own skill without this check. Keep one SKILL.md at the top of the folder.' });

  const allow = loadWorkspaceAllowlist(home);
  const secrets = [
    ...inv.files.flatMap(f => scanText(inv.contents.get(f.path)!.toString('utf8'), { allowlist: allow, workspaceRoot: dir }).map(s => ({ file: f.path, line: s.line, pattern: s.pattern }))),
    ...scanText([ex.raw, ...(opts.examples ?? [])].join('\n'), { allowlist: allow, workspaceRoot: dir }).map(s => ({ file: EXAMPLES_FILE, line: s.line, pattern: s.pattern })),
  ];

  const routing = { own_phrases: Math.min(base.triggers.length, 20), phrases_skipped: Math.max(0, base.triggers.length - 20), routed: 0, examples: ex.examples.length, examples_routed: 0, misses: [] as string[] };
  const overlap: OverlapRow[] = [];
  const harnessHd = harnessDirs(harness, home, opts.env);
  const hd = { ...harnessHd, dirs: [...new Set([...harnessHd.dirs, ...(opts.extraDirs ?? []).filter(d => existsSync(d))])] };
  if (base.name && NAME_RE.test(base.name) && secrets.length === 0 && !lint.some(l => l.level === 'error' && l.code.startsWith('skill_md'))) {
    const tmp = join(home, 'skill-checks', 'tmp-' + randomBytes(6).toString('hex'));
    try {
      const src = join(tmp, 'draft', base.name);
      mkdirSync(src, { recursive: true, mode: 0o700 });
      for (const f of inv.files) { mkdirSync(dirname(join(src, f.path)), { recursive: true }); writeFileSync(join(src, f.path), inv.contents.get(f.path)!, { mode: 0o600 }); }
      const rhome = join(tmp, 'home');
      mkdirSync(rhome, { recursive: true, mode: 0o700 });
      await buildSkillIndex({ catalog: 'check', dirs: [join(tmp, 'draft'), ...hd.dirs] }, { home: rhome, env: opts.env });
      const top = async (message: string): Promise<TurnOutput> => (await resolveSkills({ message }, { home: rhome, catalogs: ['check'], offline: true, env: opts.env })).output;
      const hits = async (message: string) => { const o = await top(message); return o.block !== '' && o.suggestions.some(s => s.id === base.name); };
      for (const [i, t] of base.triggers.slice(0, 20).entries()) { if (await hits(t)) routing.routed++; else routing.misses.push('trigger ' + (i + 1)); }
      for (const [i, e] of ex.examples.entries()) { if (await hits(e)) routing.examples_routed++; else routing.misses.push('example ' + (i + 1)); }
      const others = readDirSources(hd.dirs).skills.filter(s => s.id !== base.name);
      const mine = tokens([base.name, ...base.triggers, base.text.slice(0, 2000)].join(' '));
      const nearest = others.map(s => ({ s, j: jaccard(mine, skillWords(s)) })).filter(x => x.j > 0).sort((a, b) => b.j - a.j).slice(0, NEAREST_MAX);
      for (const { s, j } of nearest) {
        const phrases = s.triggers.slice(0, PHRASES_PER_SKILL);
        const stolen: string[] = [];
        for (const [k, p] of phrases.entries()) {
          const o = await top(p);
          if (o.suggestions[0]?.id === base.name) stolen.push('trigger ' + (k + 1));
        }
        const share = phrases.length ? stolen.length / phrases.length : 0;
        overlap.push({ skill: s.id, dir: s.path ? dirname(s.path) : null, score: Math.round(Math.max(j, share) * 100) / 100, stolen, tested: phrases.length });
      }
      overlap.sort((a, b) => b.score - a.score);
      overlap.splice(3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  const namesSource: 'g8' | 'unavailable' = Array.isArray(opts.knownNames) ? 'g8' : 'unavailable';
  const nameHits = namesSource === 'g8' ? scanKnownNames(inv.files, inv.contents, opts.knownNames!) : [];
  if (target === 'shared') {
    if (namesSource === 'unavailable') {
      lint.push({ code: 'skill_names_unavailable', level: 'error', message: 'Known person names could not be checked (names_source: unavailable); a shared skill must pass the G8 names check.' });
    } else if (nameHits.length > 0) {
      lint.push({ code: 'skill_names_detected', level: 'error', message: nameHits.length + ' known person name hit(s) found; replace real names with generic placeholders before sharing.' });
    }
  }
  const failed = lint.some(l => l.level === 'error') || secrets.length > 0 || (target === 'shared' && (namesSource === 'unavailable' || nameHits.length > 0));
  const weakRouting = (routing.own_phrases > 0 && routing.routed * 2 < routing.own_phrases) || (routing.examples > 0 && routing.examples_routed * 2 < routing.examples);
  const overlapping = overlap.some(o => o.score >= OVERLAP_ADVISORY || (o.stolen.length > 0 && o.stolen.length / Math.max(1, o.tested) >= STOLEN_SHARE_ADVISORY));
  const verdict: CheckResult['verdict'] = failed ? 'fail' : weakRouting || overlapping ? 'advisory' : 'pass';
  const inventory_sha256 = inventoryHash(inv.files);
  const privacy = { secrets, names: nameHits.length, names_source: namesSource, ...(nameHits.length ? { name_hits: nameHits } : {}) };
  const body = { schema_version: CHECK_SCHEMA_VERSION, verdict, name: base.name && NAME_RE.test(base.name) ? base.name : null, dir, target, harness, catalog: hd.catalog, ranker: 'words' as const, routing, overlap, overlap_mode: 'advisory' as const, privacy, lint, inventory: inv.files, inventory_sha256 };
  const result: CheckResult = { ...body, receipt_sha256: sha256(JSON.stringify(body)) };
  return { result, contents: inv.contents };
}

/** Writes the receipt beside the draft (a dot file: harnesses and the resolver skip it, and activate never copies it). */
export function writeCheckReceipt(r: CheckResult): void {
  const tmpFile = join(r.dir, CHECK_RECEIPT_FILE + '.tmp-' + randomBytes(4).toString('hex'));
  writeFileSync(tmpFile, JSON.stringify(r) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmpFile, join(r.dir, CHECK_RECEIPT_FILE));
}

