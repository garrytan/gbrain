#!/usr/bin/env bun
/**
 * Generate internal/docs/designs/rust-engine/status.md: how much of the BrainEngine contract the Rust engine serves.
 *
 * Computed from the tree: the member table (src/core/rust-engine/members.ts), the store members
 * (src/core/rust-engine/store-members/) and the capabilities the engine reports (store-capabilities.ts).
 * Hand-kept: internal/docs/designs/rust-engine/status-inputs.json (parts landed, latest gate file, must-fix items,
 * open review findings, and which members to watch).
 *
 *   bun run build:rust-engine-status          write the page
 *   bun run build:rust-engine-status --check  exit 1 when the committed page is stale
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE_CAPABILITIES } from '../src/core/engine-capabilities.ts';
import { RustEngine } from '../src/core/rust-engine.ts';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { OWNER_IPC_ROUTES } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import { servedCapabilities } from '../src/core/rust-engine/store-capabilities.ts';
import { shownLine } from './lib/check-shown.ts';

export interface StatusInputs {
  schema_version: 1;
  as_of: string;
  watched: Array<{ member?: string; capability?: string; blocks: string }>;
  parts: Array<{ part: string; title: string; pr: number; state: string; date: string | null; commit: string | null }>;
  latest_gate: { repo: string; path: string; status: string; build: string; generated_at: string; verdicts: string; headline: string };
  must_fix: Array<{ item: string; source: string; gate: string; state: string }>;
  open_findings: Array<{ source: string; summary: string; count: number }>;
}

export interface EngineFacts {
  /** member name -> 'implemented' or its capability class */
  members: Readonly<Record<string, string>>;
  storeMembers: ReadonlySet<string>;
  /** `implemented` members the engine leaves undefined (optional BrainEngine members), so callers take their fallback */
  undefinedOnEngine: ReadonlySet<string>;
  /** members a second process on the owner socket refuses (owner-ipc route `refuse`), even where the owner leaves them undefined */
  ownerSocketRefuses: ReadonlySet<string>;
  reported: ReadonlySet<string>;
  allCapabilities: readonly string[];
}

const cell = (s: string) => s.replace(/\\/g, '\\\\').replace(/\s*[\r\n]+\s*/g, ' ').replace(/\|/g, '\\|');

function pct(n: number, d: number): string {
  return d === 0 ? '0.0%' : `${((100 * n) / d).toFixed(1)}%`;
}

export function validateInputs(raw: unknown): StatusInputs {
  const v = raw as Partial<StatusInputs> | null;
  const fail = (m: string): never => { throw new Error(`status-inputs.json: ${m}`); };
  if (!v || typeof v !== 'object') fail('not an object');
  if (v!.schema_version !== 1) fail('schema_version must be 1');
  if (typeof v!.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v!.as_of)) fail('as_of must be YYYY-MM-DD');
  for (const key of ['watched', 'parts', 'must_fix', 'open_findings'] as const) {
    if (!Array.isArray(v![key])) fail(`${key} must be a list`);
  }
  const text = (x: unknown): boolean => typeof x === 'string' && x.trim() !== '';
  for (const w of v!.watched!) {
    if (!w.member === !w.capability) fail('each watched entry names exactly one of member or capability');
    if (!text(w.blocks)) fail('each watched entry needs blocks');
  }
  for (const p of v!.parts!) {
    if (!text(p.part) || !text(p.title) || !text(p.state)) fail('each part needs a part, a title and a state');
    if (!Number.isInteger(p.pr) || p.pr <= 0) fail(`part ${p.part} needs a PR number`);
  }
  for (const m of v!.must_fix!) {
    if (!text(m.item) || !text(m.gate) || !text(m.state)) fail('each must_fix item needs an item, a gate and a state');
    if (!text(m.source)) fail(`must_fix "${m.item}" needs a source`);
  }
  for (const f of v!.open_findings!) {
    if (!text(f.source) || !text(f.summary) || !Number.isInteger(f.count) || f.count < 0) fail('each open finding needs a source, a summary and a count of 0 or more');
  }
  const g = v!.latest_gate as Record<string, unknown> | undefined;
  if (!g || typeof g !== 'object') fail('latest_gate must be an object');
  for (const key of ['repo', 'path', 'status', 'build', 'generated_at', 'verdicts', 'headline'] as const) {
    if (!text(g![key])) fail(`latest_gate needs a non-empty ${key}`);
  }
  return v as StatusInputs;
}

