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
  AGENT_NOISE_SCRUBBER_RULES_VERSION,
  detectOpenClawCronPage,
  type AgentNoiseScrubberMode,
} from '../transcripts/agent-noise-scrubber.ts';
import { EXCLUDE_PATTERNS_KEY, loadTextExclusion, pageExcluded, type TextExclusion } from '../cycle/exclude-patterns.ts';
import type { ConversationSegment } from './conversation-types.ts';
import { conversationOwner } from './conversation-owner-guard.ts';
import { projectSegmentForExtraction } from './conversation-windows.ts';
import {
  isCronJobAllowed,
  parseExtractCronJobs,
  resolveNoiseScrubberConfig,
  type ExtractCronJobsPolicy,
} from './noise-scrubber-config.ts';

export interface ConversationNoisePolicy {
  scrubberMode: AgentNoiseScrubberMode;
  cronPolicy: ExtractCronJobsPolicy;
  /** True when the caller explicitly passed --include-cron on this invocation. */
  explicitIncludeCron?: boolean;
  /** #13603: `dream.synthesize.exclude_patterns`; null when it is empty. */
  excludes?: TextExclusion | null;
}

export interface NoisePolicyCounters {
  pages_skipped: number;
  pages_skipped_cron_policy?: number;
  pages_skipped_excluded?: number;
  windows_noise_skipped?: number;
  windows_would_noise_skip?: number;
  shadow_stripped_bytes?: number;
}

export async function resolveConversationNoisePolicy(
  engine: Pick<BrainEngine, 'getConfig'>,
  includeCron?: boolean | string,
): Promise<ConversationNoisePolicy> {
  const cfg = await resolveNoiseScrubberConfig(engine);
  if (cfg.modeReadError || cfg.cronReadError) {
    throw new Error(
      'Failed to read facts.agent_noise_scrubber / facts.extract_cron_jobs from database config; refusing to certify extraction under fallback defaults.',
    );
  }
  let cronPolicy = cfg.extractCronJobs;
  let explicitIncludeCron = false;
  if (includeCron === true) {
    cronPolicy = { kind: 'all', raw: 'all' };
    explicitIncludeCron = true;
  } else if (typeof includeCron === 'string' && includeCron.trim().length > 0) {
    const parsed = parseExtractCronJobs(includeCron);
    if (!parsed) {
      throw new Error(
        `Invalid includeCron value '${includeCron}'; expected 'all', 'none', or a comma-separated list of cron job names.`,
      );
    }
    cronPolicy = parsed;
    explicitIncludeCron = true;
  }
  return { scrubberMode: cfg.mode, cronPolicy, excludes: await loadTextExclusion(engine), ...(explicitIncludeCron ? { explicitIncludeCron: true } : {}) };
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
      error: `--include-cron takes 'all', 'none', or a comma-separated list of cron job names (got '${next}').`,
    };
  }
  return { value: parsed.raw, consume: 1 };
}

/** Pure pre-limit cron policy check (no stderr spam; used both before --limit and under page lock). */
/** True when an outcome row settled under scrubber=on should reopen under off/shadow or a rules-version change. */
export function shouldReopenNoiseOutcome(context: string | null | undefined, scrubberMode?: AgentNoiseScrubberMode): boolean {
  if (!scrubberMode || typeof context !== 'string') return false;
  const hasSkipped = context.includes('agent_noise_only') || context.includes('noise_skipped_windows=');
  const hasScrubbed = context.includes('noise_scrubbed_windows=');
  if (!hasSkipped && !hasScrubbed) return false;
  if (scrubberMode === 'off') return true;
  if (scrubberMode === 'shadow') return hasSkipped;
  return !context.includes(`nsv=${AGENT_NOISE_SCRUBBER_RULES_VERSION}`);
}

export { cronExcludedPageSql } from './noise-scrubber-config.ts';

/** Pre-limit enumeration filter: drop cron-excluded pages before --limit slicing so cron-* never starves real pages. */
export function filterCronExcludedPages<T extends Pick<Page, 'slug' | 'frontmatter'>>(
  pages: readonly T[],
  policy: ConversationNoisePolicy,
  result: NoisePolicyCounters,
): T[] {
  return pages.filter((page) => {
    if (!detectExcludedCronPage(page, policy).excluded) return true;
    result.pages_skipped++;
    result.pages_skipped_cron_policy = (result.pages_skipped_cron_policy ?? 0) + 1;
    return false;
  });
}

export function detectExcludedCronPage(
  page: Pick<Page, 'slug' | 'frontmatter'>,
  policy: ConversationNoisePolicy,
): { excluded: boolean; jobName: string | null } {
  if (policy.scrubberMode !== 'on' && !policy.explicitIncludeCron) return { excluded: false, jobName: null };
  const cron = detectOpenClawCronPage(page);
  if (!cron.isCron) return { excluded: false, jobName: null };
  if (isCronJobAllowed(policy.cronPolicy, cron.jobName)) return { excluded: false, jobName: cron.jobName };
  return { excluded: true, jobName: cron.jobName };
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
  opts?: { quiet?: boolean },
): boolean {
  const check = detectExcludedCronPage(page, policy);
  if (!check.excluded) return false;
  result.pages_skipped++;
  result.pages_skipped_cron_policy = (result.pages_skipped_cron_policy ?? 0) + 1;
  if (!opts?.quiet) {
    const optJob = check.jobName ?? 'all';
    const cliOpt = check.jobName ? ` --include-cron ${check.jobName}` : ' --include-cron';
    process.stderr.write(
      `[extract-conversation-facts] SKIP ${page.slug}: OpenClaw cron page (${check.jobName ?? 'unnamed'}) skipped by facts.extract_cron_jobs=${policy.cronPolicy.raw}; ` +
        `opt in with 'gbrain config set facts.extract_cron_jobs ${optJob}' or${cliOpt}\n`,
    );
  }
  return true;
}

