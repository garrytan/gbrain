/**
 * Dual-plane configuration for the deterministic agent noise scrubber
 * (GST-5464, sb2-05: B1 + C1).
 *
 * Keys:
 *   - `facts.agent_noise_scrubber`: strictly `on | off | shadow` (default `on` under C1).
 *     Unrecognized values fail loudly on `gbrain config set` and fall back safely to `on`
 *     on read (never naive boolean truthiness; #1475).
 *   - `facts.extract_cron_jobs`: strictly `none | all | <slug-job,...>` (default `none` under B1).
 *
 * Dual-plane contract (follows memory.auto_writeback):
 *   - DB plane (`config` table) is AUTHORITATIVE for DB-backed lanes (backfill,
 *     incremental extraction, sweep, harvest, extract.ts).
 *   - Host file plane (`~/.gbrain/config.json` -> `facts`) mirrors writes for the
 *     selected host brain only (never mutated when a mounted brain is selected) so
 *     engine-free lanes (Stop-hook writeback gate, OpenClaw plugin) honor the
 *     brain-wide off/shadow switch without opening PGLite.
 *   - Process-local emergency override: `GBRAIN_AGENT_NOISE_SCRUBBER=off` (or
 *     `on`/`shadow`, strictly validated) overrides both planes in the current process.
 */

import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { AgentNoiseScrubberMode } from '../transcripts/agent-noise-scrubber.ts';

export const AGENT_NOISE_SCRUBBER_KEY = 'facts.agent_noise_scrubber';
export const EXTRACT_CRON_JOBS_KEY = 'facts.extract_cron_jobs';
export const AGENT_NOISE_SCRUBBER_ENV = 'GBRAIN_AGENT_NOISE_SCRUBBER';

export const AGENT_NOISE_SCRUBBER_MODES = ['on', 'off', 'shadow'] as const;
export const NOISE_SCRUBBER_DUAL_PLANE_KEYS: ReadonlySet<string> = new Set([
  AGENT_NOISE_SCRUBBER_KEY,
  EXTRACT_CRON_JOBS_KEY,
]);

export type ExtractCronJobsPolicy =
  | { kind: 'none'; raw: 'none' }
  | { kind: 'all'; raw: 'all' }
  | { kind: 'allowlist'; jobs: readonly string[]; raw: string };

export const DEFAULT_NOISE_SCRUBBER_MODE: AgentNoiseScrubberMode = 'on';
export const DEFAULT_EXTRACT_CRON_JOBS: ExtractCronJobsPolicy = { kind: 'none', raw: 'none' };

export interface ResolvedNoiseScrubberConfig {
  mode: AgentNoiseScrubberMode;
  modeValid: boolean;
  fromEnv: boolean;
  extractCronJobs: ExtractCronJobsPolicy;
  cronJobsValid: boolean;
  modeReadError?: true;
  cronReadError?: true;
  readError?: true;
}

const CRON_JOB_SLUG_RE = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/;

/** Strictly parse `on | off | shadow`. Returns null on unrecognized values (no truthy coercion). */
export function parseNoiseScrubberMode(raw: unknown): AgentNoiseScrubberMode | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'on' || normalized === 'off' || normalized === 'shadow') return normalized;
  return null;
}

/** Strictly parse `none | all | <slug-job,...>`. Returns null on malformed input. */
export function parseExtractCronJobs(raw: unknown): ExtractCronJobsPolicy | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'none') return { kind: 'none', raw: 'none' };
  if (trimmed === 'all') return { kind: 'all', raw: 'all' };
  const parts = trimmed.split(',').map((s) => s.trim());
  if (parts.some((p) => p.length === 0)) return null;
  const jobs: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    if (p === 'none' || p === 'all') return null;
    if (!CRON_JOB_SLUG_RE.test(p)) return null;
    if (!seen.has(p)) {
      seen.add(p);
      jobs.push(p);
    }
  }
  if (jobs.length === 0) return null;
  return { kind: 'allowlist', jobs, raw: jobs.join(',') };
}

export function isCronJobAllowed(
  policy: ExtractCronJobsPolicy,
  jobName: string | null,
): boolean {
  if (policy.kind === 'all') return true;
  if (policy.kind === 'none') return false;
  if (!jobName) return false;
  const norm = jobName.trim().toLowerCase();
  return policy.jobs.includes(norm);
}

function resolveMode(
  stored: unknown,
  env: Record<string, string | undefined>,
): { mode: AgentNoiseScrubberMode; modeValid: boolean; fromEnv: boolean } {
  const envRaw = env[AGENT_NOISE_SCRUBBER_ENV];
  if (typeof envRaw === 'string' && envRaw.trim().length > 0) {
    const parsedEnv = parseNoiseScrubberMode(envRaw);
    if (parsedEnv) return { mode: parsedEnv, modeValid: true, fromEnv: true };
  }
  if (stored == null || (typeof stored === 'string' && stored.trim() === '')) {
    return { mode: DEFAULT_NOISE_SCRUBBER_MODE, modeValid: true, fromEnv: false };
  }
  const parsed = parseNoiseScrubberMode(stored);
  if (parsed) return { mode: parsed, modeValid: true, fromEnv: false };
  return { mode: DEFAULT_NOISE_SCRUBBER_MODE, modeValid: false, fromEnv: false };
}

