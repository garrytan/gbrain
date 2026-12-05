/**
 * Machine-readable manifest builder and validator for bitter-lesson-memory (Plan v5).
 *
 * One single source of truth (manifest.json) binds worlds, questions, strata, arms,
 * readers, writers, splits, and exact confirmatory contrast weights so prose, counts,
 * and runner invocations can never disagree.
 *
 * Public repo hygiene (R79): manifest.json carries ZERO dollar totals, budgets, or caps.
 */
import { createHash } from 'node:crypto';
import { gbrainPin as resolveCurrentGbrainPin } from '../gbrain-version.ts';
import { bareModelId, suspendedModelProblem } from '../model-defaults.ts';
import { PATTERNS as NAME_GUARD_PATTERNS } from '../name-guard.ts';
import { auditWorldCorpus } from '../../generators/bitter-lesson-memory-gen.ts';
import {
  BLM_ALL_ARMS,
  BLM_C5A_STRATA,
  BLM_QUESTIONS_PER_WORLD,
  BLM_SOURCE_POST_URL,
  BLM_STRATA,
  BLM_STRATUM_COUNTS,
  type BlmArmId,
  type BlmSplit,
  type BlmStratum,
  type BlmWorld,
} from './types.ts';

export const BLM_PRIMARY_READERS = [
  'anthropic:claude-opus-5-5',
  'openai:gpt-6.2-sol',
  'gemini:gemini-4-neon',
  'particle:particle-1',
] as const;

/** Addendum 1b: the upper-reference baseline-full-context arm runs on these pre-designated sealed worlds only. */
export const BLM_FULL_CONTEXT_WORLDS = ['blm-w01', 'blm-w02', 'blm-w03', 'blm-w13', 'blm-w14', 'blm-w15'] as const;

/** C4 6 + 6 writer split: on these worlds each C4 tier reader reads an L1 it wrote itself (L1-self); blm-w01..06 keep the Opus L1 (L1-distilled). */
export const BLM_C4_L1_SELF_WORLDS = ['blm-w07', 'blm-w08', 'blm-w09', 'blm-w10', 'blm-w11', 'blm-w12'] as const;

export const BLM_PRIMARY_JUDGES = [
  'openai:gpt-6.2-astra',
  'gemini:gemini-4-neon',
] as const;

export const BLM_C4_READERS_DEFAULT = [
  'openai:gpt-6-luna',
  'openai:gpt-6.1-terra',
  'openai:gpt-6.2-sol',
  'anthropic:claude-haiku-5-5',
  'anthropic:claude-opus-5-5',
  'particle:particle-1',
] as const;

export const BLM_C4_READERS_WITH_SONNET = [
  'openai:gpt-6-luna',
  'openai:gpt-6.1-terra',
  'openai:gpt-6.2-sol',
  'anthropic:claude-haiku-5-5',
  'anthropic:claude-sonnet-5-5',
  'anthropic:claude-opus-5-5',
  'particle:particle-1',
] as const;

export const SUSPENDED_OR_FORBIDDEN_MODELS = [
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-5.4-mini',
] as const;

export interface BlmModelRoleEntry {
  model: string;
  role: 'reader-primary' | 'reader-c4' | 'writer-l1' | 'system-internal' | 'judge-primary' | 'judge-referee' | 'corpus-renderer';
  notes: string;
}

export interface BlmContrastSpec {
  id: 'C1' | 'C2a' | 'C2b' | 'C2_interaction' | 'C3' | 'C5a' | 'C5b' | 'C5c' | 'C4';
  family: 'primary_holm' | 'secondary_c4' | 'descriptive_track_b';
  arm_a: BlmArmId;
  arm_b: BlmArmId;
  strata: BlmStratum[];
  /** Exact weight per stratum (for C5a: exact 1/6 per stratum across S1, S2, S3, S4, S6, S8). */
  stratum_weights: Record<string, number>;
  cluster_unit: 'world';
  world_count: number;
  questions_per_world: number;
  description: string;
}

export interface BlmManifestCell {
  cell_id: string;
  split: BlmSplit;
  world_id: string;
  arm: BlmArmId;
  reader: string;
  writer: string | null;
  l1_budget_pct: 2 | 5 | 10 | null;
  strata: BlmStratum[];
  question_weights: Record<string, number>;
  particle_isolated_window: boolean;
}

