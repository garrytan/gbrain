/**
 * Fact fingerprint checks (shadow follow, plan PR 1). The follower compares the primary's `gbrain_fact_fingerprint*` with the
 * Rust store's for every `facts` row it applies. A probe (follower start, each full reconcile pass) also reads the primary's
 * `lower()` and `[[:space:]]` answer for every code point against the validated seed fold, then compares the full SQL
 * corpus with the actual store. A SQL/store hash mismatch always fails, including on an otherwise empty brain.
 */
import { digestQuery } from '../core/persistence/graduation-digest.ts';
import fingerprintFixture from '../../rust/crates/gbrain-store/tests/fixtures/fact_fingerprints.json' with { type: 'json' };
import type { BrainEngine } from '../core/engine.ts';
import type { FactFingerprints } from '../core/rust-engine/store.ts';
import { foldReference, probeSeedFingerprintContext } from './seed-fingerprint-context.ts';
import { FOLD_TABLE_SQL } from '../core/engine-sql/seed-fingerprint.ts';
import { NOT_RUN_PROBE, type ProbeRecord } from './follow-status.ts';

const BASE_CORPUS: readonly string[] = [
  'Alpha\u0085Beta.', 'Alpha\u1680Beta.', '\u24B6lpha Beta.',
  'Hello, World.', 'hello, world.', '  Hello,   World.  ', 'C++', '.NET', '3.5', 'Version 3.5 shipped.', 'He said: "stop!"',
  'tab\tseparated\tvalues', 'new\nline\r\nbreaks', 'non\u00a0breaking\u00a0space', 'ÉCOLE Ünïcode İstanbul', 'straße STRASSE', 'ΣΊΣΥΦΟΣ',
  'emoji \u{1F600} claim', 'a.b.c', '...', '', ' ', 'Mixed CASE and punctuation; semi-colons, commas!',
];

// Use the same complete sample for the SQL and actual-store comparison.
let seededRows = 0;
const FINGERPRINT_SAMPLE = fingerprintFixture.rows.filter(r => !r.name.startsWith('seeded ') || seededRows++ % 6 === 0);
export const PROBE_CORPUS: readonly string[] = [...BASE_CORPUS, ...FINGERPRINT_SAMPLE.map(r => {
  const row = r as { text?: string; rep?: [string, number, string] };
  return row.rep ? row.rep[0].repeat(row.rep[1]) + row.rep[2] : row.text ?? '';
})];

export type FingerprintPair = [string, string];

/** How many of `rust`'s pairs differ from `sql`'s (a missing pair counts as a mismatch). */
export function countFingerprintMismatches(sql: readonly FingerprintPair[], rust: readonly FactFingerprints[]): number {
  let bad = 0;
  for (let i = 0; i < sql.length; i++) {
    if (rust[i]?.fingerprint !== sql[i]![0] || rust[i]?.fingerprint_v1 !== sql[i]![1]) bad++;
  }
  return bad;
}

/** Whether the primary has the fingerprint functions (an older schema does not). */
export async function hasFingerprintFunctions(engine: BrainEngine): Promise<boolean> {
  const rows = await engine.executeRaw<{ n: string }>(
    `SELECT count(*)::text AS n FROM pg_proc WHERE proname IN ('gbrain_fact_fingerprint', 'gbrain_fact_fingerprint_v1')`);
  return Number(rows[0]?.n ?? 0) >= 2;
}

/** What the probe adds to the record: the host's locale and what its per-code-point answers differ in. */
/** The primary's `gbrain_fact_fingerprint` and `_v1` of each text, in order (the probe's fixture check and the reconcile pass's repaired facts). */
export async function sqlFingerprints(engine: BrainEngine, texts: readonly string[]): Promise<FingerprintPair[]> {
  const rows = await engine.executeRaw<{ a: string; b: string }>(
    `/* shadow-follow read */ SELECT gbrain_fact_fingerprint(u.t) AS a, gbrain_fact_fingerprint_v1(u.t) AS b
       FROM jsonb_array_elements_text($1::text::jsonb) WITH ORDINALITY AS u(t, ord) ORDER BY u.ord`, [JSON.stringify(texts)]);
  return rows.map((r) => [r.a, r.b]);
}

export type ProbeMeta = Omit<ProbeRecord, 'state' | 'checked_at' | 'mismatches'>;
/** A code point the primary's `lower()` changes or `[[:space:]]` matches: `l` = ascii(lower), `n` its length (-1: the sigma rule). */
export interface CharRow { cp: number; l: number; n: number; sp: boolean }
/** One `FOLD_TABLE_SQL` row as numbers (drivers return them as numbers or strings). */
export const charRow = (r: Record<string, unknown>): CharRow => ({ cp: Number(r.cp), l: Number(r.l), n: Number(r.n), sp: r.sp === true });
export interface Fixture { lower: Array<[number, number]>; space: number[]; rows: Array<{ name: string; text?: string; rep?: [string, number, string]; fingerprint: string; fingerprint_v1: string }> }

const hex = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