/** #13603: a conversation the person's list leaves out is skipped as often as it is offered; nothing is recorded, so it is read once it no longer matches. */
export async function leftOutByPattern(engine: BrainEngine, text: Page | string, policy: ConversationNoisePolicy, result: NoisePolicyCounters): Promise<boolean> {
  if (!policy.excludes || !(typeof text === 'string' ? policy.excludes(text) : await pageExcluded(engine, text, policy.excludes))) return false;
  result.pages_skipped++;
  result.pages_skipped_excluded = (result.pages_skipped_excluded ?? 0) + 1;
  return true;
}

export function mergeNoiseResultCounts(
  target: NoisePolicyCounters,
  source: Pick<NoisePolicyCounters, 'pages_skipped_cron_policy' | 'pages_skipped_excluded' | 'windows_noise_skipped' | 'windows_would_noise_skip' | 'shadow_stripped_bytes'>,
): void {
  if (source.pages_skipped_cron_policy) {
    target.pages_skipped_cron_policy = (target.pages_skipped_cron_policy ?? 0) + source.pages_skipped_cron_policy;
  }
  if (source.pages_skipped_excluded) target.pages_skipped_excluded = (target.pages_skipped_excluded ?? 0) + source.pages_skipped_excluded;
  if (source.windows_noise_skipped) {
    target.windows_noise_skipped = (target.windows_noise_skipped ?? 0) + source.windows_noise_skipped;
  }
  if (source.windows_would_noise_skip) {
    target.windows_would_noise_skip = (target.windows_would_noise_skip ?? 0) + source.windows_would_noise_skip;
  }
  if (source.shadow_stripped_bytes) {
    target.shadow_stripped_bytes = (target.shadow_stripped_bytes ?? 0) + source.shadow_stripped_bytes;
  }
}

/** Project whole-page segments under --dry-run so noise/shadow counters match live execution without LLM calls. */
export async function countDryRunWholePageWindows(
  engine: BrainEngine,
  sourceId: string,
  page: Pick<Page, 'title' | 'slug' | 'frontmatter'>,
  segments: readonly ConversationSegment[],
  segmentLimit: number,
  scrubberMode: AgentNoiseScrubberMode,
  result: NoisePolicyCounters & { segments_processed: number },
): Promise<void> {
  const capped = segmentLimit > 0 ? segments.slice(0, segmentLimit) : segments;
  if (scrubberMode === 'off') {
    result.segments_processed += capped.length;
    return;
  }
  const owner = await conversationOwner(engine, sourceId, page);
  const chatType = (page.frontmatter?.transcript_archive as { chat_type?: unknown } | undefined)?.chat_type;
  const preserveGroupSender = chatType === 'group' || chatType === 'room';
  const title = page.title || page.slug;
  for (const seg of capped) {
    const projected = projectSegmentForExtraction(title, seg, {
      mode: scrubberMode,
      ownerBasis: owner.basis,
      ownerLabel: owner.label,
      preserveGroupSender,
    });
    if (scrubberMode === 'shadow') {
      if (projected.wouldSkip) result.windows_would_noise_skip = (result.windows_would_noise_skip ?? 0) + 1;
      if (projected.strippedBytes > 0) result.shadow_stripped_bytes = (result.shadow_stripped_bytes ?? 0) + projected.strippedBytes;
    }
    if (projected.noiseSkipped) {
      result.windows_noise_skipped = (result.windows_noise_skipped ?? 0) + 1;
      continue;
    }
    result.segments_processed++;
  }
}

export function printNoiseSummaryLines(
  aggregate: Pick<NoisePolicyCounters, 'pages_skipped_cron_policy' | 'pages_skipped_excluded' | 'windows_noise_skipped' | 'windows_would_noise_skip' | 'shadow_stripped_bytes'>,
): void {
  if (aggregate.pages_skipped_cron_policy) {
    console.log(
      `  Skipped ${aggregate.pages_skipped_cron_policy} OpenClaw cron page(s) by default policy (opt in with 'gbrain config set facts.extract_cron_jobs <job,...|all>' or '--include-cron').`,
    );
  }
  if (aggregate.pages_skipped_excluded) {
    console.log(`  Left out ${aggregate.pages_skipped_excluded} page(s) that match your list in ${EXCLUDE_PATTERNS_KEY} (0 model calls).`);
  }
  if (aggregate.windows_noise_skipped) {
    console.log(`  Skipped ${aggregate.windows_noise_skipped} all-noise window(s) before LLM extraction (0 model calls).`);
  }
  if (aggregate.windows_would_noise_skip || aggregate.shadow_stripped_bytes) {
    console.log(
      `  [shadow] Scrubber would skip ${aggregate.windows_would_noise_skip ?? 0} window(s) and strip ${aggregate.shadow_stripped_bytes ?? 0} envelope byte(s) (model inputs unchanged).`,
    );
  }
}