export interface BlmManifest {
  schema_version: 'blm-manifest/v5';
  category: 'bitter-lesson-memory';
  source_post_url: string;
  gbrain_pin: string;
  sealed_world_count: 24 | 36;
  dev_world_count: number;
  questions_per_world: number;
  stratum_counts: Record<BlmStratum, number>;
  worlds: Array<{
    world_id: string;
    split: BlmSplit;
    session_count: number;
    question_count: number;
    world_sha256: string | null;
  }>;
  models: BlmModelRoleEntry[];
  contrasts: BlmContrastSpec[];
  cells: BlmManifestCell[];
  manifest_sha256: string;
}

export interface BuildManifestOptions {
  sealedWorlds?: 24 | 36;
  devWorlds?: number;
  includeSonnetInC4?: boolean;
  gbrainPin?: string;
  worlds?: readonly BlmWorld[];
}

export function modelFamilyOf(model: string): string {
  const lower = model.toLowerCase();
  if (lower.startsWith('anthropic:') || lower.includes('claude')) return 'anthropic';
  if (lower.startsWith('openai:') || lower.includes('gpt-')) return 'openai';
  if (lower.startsWith('google:') || lower.startsWith('gemini:') || lower.includes('gemini')) return 'google';
  if (lower.startsWith('particle:') || lower.includes('particle-')) return 'particle';
  if (lower.startsWith('xai:') || lower.includes('grok')) return 'xai';
  if (lower.startsWith('deepseek:') || lower.includes('deepseek')) return 'deepseek';
  return lower.split(':')[0] ?? 'unknown';
}

export function isSuspendedModel(model: string): boolean {
  if (suspendedModelProblem(model) !== null) return true;
  const bare = bareModelId(model);
  return SUSPENDED_OR_FORBIDDEN_MODELS.some(s => bare === s || bare.startsWith(`${s}-`));
}

export function isSmokeOnlyModel(model: string): boolean {
  return /^claude-fable-/.test(bareModelId(model));
}

/**
 * Builds the Plan v5 machine-readable manifest for G = 24 (A1) or G = 36 (A2) worlds.
 * Contains ZERO dollar totals, caps, or budgets (R79).
 */
