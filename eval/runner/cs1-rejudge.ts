/**
 * Re-judges saved CS1 cost-and-speed answers with the human-calibrated frontier judge
 * (gemini-4-neon, low thinking, temperature 0) using BG1's short-answer instrument.
 *
 * Keyless mode (--keyless-upstream <url>) blanks GEMINI_API_KEY and sends to a local stand-in.
 * Real calls require --paid-window <id> and --cap-usd <n>, persisting list-price reservations
 * and every billed or uncertain attempt to a shared per-window spend ledger before dispatch
 * so cumulative spend across retries, resumes and shards never exceeds the cap.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, truncateSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { chatPrice } from './budget-ledger.ts';
import { loadCorpus, type MemoryQuestion } from './memory-qa/corpus.ts';
import { bg1JudgePrompt, instrumentFor, parseBg1Verdict } from './memory-qa/instruments.ts';

export const CS1_REJUDGE_SCHEMA = 'gbrain-evals/cs1-frontier-verdict/v1';
export const CS1_REJUDGE_MODEL = 'gemini:gemini-4-neon';
export const CS1_REJUDGE_MODEL_NAME = 'gemini-4-neon';
export const CS1_REJUDGE_INSTRUMENT = 'bg1-dev';
export const CS1_REJUDGE_DEFAULT_CAP_USD = 40;
export const CS1_REJUDGE_CONFIG = Object.freeze({
  model: CS1_REJUDGE_MODEL_NAME,
  endpoint: 'generateContent',
  temperature: 0,
  maxOutputTokens: 2048,
  thinkingLevel: 'low',
});

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export const CS1_REJUDGE_CONFIG_SHA256 = sha256(JSON.stringify(CS1_REJUDGE_CONFIG)).slice(0, 16);

export interface Cs1AnswerTarget {
  answer_id: string;
  system: string;
  reader: string;
  world: string;
  question_id: string;
  stratum: string;
  text: string;
  outcome: string;
}

export interface Cs1VerdictUsage {
  prompt: number;
  output: number;
  thoughts: number;
  cached?: number;
}

export interface Cs1VerdictRow {
  schema: string;
  answer_id: string;
  system: string;
  reader: string;
  world: string;
  question_id: string;
  stratum: string;
  prompt_sha256: string;
  instrument_id: string;
  instrument_sha256: string;
  judge_model: string;
  judge_config_sha256: string;
  execution_mode?: 'paid' | 'keyless';
  verdict: 0 | 1;
  raw: string;
  finish: string | null;
  response_model: string | null;
  usage: Cs1VerdictUsage;
}

interface SpendLedgerEvent {
  kind: 'reserve' | 'settle';
  attempt_id: string;
  answer_id: string;
  paid_window: string;
  status?: 'ok' | 'non_stop' | 'malformed' | 'invalid_json' | 'timeout_or_error' | 'http_error' | 'missing_usage';
  usd: number;
}

export class BudgetCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetCapError';
  }
}

export function modelFamily(modelId: string): string {
  const raw = modelId.toLowerCase();
  const provider = raw.includes(':') ? raw.slice(0, raw.indexOf(':')) : '';
  const name = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : raw;
  if (provider === 'google' || provider === 'gemini' || name.startsWith('gemini')) return 'google';
  if (provider === 'anthropic' || name.startsWith('claude')) return 'anthropic';
  if (provider === 'openai' || name.startsWith('gpt-') || /^o[1-9]/.test(name)) return 'openai';
  if (provider === 'particle' || name.startsWith('particle')) return 'particle';
  return provider || name;
}

export function assertCrossFamily(reader: string, judgeModel: string = CS1_REJUDGE_MODEL): void {
  const rf = modelFamily(reader);
  const jf = modelFamily(judgeModel);
  if (rf === jf) {
    throw new Error(`same-family judging refused: reader ${reader} (${rf}) matches judge ${judgeModel} (${jf})`);
  }
}

export function neonListPrices(): { input: number; output: number; cache_read: number } {
  const p = chatPrice(CS1_REJUDGE_MODEL);
  if (!p) throw new Error(`no list price registered for ${CS1_REJUDGE_MODEL} in budget-ledger.ts`);
  return { input: p.input, output: p.output, cache_read: p.cache_read ?? p.input };
}

export function verdictUsageUsd(usage: Cs1VerdictUsage): number {
  const p = neonListPrices();
  const cached = Math.min(usage.cached ?? 0, usage.prompt);
  const uncached = Math.max(0, usage.prompt - cached);
  return (uncached * p.input + cached * p.cache_read + (usage.output + usage.thoughts) * p.output) / 1e6;
}

/** Strict upper-bound reservation: at most 1 input token per UTF-8 byte (+64 framing) plus full maxOutputTokens. */
export function estimateReservationUsd(prompt: string): number {
  const p = neonListPrices();
  const maxPromptTokens = Buffer.byteLength(prompt, 'utf8') + 64;
  return (maxPromptTokens * p.input + CS1_REJUDGE_CONFIG.maxOutputTokens * p.output) / 1e6;
}