export function renderStatus(facts: EngineFacts, inputs: StatusInputs): string {
  const entries = Object.entries(facts.members);
  const undefinedMembers = entries.filter(([m, c]) => c === 'implemented' && facts.undefinedOnEngine.has(m)).map(([m]) => m).sort();
  const implemented = entries.filter(([m, c]) => c === 'implemented' && !facts.undefinedOnEngine.has(m)).length;
  const stored = entries.filter(([m, c]) => c !== 'implemented' && facts.storeMembers.has(m)).length;
  const served = implemented + stored;
  const total = entries.length;
  const refused = total - served - undefinedMembers.length;

  const byCap = new Map<string, { total: number; served: number }>();
  for (const [m, c] of entries) {
    if (c === 'implemented') continue;
    const row = byCap.get(c) ?? { total: 0, served: 0 };
    row.total++;
    if (facts.storeMembers.has(m)) row.served++;
    byCap.set(c, row);
  }
  const reported = [...facts.reported].sort();
  const notInTable = facts.allCapabilities.filter((c) => !byCap.has(c)).sort();

  const out: string[] = [];
  out.push('# Rust engine: status');
  out.push('');
  out.push('<!-- Generated by scripts/build-rust-engine-status.ts. Do not edit by hand. -->');
  out.push('');
  out.push('Generated page. Run `bun run build:rust-engine-status` after changing `src/core/rust-engine/` or');
  out.push('[status-inputs.json](status-inputs.json); `bun run verify` warns when this page is stale. Why the port');
  out.push('exists and when it stops: [thesis.md](thesis.md).');
  out.push('');
  out.push(`Hand-kept rows (parts, gate, must-fix, findings) are as of ${inputs.as_of}. The member counts come from the tree this page was generated from.`);
  out.push('');
  out.push('## BrainEngine members served');
  out.push('');
  const socketRefused = undefinedMembers.filter((m) => facts.ownerSocketRefuses.has(m));
  const undefinedLine = undefinedMembers.length
    ? ` ${undefinedMembers.length} optional ${undefinedMembers.length === 1 ? 'member is' : 'members are'} left undefined on purpose, so callers in the owner process take their own fallback: ${undefinedMembers.map((m) => `\`${m}\``).join(', ')}.`
      + (socketRefused.length ? ` A second process that reaches the brain over the owner socket refuses ${socketRefused.map((m) => `\`${m}\``).join(', ')} instead, so the fallback does not run there.` : '')
    : '';
  out.push(`**${served} of ${total} members (${pct(served, total)})** run on the Rust engine: ${implemented} lifecycle members the engine class handles itself and ${stored} served by the store. ${refused} refuse with \`engine_capability_missing\`.${undefinedLine}`);
  out.push('');
  out.push('Served is not the same as usable: one refusing member, or one refused option of a served member, stops the whole command. The watched rows below sit on user command paths; a "no" there stops that command.');
  out.push('');
  out.push('| Capability | Served | Total | Reported |');
  out.push('|---|---:|---:|---|');
  for (const [c, r] of [...byCap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out.push(`| ${c} | ${r.served} | ${r.total} | ${facts.reported.has(c) ? 'yes' : 'no'} |`);
  }
  out.push('');
  out.push(`Capabilities the engine reports (${reported.length}): ${reported.length ? reported.map((c) => `\`${c}\``).join(', ') : 'none'}.`);
  out.push('');
  out.push(`Capabilities with no member in the table, so never reported: ${notInTable.length ? notInTable.map((c) => `\`${c}\``).join(', ') : 'none'}.`);
  out.push('');
  out.push('## Watched members');
  out.push('');
  out.push('| Member or capability | Class | Served | What it blocks |');
  out.push('|---|---|---|---|');
  for (const w of inputs.watched) {
    if (w.member) {
      const cls = facts.members[w.member];
      const served = cls === undefined ? 'unknown'
        : cls === 'implemented' ? (facts.undefinedOnEngine.has(w.member) ? 'undefined' : 'yes')
        : facts.storeMembers.has(w.member) ? 'yes' : 'no';
      out.push(`| \`${w.member}\` | ${cls ?? 'not in table'} | ${served} | ${cell(w.blocks)} |`);
    } else {
      const served = !facts.allCapabilities.includes(w.capability!) ? 'unknown' : facts.reported.has(w.capability!) ? 'yes' : 'no';
      out.push(`| capability \`${w.capability}\` | - | ${served} | ${cell(w.blocks)} |`);
    }
  }
  out.push('');
  out.push('## Parts landed');
  out.push('');
  out.push('| Part | Pull request | State | Date | What |');
  out.push('|---|---|---|---|---|');
  for (const p of inputs.parts) {
    const state = p.commit ? `${p.state} (${p.commit})` : p.state;
    out.push(`| ${cell(p.part)} | #${p.pr} | ${cell(state)} | ${cell(p.date ?? '-')} | ${cell(p.title)} |`);
  }
  out.push('');
  out.push('## Latest eval gate file');
  out.push('');
  const g = inputs.latest_gate;
  out.push(`- File: \`${g.repo}\` \`${g.path}\` (${g.status}, generated ${g.generated_at}, build ${g.build})`);
  out.push(`- Verdicts: ${g.verdicts}`);
  out.push(`- Headline: ${g.headline}`);
  out.push('');
  out.push('## Open must-fix items');
  out.push('');
  if (inputs.must_fix.length === 0) out.push('None recorded.');
  else {
    out.push('| Item | Source | Must be fixed | State |');
    out.push('|---|---|---|---|');
    for (const m of inputs.must_fix) out.push(`| ${cell(m.item)} | ${cell(m.source)} | ${cell(m.gate)} | ${cell(m.state)} |`);
  }
  out.push('');
  out.push('## Open review findings');
  out.push('');
  if (inputs.open_findings.length === 0) out.push('None recorded.');
  else {
    out.push('| Source | Open | Summary |');
    out.push('|---|---:|---|');
    for (const f of inputs.open_findings) out.push(`| ${cell(f.source)} | ${f.count} | ${cell(f.summary)} |`);
  }
  out.push('');
  return out.join('\n');
}