export function buildBlmManifest(opts: BuildManifestOptions = {}): BlmManifest {
  const G: 24 | 36 = opts.sealedWorlds ?? 24;
  const devCount = opts.devWorlds ?? 3;
  const gbrainPin = opts.gbrainPin ?? resolveCurrentGbrainPin();
  const c4Readers = opts.includeSonnetInC4 ? BLM_C4_READERS_WITH_SONNET : BLM_C4_READERS_DEFAULT;

  const worldById = new Map((opts.worlds ?? []).map(w => [w.world_id, w]));
  const worlds: BlmManifest['worlds'] = [];
  for (let i = 1; i <= devCount; i++) {
    const id = `blm-dev${String(i).padStart(2, '0')}`;
    const w = worldById.get(id);
    worlds.push({
      world_id: id,
      split: 'dev',
      session_count: w?.sessions.length ?? 300,
      question_count: w?.questions.length ?? BLM_QUESTIONS_PER_WORLD,
      world_sha256: w?.world_sha256 ?? null,
    });
  }
  for (let i = 1; i <= G; i++) {
    const id = `blm-w${String(i).padStart(2, '0')}`;
    const w = worldById.get(id);
    worlds.push({
      world_id: id,
      split: 'sealed',
      session_count: w?.sessions.length ?? 300,
      question_count: w?.questions.length ?? BLM_QUESTIONS_PER_WORLD,
      world_sha256: w?.world_sha256 ?? null,
    });
  }

  const models: BlmModelRoleEntry[] = [
    ...BLM_PRIMARY_READERS.map(m => ({ model: m, role: 'reader-primary' as const, notes: 'Primary frontier or low-cost reader on all sealed worlds' })),
    ...c4Readers
      .filter(m => !(BLM_PRIMARY_READERS as readonly string[]).includes(m))
      .map(m => ({ model: m, role: 'reader-c4' as const, notes: 'Capability-tier reader for C4 intelligence scaling (G=12)' })),
    { model: 'anthropic:claude-opus-5-5', role: 'writer-l1', notes: 'Primary Track A L1 writer and L1-distilled source for C4' },
    ...c4Readers
      .filter(m => !(BLM_PRIMARY_READERS as readonly string[]).includes(m))
      .map(m => ({ model: m, role: 'writer-l1' as const, notes: 'L1-self writer for its own C4 L1+L2-full cells on blm-w07..12' })),
    { model: 'anthropic:claude-haiku-5-5', role: 'system-internal', notes: 'Shipped gbrain F6 conversation fact extraction default pinned in BLM_F6_POSTURE' },
    { model: 'gemini:gemini-4-neon', role: 'judge-primary', notes: 'Cross-family prose paraphrase judge for OpenAI reader rows only' },
    { model: 'openai:gpt-6.2-astra', role: 'judge-primary', notes: 'Cross-family prose paraphrase judge for Anthropic, Google, and Particle rows' },
    { model: 'xai:grok-4.7', role: 'judge-referee', notes: 'Independent 4th-family common-set cross-referee' },
    { model: 'xai:grok-4.7', role: 'corpus-renderer', notes: 'Disjoint 4th-family offline corpus renderer and S8 unanticipated query author' },
  ];

  const equalWeights = (strata: readonly BlmStratum[]): Record<string, number> =>
    Object.fromEntries(strata.map(s => [s, 1 / strata.length]));

  const contrasts: BlmContrastSpec[] = [
    {
      id: 'C1',
      family: 'primary_holm',
      arm_a: 'L2-sql',
      arm_b: 'L2-hybrid',
      strata: ['S2'],
      stratum_weights: { S2: 1 },
      cluster_unit: 'world',
      world_count: G,
      questions_per_world: 8,
      description: 'Does adding vector search over raw logs beat pure SQL + exact keyword search on paraphrased needles?',
    },
    {
      id: 'C2a',
      family: 'primary_holm',
      arm_a: 'L2-hybrid',
      arm_b: 'L1+L2-full',
      strata: ['S3', 'S4'],
      stratum_weights: equalWeights(['S3', 'S4']),
      cluster_unit: 'world',
      world_count: G,
      questions_per_world: 8,
      description: 'Does a pre-built entity and dated-claim index beat hybrid raw-log search on cross-channel aliases and quiet later changes?',
    },
    {
      id: 'C2b',
      family: 'primary_holm',
      arm_a: 'L2-hybrid',
      arm_b: 'L1+L2-full',
      strata: ['S8'],
      stratum_weights: { S8: 1 },
      cluster_unit: 'world',
      world_count: G,
      questions_per_world: 6,
      description: 'Does the same pre-built index help, tie, or hurt on unanticipated questions written without seeing the index schema?',
    },
    {
      id: 'C2_interaction',
      family: 'descriptive_track_b',
      arm_a: 'L2-hybrid',
      arm_b: 'L1+L2-full',
      strata: ['S3', 'S4', 'S8'],
      stratum_weights: { S3: 0.5, S4: 0.5, S8: -1 },
      cluster_unit: 'world',
      world_count: G,
      questions_per_world: 14,
      description: 'Within-world gap between anticipated gains (C2a) and unanticipated effects (C2b).',
    },
    {
      id: 'C3',
      family: 'primary_holm',
      arm_a: 'L1-no-L2',
      arm_b: 'L1+L2-pointers',
      strata: ['S1'],
      stratum_weights: { S1: 1 },
      cluster_unit: 'world',
      world_count: G,
      questions_per_world: 6,
      description: 'How much verbatim detail is recovered simply by adding raw-log pointers to a compressed summary store?',
    },
    {
      id: 'C5a',
      family: 'primary_holm',
      arm_a: 'gbrain-raw',
      arm_b: 'gbrain-f6',
      strata: [...BLM_C5A_STRATA],
      stratum_weights: equalWeights(BLM_C5A_STRATA),
      cluster_unit: 'world',
      world_count: G,
      questions_per_world: 32,
      description: 'Does shipped gbrain with conversation fact extraction beat shipped gbrain without it on equal-weighted strata (1/6 each)?',
    },
    {
      id: 'C5b',
      family: 'descriptive_track_b',
      arm_a: 'L2-hybrid',
      arm_b: 'gbrain-f6',
      strata: [...BLM_C5A_STRATA],
      stratum_weights: equalWeights(BLM_C5A_STRATA),
      cluster_unit: 'world',
      world_count: G,
      questions_per_world: 32,
      description: 'Shipped gbrain with F6 facts compared against retrieval-matched hybrid raw-log search.',
    },
    {
      id: 'C5c',
      family: 'descriptive_track_b',
      arm_a: 'L2-sql',
      arm_b: 'gbrain-f6',
      strata: [...BLM_C5A_STRATA],
      stratum_weights: equalWeights(BLM_C5A_STRATA),
      cluster_unit: 'world',
      world_count: G,
      questions_per_world: 32,
      description: 'Shipped gbrain with F6 facts compared descriptively against SQL + exact keyword raw-log search.',
    },
    {
      id: 'C4',
      family: 'secondary_c4',
      arm_a: 'L2-sql',
      arm_b: 'L1+L2-full',
      strata: ['S2', 'S3', 'S4', 'S8'],
      stratum_weights: equalWeights(['S2', 'S3', 'S4', 'S8']),
      cluster_unit: 'world',
      world_count: 12,
      questions_per_world: 22,
      description: 'Intelligence scaling ladder separating reader intelligence from writer intelligence (L1-self vs L1-distilled).',
    },
  ];

  // Expand sealed cells cleanly: world x arm x reader with exact per-stratum question weights.
  const cells: BlmManifestCell[] = [];
  const sealedIds = worlds.filter(w => w.split === 'sealed').map(w => w.world_id);
  const coreTrackAArms: readonly BlmArmId[] = ['baseline-none', 'baseline-full-context', 'L2-sql', 'L2-hybrid', 'L1-no-L2', 'L1+L2-pointers', 'L1+L2-full'];
  const c5aQuestionWeights = Object.fromEntries(
    BLM_C5A_STRATA.map(s => [s, (1 / BLM_C5A_STRATA.length) / BLM_STRATUM_COUNTS[s]]),
  );
  const c4WorldIds = sealedIds.slice(0, 12);
  const c4OnlyReaders = c4Readers.filter(r => !(BLM_PRIMARY_READERS as readonly string[]).includes(r));

  for (const wid of sealedIds) {
    for (const reader of BLM_PRIMARY_READERS) {
      const isParticle = reader.startsWith('particle:');
      for (const arm of coreTrackAArms) {
        if (arm === 'baseline-full-context' && !(BLM_FULL_CONTEXT_WORLDS as readonly string[]).includes(wid)) continue;
        const usesL1 = arm.startsWith('L1');
        cells.push({
          cell_id: `${wid}.${arm}.${reader.replace(':', '_')}`,
          split: 'sealed',
          world_id: wid,
          arm,
          reader,
          writer: usesL1 ? 'anthropic:claude-opus-5-5' : null,
          l1_budget_pct: usesL1 ? 5 : null,
          strata: [...BLM_STRATA],
          question_weights: Object.fromEntries(BLM_STRATA.map(s => [s, 1 / BLM_QUESTIONS_PER_WORLD])),
          particle_isolated_window: isParticle,
        });
      }
      for (const arm of ['gbrain-raw', 'gbrain-f6'] as const) {
        cells.push({
          cell_id: `${wid}.${arm}.${reader.replace(':', '_')}`,
          split: 'sealed',
          world_id: wid,
          arm,
          reader,
          writer: arm === 'gbrain-f6' ? 'anthropic:claude-haiku-5-5' : null,
          l1_budget_pct: null,
          strata: [...BLM_C5A_STRATA, 'S5', 'S7'],
          question_weights: c5aQuestionWeights,
          particle_isolated_window: isParticle,
        });
      }
    }
  }

  // Secondary C4 capability-scaling cells (G = 12 worlds: blm-w01..blm-w12 across C4 tier readers).
  const c4Strata: readonly BlmStratum[] = ['S2', 'S3', 'S4', 'S8'];
  const c4Weights = Object.fromEntries(c4Strata.map(s => [s, (1 / c4Strata.length) / BLM_STRATUM_COUNTS[s]]));
  for (const wid of c4WorldIds) {
    for (const reader of c4OnlyReaders) {
      for (const arm of ['L2-sql', 'L1+L2-full'] as const) {
        cells.push({
          cell_id: `${wid}.${arm}.${reader.replace(':', '_')}`,
          split: 'sealed',
          world_id: wid,
          arm,
          reader,
          writer: arm !== 'L1+L2-full' ? null : (BLM_C4_L1_SELF_WORLDS as readonly string[]).includes(wid) ? reader : 'anthropic:claude-opus-5-5',
          l1_budget_pct: arm === 'L1+L2-full' ? 5 : null,
          strata: [...c4Strata],
          question_weights: c4Weights,
          particle_isolated_window: false,
        });
      }
    }
  }

  const base = {
    schema_version: 'blm-manifest/v5' as const,
    category: 'bitter-lesson-memory' as const,
    source_post_url: BLM_SOURCE_POST_URL,
    gbrain_pin: gbrainPin,
    sealed_world_count: G,
    dev_world_count: devCount,
    questions_per_world: BLM_QUESTIONS_PER_WORLD,
    stratum_counts: { ...BLM_STRATUM_COUNTS },
    worlds,
    models,
    contrasts,
    cells,
  };
  const manifest_sha256 = createHash('sha256').update(JSON.stringify(base)).digest('hex');
  return { ...base, manifest_sha256 };
}