/** Code points where the primary differs from PGLite (the fixture), ascending. */
export function differingCodePoints(rows: readonly CharRow[], ref: Pick<Fixture, 'lower' | 'space'>): number[] {
  const lower = new Map(ref.lower);
  const space = new Set(ref.space);
  const seen = new Set<number>();
  const out = new Set<number>();
  for (const r of rows) {
    seen.add(r.cp);
    if (r.n !== 1 || r.l !== (lower.get(r.cp) ?? r.cp) || r.sp !== space.has(r.cp)) out.add(r.cp);
  }
  for (const cp of [...lower.keys(), ...space]) if (!seen.has(cp)) out.add(cp); // the reference changes it, the primary does not
  return [...out].sort((a, b) => a - b);
}

/**
 * Fails when a stored fact is affected, or a purge tombstone exists while code points differ (the tombstone keeps only the
 * claim's hash, so a purged claim that holds a differing code point could be saved again after a swap); a mismatch no
 * differing code point explains fails too.
 */
function probeState(mismatches: number, m: ProbeMeta): 'pass' | 'fail' {
  if (mismatches > 0) return 'fail';
  if (m.differing_code_points_total > 0) return m.facts_with_differing_code_points > 0 || (m.fact_purges_unverifiable ?? 0) > 0 ? 'fail' : 'pass';
  return mismatches + m.corpus_mismatches > 0 ? 'fail' : 'pass';
}

/** The probe corpus as the primary's SQL evaluates it, plus its locale and code-point answers. */
export async function probeOnPrimary(engine: BrainEngine): Promise<{ sql: FingerprintPair[] } & ProbeMeta & { server_version: string | null }> {
  const ref = fingerprintFixture as unknown as Fixture;
  const rows = await engine.executeRaw<{ a: string; b: string }>(
    `/* shadow-follow read */ SELECT gbrain_fact_fingerprint(s) AS a, gbrain_fact_fingerprint_v1(s) AS b
       FROM unnest($1::text[]) WITH ORDINALITY AS u(s, n) ORDER BY n`, [[...PROBE_CORPUS]]);
  // lower() and [[:space:]] for every scalar value in one pass; the last arm is the word-final sigma rule.
  const chars = (await engine.executeRaw<Record<string, unknown>>(
    `/* shadow-follow read */ ${FOLD_TABLE_SQL}`)).map(charRow);
  // The reference is the validated fold this source seeds, not PGLite's native table.
  // The follower compares discriminating corpus hashes with its actual store before accepting this evidence.
  const context = await probeSeedFingerprintContext(digestQuery(engine)).catch(error => {
    if ((error as { code?: string }).code !== 'shadow_seed_fingerprint_context') throw error;
    return null; // An unsupported primary keeps the conservative native probe, never empty success.
  });
  const differing = differingCodePoints(chars, context ? await foldReference(context) : ref);
  const sample = FINGERPRINT_SAMPLE;
  const got = rows.slice(BASE_CORPUS.length).map(r => [r.a, r.b]);
  // Native fixture hashes are diagnostic only for en-US; the child checks every pair against the actual seeded store.
  const wrong = context === 'en-us-v1' ? [] : sample.filter((r, i) => got[i]?.[0] !== r.fingerprint || got[i]?.[1] !== r.fingerprint_v1).map((r) => r.name);
  // Counts only, never text: stored facts holding a differing code point (translate drops the listed characters), and purge
  // tombstones, which keep a claim hash the primary computed while the claim itself is gone, so no code point can be checked.
  const counts = differing.length === 0 ? [] : await engine.executeRaw<{ n: number | string; p: number | string }>(
    `/* shadow-follow read */ SELECT (SELECT count(*)::int FROM facts WHERE fact <> translate(fact, $1, '')) AS n,
            (SELECT count(*)::int FROM fact_purges) AS p`, [String.fromCodePoint(...differing)]);
  const meta = await engine.executeRaw<{ v: string; c: string | null; t: string | null; p: string | null; l: string | null }>(
    `SELECT current_setting('server_version') AS v, d.datcollate AS c, d.datctype AS t, to_jsonb(d) ->> 'datlocprovider' AS p,
            COALESCE(to_jsonb(d) ->> 'datlocale', to_jsonb(d) ->> 'daticulocale') AS l
       FROM pg_database d WHERE d.datname = current_database()`).catch(() => []);
  return {
    sql: rows.map((r) => [r.a, r.b] as FingerprintPair), server_version: meta[0]?.v ?? null, collation: meta[0]?.c ?? null,
    ctype: meta[0]?.t ?? null, locale_provider: meta[0]?.p ?? null, locale: meta[0]?.l ?? null,
    differing_code_points: differing.slice(0, 50).map(hex), differing_code_points_total: differing.length,
    corpus_mismatches: wrong.length, corpus_mismatch_rows: wrong.slice(0, 5), facts_with_differing_code_points: Number(counts[0]?.n ?? 0),
    fact_purges_unverifiable: Number(counts[0]?.p ?? 0),
  };
}

/** The probe record for the primary's answers against the store's. */
export function probeRecord(sql: readonly FingerprintPair[], rust: readonly FactFingerprints[], meta: Partial<ProbeMeta>, at: Date): ProbeRecord {
  const mismatches = sql.length === PROBE_CORPUS.length ? countFingerprintMismatches(sql, rust) : PROBE_CORPUS.length;
  const record = { ...NOT_RUN_PROBE, ...meta, checked_at: at.toISOString(), mismatches };
  return { ...record, state: probeState(mismatches, record) };
}