export function defaultSpendLedgerPath(outPath: string, paidWindow: string | null | undefined, keyless: boolean): string {
  const resolvedOut = resolve(outPath);
  if (!keyless && paidWindow && paidWindow.trim()) {
    return join(dirname(resolvedOut), `.cs1-rejudge-window-${sha256(paidWindow.trim()).slice(0, 12)}.spend.ndjson`);
  }
  return `${resolvedOut}.spend.ndjson`;
}

function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const raw = path.endsWith('.gz') ? gunzipSync(readFileSync(path)).toString('utf8') : readFileSync(path, 'utf8');
  return raw.split('\n').filter(Boolean).map(l => JSON.parse(l) as T);
}

export function collectCs1Answers(unitsDir: string, expectedInstrumentSha = instrumentFor(CS1_REJUDGE_INSTRUMENT).sha256): {
  targets: Cs1AnswerTarget[];
  worlds: Set<string>;
} {
  const byId = new Map<string, Cs1AnswerTarget>();
  const worlds = new Set<string>();
  const unitDirs = readdirSync(unitsDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort();
  for (const unitName of unitDirs) {
    const unitPath = join(unitsDir, unitName);
    const attempts = readdirSync(unitPath, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort();
    for (const attempt of attempts) {
      const base = join(unitPath, attempt);
      const runsDir = join(base, 'runs');
      if (!existsSync(runsDir)) continue;
      const cellsDir = join(base, 'cells');
      if (existsSync(cellsDir)) {
        for (const arm of readdirSync(cellsDir).sort()) {
          const rcPath = join(cellsDir, arm, 'run-config.json');
          if (!existsSync(rcPath)) continue;
          const rc = JSON.parse(readFileSync(rcPath, 'utf8')) as { instrument?: { id?: string; sha256?: string } };
          if (rc.instrument?.sha256 && rc.instrument.sha256 !== expectedInstrumentSha) {
            throw new Error(`${rcPath}: instrument sha256 ${rc.instrument.sha256} differs from ${CS1_REJUDGE_INSTRUMENT} (${expectedInstrumentSha})`);
          }
        }
      }
      for (const cellId of readdirSync(runsDir).sort()) {
        const cellRunDir = join(runsDir, cellId);
        const latest = new Map<string, string>();
        for (const e of readJsonLines<{ realization_id: string; conversation: string; event: string }>(join(cellRunDir, 'realizations.ndjson'))) {
          if (e.event === 'ingested') latest.set(e.conversation, e.realization_id);
          else if (e.event === 'invalidated' && latest.get(e.conversation) === e.realization_id) latest.delete(e.conversation);
        }
        const validRids = new Set(latest.values());
        const rDir = join(cellRunDir, 'r');
        if (!existsSync(rDir)) continue;
        for (const rid of readdirSync(rDir).sort()) {
          if (!validRids.has(rid)) continue;
          for (const a of readJsonLines<{
            answer_id: string; system: string; reader: string; conversation: string; question_id: string;
            replicate: number; text: string; outcome: string;
          }>(join(rDir, rid, 'answers.ndjson'))) {
            if (a.replicate !== 0) continue;
            if (a.outcome !== 'scored' && a.outcome !== 'ingest_degraded') continue;
            const stratum = a.question_id.split(':')[1] ?? '';
            worlds.add(a.conversation);
            byId.set(a.answer_id, {
              answer_id: a.answer_id,
              system: a.system,
              reader: a.reader,
              world: a.conversation,
              question_id: a.question_id,
              stratum,
              text: a.text,
              outcome: a.outcome,
            });
          }
        }
      }
    }
  }
  const targets = [...byId.values()].sort((a, b) =>
    a.system.localeCompare(b.system)
    || a.reader.localeCompare(b.reader)
    || a.world.localeCompare(b.world)
    || a.question_id.localeCompare(b.question_id)
    || a.answer_id.localeCompare(b.answer_id),
  );
  return { targets, worlds };
}

export interface RejudgeOptions {
  targets: readonly Cs1AnswerTarget[];
  questions: ReadonlyMap<string, MemoryQuestion>;
  outPath: string;
  spendLedgerPath?: string;
  upstream?: string | null;
  paidWindow?: string | null;
  capUsd: number;
  concurrency?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  timeoutMs?: number;
  limit?: number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  apiKey?: string;
  onProgress?: (info: { done: number; total: number; newlyJudged: number; spentUsd: number; failed: number }) => void;
}

export interface RejudgeSummary {
  total_targets: number;
  already_done: number;
  newly_judged: number;
  failed: number;
  stopped_on_cap: boolean;
  spent_usd: number;
  cap_usd: number;
  failures: Array<{ answer_id: string; error: string }>;
}

function loadSpendLedger(ledgerPath: string): { spentUsd: number; settledOkAnswers: Set<string> } {
  const settledOkAnswers = new Set<string>();
  if (!existsSync(ledgerPath)) return { spentUsd: 0, settledOkAnswers };
  const raw = readFileSync(ledgerPath);
  const whole = raw.lastIndexOf(0x0a) + 1;
  if (whole < raw.length) truncateSync(ledgerPath, whole);
  const attempts = new Map<string, { reservedUsd: number; settledUsd: number | null; answerId: string; status?: string }>();
  for (const line of raw.subarray(0, whole).toString('utf8').split('\n').filter(Boolean)) {
    const ev = JSON.parse(line) as SpendLedgerEvent;
    if (!ev.attempt_id || !Number.isFinite(ev.usd) || ev.usd < 0) {
      throw new Error(`${ledgerPath}: malformed spend ledger event`);
    }
    const prev = attempts.get(ev.attempt_id);
    if (ev.kind === 'reserve') {
      attempts.set(ev.attempt_id, {
        reservedUsd: ev.usd,
        settledUsd: prev?.settledUsd ?? null,
        answerId: ev.answer_id,
        status: prev?.status,
      });
    } else if (ev.kind === 'settle') {
      attempts.set(ev.attempt_id, {
        reservedUsd: prev?.reservedUsd ?? ev.usd,
        settledUsd: ev.usd,
        answerId: ev.answer_id,
        status: ev.status,
      });
      if (ev.status === 'ok') settledOkAnswers.add(ev.answer_id);
    }
  }
  let spentUsd = 0;
  for (const a of attempts.values()) {
    spentUsd += a.settledUsd !== null ? a.settledUsd : a.reservedUsd;
  }
  return { spentUsd, settledOkAnswers };
}

function loadExistingVerdicts(
  outPath: string,
  expectedPrompts: ReadonlyMap<string, string>,
  expectedInstrumentSha: string,
  keyless: boolean,
  settledOkAnswers: ReadonlySet<string>,
): { done: Map<string, Cs1VerdictRow>; unledgeredSpentUsd: number } {
  const done = new Map<string, Cs1VerdictRow>();
  if (!existsSync(outPath)) return { done, unledgeredSpentUsd: 0 };
  const raw = readFileSync(outPath);
  const whole = raw.lastIndexOf(0x0a) + 1;
  if (whole < raw.length) truncateSync(outPath, whole);
  let unledgeredSpentUsd = 0;
  for (const line of raw.subarray(0, whole).toString('utf8').split('\n').filter(Boolean)) {
    const row = JSON.parse(line) as Cs1VerdictRow;
    if (!keyless && row.execution_mode === 'keyless') {
      throw new Error(`${outPath} contains keyless dry-run verdict for ${row.answer_id}; cannot reuse keyless verdicts in a paid run`);
    }
    if (row.judge_model !== CS1_REJUDGE_MODEL || row.judge_config_sha256 !== CS1_REJUDGE_CONFIG_SHA256) {
      throw new Error(`${outPath} contains verdict for ${row.answer_id} made under different judge config (${row.judge_model}/${row.judge_config_sha256})`);
    }
    if (row.instrument_sha256 !== expectedInstrumentSha) {
      throw new Error(`${outPath} contains verdict for ${row.answer_id} made under different instrument sha256 (${row.instrument_sha256})`);
    }
    const expPrompt = expectedPrompts.get(row.answer_id);
    if (expPrompt && row.prompt_sha256 !== expPrompt) {
      throw new Error(`${outPath} contains verdict for ${row.answer_id} with mismatched prompt_sha256`);
    }
    if (row.verdict !== 0 && row.verdict !== 1) {
      throw new Error(`${outPath} contains invalid verdict for ${row.answer_id}: ${JSON.stringify(row.verdict)}`);
    }
    if (!done.has(row.answer_id)) {
      done.set(row.answer_id, row);
      if (!settledOkAnswers.has(row.answer_id)) {
        unledgeredSpentUsd += verdictUsageUsd(row.usage);
      }
    }
  }
  return { done, unledgeredSpentUsd };
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(120_000, Math.ceil(secs * 1000));
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.min(120_000, Math.max(0, at - Date.now()));
  return null;
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got ${value}`);
  }
}

export async function rejudgeCs1Answers(opts: RejudgeOptions): Promise<RejudgeSummary> {
  const keyless = Boolean(opts.upstream);
  if (!Number.isFinite(opts.capUsd) || opts.capUsd <= 0) {
    throw new Error(`--cap-usd must be a positive number, got ${opts.capUsd}`);
  }
  const concurrency = opts.concurrency ?? 8;
  assertPositiveInteger('--concurrency', concurrency);
  if (opts.limit !== undefined) assertPositiveInteger('--limit', opts.limit);
  if (!keyless) {
    if (!opts.paidWindow || !opts.paidWindow.trim()) {
      throw new Error('real provider calls require --paid-window <unit> and --cap-usd <n> (or pass --keyless-upstream <url> for tests)');
    }
  }
  const apiKey = keyless ? '' : (opts.apiKey ?? process.env.GEMINI_API_KEY ?? '');
  if (!keyless && !apiKey) {
    throw new Error('GEMINI_API_KEY is unset; cannot call real Gemini judge');
  }

  const inst = instrumentFor(CS1_REJUDGE_INSTRUMENT);
  const prompts = new Map<string, string>();
  const promptHashes = new Map<string, string>();
  for (const t of opts.targets) {
    assertCrossFamily(t.reader, CS1_REJUDGE_MODEL);
    const q = opts.questions.get(t.question_id);
    if (!q || !q.bg1) throw new Error(`missing BG1 question fields for ${t.question_id}`);
    const prompt = bg1JudgePrompt(q, t.text);
    prompts.set(t.answer_id, prompt);
    promptHashes.set(t.answer_id, sha256(prompt));
  }

  const resolvedOut = resolve(opts.outPath);
  const spendLedgerPath = resolve(opts.spendLedgerPath ?? defaultSpendLedgerPath(resolvedOut, opts.paidWindow, keyless));
  const windowLabel = (opts.paidWindow?.trim() || (keyless ? 'keyless' : 'paid'));
  mkdirSync(dirname(resolvedOut), { recursive: true });
  mkdirSync(dirname(spendLedgerPath), { recursive: true });

  const lockPaths = [...new Set([`${spendLedgerPath}.lock`, `${resolvedOut}.lock`])];
  const lockFds: Array<{ path: string; fd: number }> = [];
  try {
    for (const lp of lockPaths) {
      try {
        lockFds.push({ path: lp, fd: openSync(lp, 'wx', 0o600) });
      } catch {
        throw new Error(`lock file exists at ${lp}; another re-judge run may be active for this window or output`);
      }
    }

    const ledgerState = loadSpendLedger(spendLedgerPath);
    const existing = loadExistingVerdicts(resolvedOut, promptHashes, inst.sha256, keyless, ledgerState.settledOkAnswers);
    const pendingAll = opts.targets.filter(t => !existing.done.has(t.answer_id));
    const pending = opts.limit !== undefined ? pendingAll.slice(0, opts.limit) : pendingAll;

    let spentUsd = ledgerState.spentUsd + existing.unledgeredSpentUsd;
    let reservedUsd = 0;
    let newlyJudged = 0;
    let stoppedOnCap = false;
    let fatalError: Error | null = null;
    const failures: Array<{ answer_id: string; error: string }> = [];

    const appendLedger = (ev: SpendLedgerEvent) => {
      appendFileSync(spendLedgerPath, JSON.stringify(ev) + '\n');
    };

    const base = (opts.upstream ?? 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    const url = `${base}/v1beta/models/${CS1_REJUDGE_MODEL_NAME}:generateContent`;
    const fetchImpl = opts.fetchImpl ?? ((u, init) => globalThis.fetch(u, init));
    const maxAttempts = opts.maxAttempts ?? 5;
    const retryBaseMs = opts.retryBaseMs ?? 1500;
    const timeoutMs = opts.timeoutMs ?? 120_000;

    let cursor = 0;

    const judgeOne = async (target: Cs1AnswerTarget): Promise<void> => {
      const prompt = prompts.get(target.answer_id)!;
      const promptSha = promptHashes.get(target.answer_id)!;
      const reserve = estimateReservationUsd(prompt);
      const body = JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: CS1_REJUDGE_CONFIG.temperature,
          maxOutputTokens: CS1_REJUDGE_CONFIG.maxOutputTokens,
          thinkingConfig: { thinkingLevel: CS1_REJUDGE_CONFIG.thinkingLevel },
        },
      });
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (!keyless) headers['x-goog-api-key'] = apiKey;

      let lastErr = 'no attempt made';
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (stoppedOnCap || fatalError) return;
        if (spentUsd + reservedUsd + reserve > opts.capUsd) {
          stoppedOnCap = true;
          return;
        }
        const attemptId = randomUUID();
        reservedUsd += reserve;
        appendLedger({ kind: 'reserve', attempt_id: attemptId, answer_id: target.answer_id, paid_window: windowLabel, usd: reserve });

        let res: Response;
        let textBody: string;
        try {
          res = await fetchImpl(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
          textBody = await res.text();
        } catch (e) {
          // A timeout or transport failure after request dispatch may still have billed the provider: retain reservation.
          reservedUsd -= reserve;
          spentUsd += reserve;
          appendLedger({ kind: 'settle', attempt_id: attemptId, answer_id: target.answer_id, paid_window: windowLabel, status: 'timeout_or_error', usd: reserve });
          lastErr = `fetch failed: ${e instanceof Error ? e.message : String(e)}`;
          if (attempt < maxAttempts) {
            await new Promise(r => setTimeout(r, retryBaseMs * 2 ** (attempt - 1)));
            continue;
          }
          break;
        }

        if (!res.ok) {
          const settledUsd = res.status >= 500 ? reserve : 0;
          reservedUsd -= reserve;
          spentUsd += settledUsd;
          appendLedger({ kind: 'settle', attempt_id: attemptId, answer_id: target.answer_id, paid_window: windowLabel, status: 'http_error', usd: settledUsd });
          lastErr = `http ${res.status}: ${textBody.slice(0, 300)}`;
          if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404) {
            fatalError = new Error(`fatal judge API error (${res.status}): ${textBody.slice(0, 300)}`);
            return;
          }
          if (attempt < maxAttempts) {
            const waitMs = parseRetryAfterMs(res.headers.get('retry-after')) ?? Math.min(60_000, retryBaseMs * 2 ** (attempt - 1));
            await new Promise(r => setTimeout(r, waitMs));
            continue;
          }
          break;
        }

        let json: any;
        try {
          json = JSON.parse(textBody);
        } catch (e) {
          reservedUsd -= reserve;
          spentUsd += reserve;
          appendLedger({ kind: 'settle', attempt_id: attemptId, answer_id: target.answer_id, paid_window: windowLabel, status: 'invalid_json', usd: reserve });
          lastErr = `invalid JSON response: ${e instanceof Error ? e.message : String(e)}`;
          if (attempt < maxAttempts) {
            await new Promise(r => setTimeout(r, retryBaseMs * 2 ** (attempt - 1)));
            continue;
          }
          break;
        }

        const rawUsage = json?.usageMetadata;
        const promptTok = Number(rawUsage?.promptTokenCount);
        const outputTok = Number(rawUsage?.candidatesTokenCount ?? 0);
        const thoughtsTok = Number(rawUsage?.thoughtsTokenCount ?? 0);
        const cachedTok = rawUsage?.cachedContentTokenCount !== undefined ? Number(rawUsage.cachedContentTokenCount) : undefined;
        const hasVerifiedUsage = Boolean(
          rawUsage
          && Number.isFinite(promptTok) && promptTok > 0
          && Number.isFinite(outputTok) && outputTok >= 0
          && Number.isFinite(thoughtsTok) && thoughtsTok >= 0
          && (cachedTok === undefined || (Number.isFinite(cachedTok) && cachedTok >= 0)),
        );
        const usage: Cs1VerdictUsage = {
          prompt: hasVerifiedUsage ? promptTok : 0,
          output: hasVerifiedUsage ? outputTok : 0,
          thoughts: hasVerifiedUsage ? thoughtsTok : 0,
          ...(hasVerifiedUsage && cachedTok ? { cached: cachedTok } : {}),
        };
        const billedUsd = hasVerifiedUsage ? verdictUsageUsd(usage) : reserve;
        reservedUsd -= reserve;
        spentUsd += billedUsd;

        const cand = json.candidates?.[0];
        const finish: string | null = cand?.finishReason ?? null;
        const rawText = (cand?.content?.parts ?? [])
          .filter((p: any) => !p?.thought)
          .map((p: any) => String(p?.text ?? ''))
          .join('')
          .trim();

        if (!hasVerifiedUsage) {
          appendLedger({ kind: 'settle', attempt_id: attemptId, answer_id: target.answer_id, paid_window: windowLabel, status: 'missing_usage', usd: billedUsd });
          lastErr = 'missing or invalid usageMetadata in 200 response';
          if (attempt < maxAttempts) {
            await new Promise(r => setTimeout(r, retryBaseMs * attempt));
            continue;
          }
          break;
        }
        if (finish !== 'STOP') {
          appendLedger({ kind: 'settle', attempt_id: attemptId, answer_id: target.answer_id, paid_window: windowLabel, status: 'non_stop', usd: billedUsd });
          lastErr = `non-STOP finish (${finish ?? 'missing'}): ${rawText.slice(0, 200)}`;
          if (attempt < maxAttempts) {
            await new Promise(r => setTimeout(r, retryBaseMs * attempt));
            continue;
          }
          break;
        }
        const parsed = parseBg1Verdict(rawText);
        if (!parsed.ok) {
          appendLedger({ kind: 'settle', attempt_id: attemptId, answer_id: target.answer_id, paid_window: windowLabel, status: 'malformed', usd: billedUsd });
          lastErr = `malformed verdict (${parsed.reason}; finish=${finish}): ${rawText.slice(0, 200)}`;
          if (attempt < maxAttempts) {
            await new Promise(r => setTimeout(r, retryBaseMs * attempt));
            continue;
          }
          break;
        }

        appendLedger({ kind: 'settle', attempt_id: attemptId, answer_id: target.answer_id, paid_window: windowLabel, status: 'ok', usd: billedUsd });
        const row: Cs1VerdictRow = {
          schema: CS1_REJUDGE_SCHEMA,
          answer_id: target.answer_id,
          system: target.system,
          reader: target.reader,
          world: target.world,
          question_id: target.question_id,
          stratum: target.stratum,
          prompt_sha256: promptSha,
          instrument_id: inst.id,
          instrument_sha256: inst.sha256,
          judge_model: CS1_REJUDGE_MODEL,
          judge_config_sha256: CS1_REJUDGE_CONFIG_SHA256,
          execution_mode: keyless ? 'keyless' : 'paid',
          verdict: parsed.value === 1 ? 1 : 0,
          raw: rawText,
          finish,
          response_model: typeof json.modelVersion === 'string' ? json.modelVersion : null,
          usage,
        };
        appendFileSync(resolvedOut, JSON.stringify(row) + '\n');
        newlyJudged++;
        if (opts.onProgress && (newlyJudged % 50 === 0 || existing.done.size + newlyJudged === opts.targets.length)) {
          opts.onProgress({
            done: existing.done.size + newlyJudged,
            total: opts.targets.length,
            newlyJudged,
            spentUsd,
            failed: failures.length,
          });
        }
        return;
      }

      if (!stoppedOnCap && !fatalError) {
        failures.push({ answer_id: target.answer_id, error: lastErr });
      }
    };

    const worker = async () => {
      while (true) {
        if (stoppedOnCap || fatalError) return;
        const idx = cursor++;
        if (idx >= pending.length) return;
        await judgeOne(pending[idx]);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, pending.length)) }, () => worker()));

    if (fatalError) throw fatalError;
    return {
      total_targets: opts.targets.length,
      already_done: existing.done.size,
      newly_judged: newlyJudged,
      failed: failures.length,
      stopped_on_cap: stoppedOnCap,
      spent_usd: Math.round(spentUsd * 1e6) / 1e6,
      cap_usd: opts.capUsd,
      failures,
    };
  } finally {
    for (const l of lockFds.reverse()) {
      closeSync(l.fd);
      rmSync(l.path, { force: true });
    }
  }
}

const CLI_FLAGS = new Set(['--units-dir', '--out', '--spend-ledger', '--keyless-upstream', '--paid-window', '--cap-usd', '--concurrency', '--limit']);

export function parseCs1RejudgeArgs(argv: readonly string[]): {
  unitsDir: string;
  outPath: string;
  spendLedgerPath: string | undefined;
  upstream: string | null;
  paidWindow: string | null;
  capUsd: number;
  concurrency: number;
  limit: number | undefined;
} {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!CLI_FLAGS.has(flag)) throw new Error(`unknown argument: ${flag}`);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) throw new Error(`missing value for ${flag}`);
    values.set(flag, val);
    i++;
  }
  const unitsDir = values.get('--units-dir');
  const outPath = values.get('--out');
  if (!unitsDir || !outPath) {
    throw new Error('required flags: --units-dir <dir> --out <verdicts.ndjson>');
  }
  const spendLedgerPath = values.get('--spend-ledger');
  const upstream = values.get('--keyless-upstream') ?? null;
  const paidWindow = values.get('--paid-window') ?? null;
  const capRaw = values.get('--cap-usd');
  if (!upstream && capRaw === undefined) {
    throw new Error('real calls require explicit --cap-usd <n>');
  }
  const capUsd = Number(capRaw ?? CS1_REJUDGE_DEFAULT_CAP_USD);
  if (!Number.isFinite(capUsd) || capUsd <= 0) {
    throw new Error(`--cap-usd must be a positive number, got ${capRaw}`);
  }
  const concurrencyRaw = values.get('--concurrency');
  const concurrency = concurrencyRaw !== undefined ? Number(concurrencyRaw) : 8;
  assertPositiveInteger('--concurrency', concurrency);
  const limitRaw = values.get('--limit');
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
  if (limit !== undefined) assertPositiveInteger('--limit', limit);
  return { unitsDir, outPath, spendLedgerPath, upstream, paidWindow, capUsd, concurrency, limit };
}

if (import.meta.main) {
  let parsed: ReturnType<typeof parseCs1RejudgeArgs>;
  try {
    parsed = parseCs1RejudgeArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    console.error('usage: GBRAIN_EVALS_BG1_WORLD_END=2026-11-22 bun eval/runner/cs1-rejudge.ts --units-dir <dir> --out <verdicts.ndjson> (--keyless-upstream <url> | --paid-window <unit> --cap-usd <n>) [--spend-ledger <path>] [--concurrency 8] [--limit N]');
    process.exit(2);
  }
  const { unitsDir, outPath, spendLedgerPath, upstream, paidWindow, capUsd, concurrency, limit } = parsed;
  const { targets, worlds } = collectCs1Answers(unitsDir);
  const corpus = loadCorpus('bg1-dev', undefined, worlds, { keyless: Boolean(upstream) });
  const questions = new Map(corpus.questions.map(q => [q.id, q]));
  const summary = await rejudgeCs1Answers({
    targets,
    questions,
    outPath,
    spendLedgerPath,
    upstream,
    paidWindow,
    capUsd,
    concurrency,
    limit,
    onProgress: p => console.error(`[cs1-rejudge] ${p.done}/${p.total} done (+${p.newlyJudged}, failed=${p.failed}, list_usd=$${p.spentUsd.toFixed(4)})`),
  });
  console.log(JSON.stringify(summary, null, 2));
  if (summary.stopped_on_cap || summary.failed > 0) process.exit(1);
}
