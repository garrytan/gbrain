/**
 * Shared pre-dispatch OpenClaw cron policy gate (B1) and summary/CLI helpers
 * for extract-conversation-facts (GST-5464, sb2-05).
 *
 * Non-durable skip semantics: skipping a cron page by policy NEVER writes
 * EXTRACTION_NOT_APPLICABLE and NEVER retires prior extracted facts, so
 * opting a job in via facts.extract_cron_jobs or --include-cron reopens
 * it immediately without --force.
 */
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import {
  detectOpenClawCronPage,
  type AgentNoiseScrubberMode,
} from '../transcripts/agent-noise-scrubber.ts';
import {
  isCronJobAllowed,
  parseExtractCronJobs,
  resolveNoiseScrubberConfig,
  type ExtractCronJobsPolicy,
} from './noise-scrubber-config.ts';

export interface ConversationNoisePolicy {
  scrubberMode: AgentNoiseScrubberMode;
  cronPolicy: ExtractCronJobsPolicy;
}

export interface NoisePolicyCounters {
  pages_skipped: number;
  pages_skipped_cron_policy?: number;
  windows_noise_skipped?: number;
}

export async function resolveConversationNoisePolicy(
  engine: Pick<BrainEngine, 'getConfig'>,
  includeCron?: boolean | string,
): Promise<ConversationNoisePolicy> {
  const cfg = await resolveNoiseScrubberConfig(engine);
  let cronPolicy = cfg.extractCronJobs;
  if (includeCron === true) {
    cronPolicy = { kind: 'all', raw: 'all' };
  } else if (typeof includeCron === 'string' && includeCron.trim().length > 0) {
    const parsed = parseExtractCronJobs(includeCron);
    if (parsed) cronPolicy = parsed;
  }
  return { scrubberMode: cfg.mode, cronPolicy };
}

/**
 * Parse --include-cron (bare = all jobs) or --include-cron <job,...>.
 * Returns the parsed value plus how many extra argv tokens were consumed.
 */
export function parseIncludeCronFlag(
  args: readonly string[],
  index: number,
): { value?: boolean | string; consume: number; error?: string } {
  const next = args[index + 1];
  if (next === undefined || next.startsWith('-')) {
    return { value: true, consume: 0 };
  }
  const parsed = parseExtractCronJobs(next);
  if (!parsed) {
    return {
      consume: 1,
      error: `--include-cron takes 'all', 'none', or a comma-separated list of slugified job names (got '${next}').`,
    };
  }
  return { value: parsed.raw, consume: 1 };
}

/**
 * Shared pre-dispatch B1 cron gate (runs BEFORE segmented vs whole-page
 * dispatch and BEFORE parser/LLM fallback). Returns true when the page is
 * non-durably skipped by cron policy.
 */
export function skipCronPageByPolicy(
  page: Pick<Page, 'slug' | 'frontmatter'>,
  policy: ConversationNoisePolicy,
  result: NoisePolicyCounters,
): boolean {
  if (policy.scrubberMode !== 'on') return false;
  const cron = detectOpenClawCronPage(page);
  if (!cron.isCron) return false;
  if (isCronJobAllowed(policy.cronPolicy, cron.jobName)) return false;

  result.pages_skipped++;
  result.pages_skipped_cron_policy = (result.pages_skipped_cron_policy ?? 0) + 1;
  const optJob = cron.jobName ?? 'all';
  const cliOpt = cron.jobName ? ` --include-cron ${cron.jobName}` : ' --include-cron';
  process.stderr.write(
    `[extract-conversation-facts] SKIP ${page.slug}: OpenClaw cron page (${cron.jobName ?? 'unnamed'}) skipped by facts.extract_cron_jobs=${policy.cronPolicy.raw}; ` +
      `opt in with 'gbrain config set facts.extract_cron_jobs ${optJob}' or${cliOpt}\n`,
  );
  return true;
}

export function mergeNoiseResultCounts(
  target: NoisePolicyCounters,
  source: Pick<NoisePolicyCounters, 'pages_skipped_cron_policy' | 'windows_noise_skipped'>,
): void {
  if (source.pages_skipped_cron_policy) {
    target.pages_skipped_cron_policy = (target.pages_skipped_cron_policy ?? 0) + source.pages_skipped_cron_policy;
  }
  if (source.windows_noise_skipped) {
    target.windows_noise_skipped = (target.windows_noise_skipped ?? 0) + source.windows_noise_skipped;
  }
}

export function printNoiseSummaryLines(aggregate: Pick<NoisePolicyCounters, 'pages_skipped_cron_policy' | 'windows_noise_skipped'>): void {
  if (aggregate.pages_skipped_cron_policy) {
    console.log(
      `  Skipped ${aggregate.pages_skipped_cron_policy} OpenClaw cron page(s) by default policy (opt in with 'gbrain config set facts.extract_cron_jobs <job,...|all>' or '--include-cron').`,
    );
  }
  if (aggregate.windows_noise_skipped) {
    console.log(`  Skipped ${aggregate.windows_noise_skipped} all-noise window(s) before LLM extraction (0 model calls).`);
  }
}