/** `implemented` members the RustEngine class body sets as instance fields, not prototype methods. */
const INSTANCE_FIELDS: ReadonlySet<string> = new Set(['kind', 'capabilities']);

/** BrainEngine members declared optional (`name?`) in src/core/engine.ts that RustEngine may leave undefined. */
export const OPTIONAL_ENGINE_MEMBERS: ReadonlySet<string> = new Set(['holdSchemaMigrationLock']);

/**
 * `implemented` members with nothing on RustEngine.prototype and no instance field: optional members it leaves
 * undefined. Throws when one is not in OPTIONAL_ENGINE_MEMBERS, so a missing required method fails the build.
 */
export function undefinedImplementedMembers(proto: object = RustEngine.prototype): Set<string> {
  const missing = Object.entries(RUST_ENGINE_MEMBERS as Record<string, string>)
    .filter(([m, c]) => c === 'implemented' && !INSTANCE_FIELDS.has(m) && typeof (proto as Record<string, unknown>)[m] !== 'function')
    .map(([m]) => m);
  const required = missing.filter((m) => !OPTIONAL_ENGINE_MEMBERS.has(m));
  if (required.length) throw new Error(`RustEngine lacks required BrainEngine member(s): ${required.join(', ')}`);
  return new Set(missing);
}

export function currentFacts(): EngineFacts {
  return {
    members: RUST_ENGINE_MEMBERS as Readonly<Record<string, string>>,
    storeMembers: new Set(Object.keys(STORE_MEMBERS)),
    undefinedOnEngine: undefinedImplementedMembers(),
    ownerSocketRefuses: new Set(Object.entries(OWNER_IPC_ROUTES).filter(([, r]) => r === 'refuse').map(([m]) => m)),
    reported: servedCapabilities() as ReadonlySet<string>,
    allCapabilities: ENGINE_CAPABILITIES,
  };
}

if (import.meta.main) {
  const dir = join(import.meta.dir, '..', 'internal', 'docs', 'designs', 'rust-engine');
  const page = join(dir, 'status.md');
  const inputs = validateInputs(JSON.parse(readFileSync(join(dir, 'status-inputs.json'), 'utf8')));
  const fresh = renderStatus(currentFacts(), inputs);
  if (process.argv.includes('--check')) {
    let current = '';
    try { current = readFileSync(page, 'utf8'); } catch { /* missing */ }
    if (current !== fresh) {
      console.error('internal/docs/designs/rust-engine/status.md is stale. Run: bun run build:rust-engine-status');
      if (current) console.error(shownLine('bun run build:rust-engine-status'));
      process.exit(1);
    }
    console.log('rust-engine status.md: up to date');
  } else {
    writeFileSync(page, fresh);
    console.log(`wrote ${page}`);
  }
}