export interface ManifestValidationResult {
  ok: boolean;
  errors: string[];
}

/** Validates a BLM manifest (and optional concrete worlds) against every Plan v5 invariant. */
export function validateBlmManifest(
  manifest: BlmManifest,
  worlds?: readonly BlmWorld[],
  opts: { allowCompactGeometry?: boolean } = {},
): ManifestValidationResult {
  const errors: string[] = [];

  if (manifest.questions_per_world !== BLM_QUESTIONS_PER_WORLD) {
    errors.push(`questions_per_world must be ${BLM_QUESTIONS_PER_WORLD}, got ${manifest.questions_per_world}`);
  }
  const sumStrata = Object.values(manifest.stratum_counts).reduce((a, b) => a + b, 0);
  if (sumStrata !== BLM_QUESTIONS_PER_WORLD) {
    errors.push(`stratum_counts sum ${sumStrata} != ${BLM_QUESTIONS_PER_WORLD}`);
  }
  for (const s of BLM_STRATA) {
    if (manifest.stratum_counts[s] !== BLM_STRATUM_COUNTS[s]) {
      errors.push(`stratum ${s} count ${manifest.stratum_counts[s]} != ${BLM_STRATUM_COUNTS[s]}`);
    }
  }

  // Verify C5a exact 1/6 weights across S1, S2, S3, S4, S6, S8.
  const c5a = manifest.contrasts.find(c => c.id === 'C5a');
  if (!c5a) {
    errors.push('missing C5a contrast');
  } else {
    const wSum = Object.values(c5a.stratum_weights).reduce((a, b) => a + b, 0);
    if (Math.abs(wSum - 1) > 1e-9) errors.push(`C5a stratum weights sum to ${wSum}, expected 1.0`);
    for (const s of BLM_C5A_STRATA) {
      if (Math.abs((c5a.stratum_weights[s] ?? 0) - 1 / 6) > 1e-9) {
        errors.push(`C5a weight for ${s} must be exact 1/6`);
      }
    }
  }

  // Verify model rules: zero suspended models, never particle-1 as judge, valid arms.
  for (const m of manifest.models) {
    if (isSuspendedModel(m.model)) errors.push(`suspended or forbidden model listed: ${m.model}`);
    if (isSmokeOnlyModel(m.model)) errors.push(`smoke-only Fable model refused in counted manifest: ${m.model}`);
    if (m.role.startsWith('judge') && modelFamilyOf(m.model) === 'particle') {
      errors.push(`particle-1 may never judge counted cells: ${m.model}`);
    }
  }
  for (const c of manifest.cells) {
    if (!(BLM_ALL_ARMS as readonly string[]).includes(c.arm)) {
      errors.push(`unknown arm ${c.arm} in cell ${c.cell_id}`);
    }
    if (c.reader.startsWith('particle:') && !c.particle_isolated_window) {
      errors.push(`particle cell ${c.cell_id} must set particle_isolated_window=true`);
    }
  }

  // Public repo hygiene: zero dollar amounts or banned external memory brand names in manifest text.
  const serialized = JSON.stringify(manifest);
  if (/\$\s*\d/.test(serialized) || /cap_usd|budget_usd|spent_usd/i.test(serialized)) {
    errors.push('manifest contains dollar amounts or budget/spend fields (forbidden by R79)');
  }
  for (const re of NAME_GUARD_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(serialized)) errors.push(`manifest matched name-guard pattern ${re}`);
  }

  // Verify manifest_sha256 integrity.
  const { manifest_sha256, ...rest } = manifest;
  const expectedSha = createHash('sha256').update(JSON.stringify(rest)).digest('hex');
  if (manifest_sha256 !== expectedSha) {
    errors.push('manifest_sha256 does not match serialized manifest content');
  }

  if (worlds) {
    for (const w of worlds) {
      const report = auditWorldCorpus(w, opts);
      if (!report.ok) {
        for (const e of report.errors) errors.push(`world ${w.world_id}: ${e}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
