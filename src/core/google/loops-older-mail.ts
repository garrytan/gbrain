/**
 * Mail that arrived before a PGLite brain began reading mail for promises by itself (#13296).
 *
 * A PGLite brain queued a `loops_extract` job per thread for months with nothing to run it. Running that backlog after
 * an upgrade would be a paid bulk run nobody asked for, so the drain reads only mail that arrives from the moment the
 * brain first runs it (`loops.mail_read_since`). Older threads are set aside until the user runs
 * `gbrain loops read-older`, which names the count and the estimated cost and starts after a yes.
 */
import type { BrainEngine } from '../engine.ts';
import { approveOlderMail, olderMailRows, setAsideOlderMail } from '../engine-sql/older-mail.ts';
import { parseSpendAuthorization, type SpendAuthorization } from '../minions/spend-record.ts';
import { runsOwnJobs } from '../minions/inline-job.ts';
import { opError } from '../ops/contract.ts';
import { isLoopsExtractionEnabled, JUDGE_SYSTEM, LOOPS_EXTRACT_MAX_INPUT_CHARS } from './loops-extract.ts';
import { LOOPS_EXTRACT_MAX_USD_PER_DAY_KEY, loopsExtractSpendAuthorization, readLoopsExtractDailyCap } from './loops-spend.ts';

export const MAIL_READ_SINCE_KEY = 'loops.mail_read_since';
export const READ_OLDER_MAIL_ARGV = ['gbrain', 'loops', 'read-older'] as const;
/** What one answer usually costs in output tokens; most threads hold no promise and answer with an empty list. */
const TYPICAL_OUTPUT_TOKENS = 300;

async function storedMailReadSince(engine: BrainEngine): Promise<number | null> {
  const stored = Date.parse(await engine.getConfig(MAIL_READ_SINCE_KEY) ?? '');
  return Number.isFinite(stored) ? stored : null;
}

/**
 * When this brain began reading mail by itself, stamped on first use. What is queued at that moment is older mail,
 * whatever the clock says. Throws when the date cannot be read or stored, and then nothing is read.
 */
export async function mailReadSince(engine: BrainEngine, nowMs = Date.now()): Promise<number> {
  const stored = await storedMailReadSince(engine);
  if (stored !== null) return stored;
  await setAsideOlderMail(engine, null);
  await engine.setConfig(MAIL_READ_SINCE_KEY, new Date(nowMs).toISOString());
  return nowMs;
}

/** Called when serve starts, so mail that arrives before its first drain run counts as new. */
export async function startReadingMail(engine: BrainEngine): Promise<void> {
  await mailReadSince(engine).catch((e: unknown) => {
    process.stderr.write(`[loops] could not record when mail reading began: ${e instanceof Error ? e.message : String(e)}. The first drain run records it.\n`);
  });
}

/**
 * What a new thread's call may be charged to today, or null when the user turned reading mail off. Each setting is read
 * once, and one that cannot be read throws, so it never counts as on.
 */
export async function mailReadingAllowance(engine: BrainEngine): Promise<SpendAuthorization | null> {
  const values = new Map<string, string | null>();
  for (const key of ['loops.extraction_enabled', LOOPS_EXTRACT_MAX_USD_PER_DAY_KEY]) values.set(key, await engine.getConfig(key));
  const settings = { getConfig: async (key: string) => values.get(key) ?? null };
  return await isLoopsExtractionEnabled(settings) ? loopsExtractSpendAuthorization(await readLoopsExtractDailyCap(settings), Date.now()) : null;
}

export interface OlderMail {
  /** The user turned reading mail off, so approved mail would only wait. */
  off: boolean;
  threads: number;
  oldest: string | null;
  newest: string | null;
  model: string | null;
  /** null when no model is set up or its price is unknown. */
  est_usd: number | null;
  /** Names exactly the threads in this count; an approval is for these. */
  selection: string | null;
}

export async function previewOlderMail(engine: BrainEngine, sourceId: string | null = null): Promise<OlderMail> {
  const { isAvailable, getChatModel } = await import('../ai/gateway.ts');
  const model = isAvailable('chat') ? getChatModel() : null;
  // A job worker reads all mail on Postgres, so nothing there is older mail.
  if (!runsOwnJobs(engine)) return { off: false, threads: 0, oldest: null, newest: null, model, est_usd: 0, selection: null };
  const rows = await olderMailRows(engine, await storedMailReadSince(engine), sourceId, LOOPS_EXTRACT_MAX_INPUT_CHARS);
  const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();
  return { off: await mailReadingAllowance(engine) === null, threads: rows.threads, oldest: iso(rows.oldest_ms), newest: iso(rows.newest_ms), model, selection: rows.selection,
    est_usd: model === null ? null : await estimateUsd(engine, model, rows.threads, rows.bytes) };
}

async function estimateUsd(engine: BrainEngine, model: string, threads: number, bytes: number): Promise<number | null> {
  if (threads === 0) return 0;
  const { reservationCostUsd } = await import('../budget/reservation-cost.ts');
  const { loadPricingOverrides } = await import('../budget/budget-tracker.ts');
  const inputTokens = Math.ceil((bytes / threads + JUDGE_SYSTEM.length) / 4);
  const each = reservationCostUsd(model, 'chat', inputTokens, TYPICAL_OUTPUT_TOKENS, await loadPricingOverrides(engine));
  return each === null ? null : each * threads;
}

/**
 * The owner's half of `gbrain loops read-older`: `preview` reads only; `read` queues the threads under the
 * authorization the CLI collected from the user.
 */
export async function runOlderMailAdministration(engine: BrainEngine, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const invalid = (message: string) => opError('invalid_params', message, 'Run gbrain loops read-older; it builds this request.');
  if (Object.keys(params).some(key => !['action', 'source_id', 'selection', 'authorization'].includes(key))) throw invalid('Reading older mail takes action, source_id, selection and authorization.');
  if (params.source_id !== undefined && typeof params.source_id !== 'string') throw invalid('source_id must name a source.');
  const sourceId = params.source_id as string | undefined ?? null;
  if (params.action === 'preview') return { ...await previewOlderMail(engine, sourceId) };
  if (params.action !== 'read') throw invalid('Reading older mail takes the action preview or read.');
  if (typeof params.selection !== 'string') throw invalid('selection must be the one the preview answered.');
  let record: SpendAuthorization | null = null;
  try { record = parseSpendAuthorization(params.authorization); } catch { /* refused below */ }
  if (!record?.consented_effects?.includes('paid')) throw invalid('Reading older mail needs the user\'s approval of the cost.');
  return { queued: runsOwnJobs(engine) ? await approveOlderMail(engine, await mailReadSince(engine), sourceId, params.selection, record) : 0 };
}