function resolveCronPolicy(stored: unknown): { extractCronJobs: ExtractCronJobsPolicy; cronJobsValid: boolean } {
  if (stored == null || (typeof stored === 'string' && stored.trim() === '')) {
    return { extractCronJobs: DEFAULT_EXTRACT_CRON_JOBS, cronJobsValid: true };
  }
  const parsed = parseExtractCronJobs(stored);
  if (parsed) return { extractCronJobs: parsed, cronJobsValid: true };
  return { extractCronJobs: DEFAULT_EXTRACT_CRON_JOBS, cronJobsValid: false };
}

function defaultEnv(env?: Record<string, string | undefined>): Record<string, string | undefined> {
  return env ?? process.env;
}

/** Engine-free resolver for Stop hooks and OpenClaw live lanes (file mirror + process env). */
export function resolveNoiseScrubberConfigFromFile(
  fileCfg?: GBrainConfig | null,
  env?: Record<string, string | undefined>,
): ResolvedNoiseScrubberConfig {
  const m = resolveMode(fileCfg?.facts?.agent_noise_scrubber, defaultEnv(env));
  const c = resolveCronPolicy(fileCfg?.facts?.extract_cron_jobs);
  return { ...m, ...c };
}

/** DB-authoritative resolver for extraction, backfill, sweep, and harvest lanes (+ process env override). */
export async function resolveNoiseScrubberConfig(
  engine?: Pick<BrainEngine, 'getConfig'> | null,
  env?: Record<string, string | undefined>,
): Promise<ResolvedNoiseScrubberConfig> {
  const resolvedEnv = defaultEnv(env);
  if (!engine) {
    return { ...resolveMode(null, resolvedEnv), ...resolveCronPolicy(null) };
  }
  let dbMode: string | null = null;
  let dbCron: string | null = null;
  let modeReadError = false;
  let cronReadError = false;
  const [modeRes, cronRes] = await Promise.allSettled([
    engine.getConfig(AGENT_NOISE_SCRUBBER_KEY),
    engine.getConfig(EXTRACT_CRON_JOBS_KEY),
  ]);
  if (modeRes.status === 'fulfilled') dbMode = modeRes.value;
  else { rethrowCapabilityRefusal(modeRes.reason); modeReadError = true; }
  if (cronRes.status === 'fulfilled') dbCron = cronRes.value;
  else { rethrowCapabilityRefusal(cronRes.reason); cronReadError = true; }
  const resolvedMode = resolveMode(dbMode, resolvedEnv);
  const effectiveModeReadError = modeReadError && !resolvedMode.fromEnv;
  return {
    ...resolvedMode,
    ...resolveCronPolicy(dbCron),
    ...(effectiveModeReadError ? { modeReadError: true as const } : {}),
    ...(cronReadError ? { cronReadError: true as const } : {}),
    ...(effectiveModeReadError || cronReadError ? { readError: true as const } : {}),
  };
}

/** Shared SQL predicate excluding OpenClaw cron pages skipped by policy (matches detectOpenClawCronPage + normalizeCronJobSlug). */
export function cronExcludedPageSql(alias: string, excludeParam: string, allowJobsParam: string): string {
  const normCronJob = `trim(both '-' from regexp_replace(regexp_replace(lower(trim(coalesce(${alias}.frontmatter->'transcript_archive'->>'cron_job', ''))), '[^a-z0-9._-]+', '-', 'g'), '-+', '-', 'g'))`;
  const slugLabel = `coalesce(lower((regexp_match(${alias}.slug, '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-([^/]+?)-[0-9a-f]{8}(?:-p[0-9]+)?$'))[1]), '')`;
  return `(NOT ${excludeParam}::boolean OR NOT (
    ${alias}.frontmatter->'transcript_archive'->>'harness' = 'openclaw'
    AND (${alias}.frontmatter->'transcript_archive'->>'cron_job' IS NOT NULL OR ${alias}.slug ~ '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-[^/]+-[0-9a-f]{8}(-p[0-9]+)?$')
    AND NOT (
      (${normCronJob} <> '' AND ${normCronJob} = ANY(${allowJobsParam}::text[]))
      OR (${alias}.frontmatter->'transcript_archive'->>'cron_job' IS NULL AND char_length(${slugLabel}) BETWEEN 1 AND 22 AND ${slugLabel} = ANY(${allowJobsParam}::text[]))
    )
  ))`;
}
