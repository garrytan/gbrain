/**
 * The one amount above which GBrain asks before it embeds: `sync.cost_gate_min_usd` (DB plane, default $0.50).
 * It counts for runs that start at once in this process: `gbrain sync`, `gbrain embed --stale` and
 * `features --auto-fix`. A queued job embeds what waits when a worker takes it, so it always asks.
 * `0` asks for every paid run, `off` never asks. It is a question, not a limit: nothing here stops a run that has
 * started to embed. An estimate that is unknown counts as above the amount unless it is `off`.
 */
import type { BrainEngine } from './engine.ts';
import { formatUsdAmount } from './budget/format-usd.ts';
import { readLine, type LineRead } from './interaction.ts';
import { parseUsdLimit } from './spend-posture.ts';

export const ASK_ABOVE_KEY = 'sync.cost_gate_min_usd';
const DEFAULT_ASK_ABOVE_USD = 0.5;
const STOP_ASKING = `gbrain config set ${ASK_ABOVE_KEY} off`;

export interface AskAbove {
  /** `Infinity` when the setting is `off`. */
  usd: number;
  /** Saves `off`: the "don't ask again" answer. */
  stopAsking: () => Promise<void>;
}

type ConfigReader = Pick<BrainEngine, 'getConfig'>;

/** `unreadable` is the amount used when the setting cannot be read; a missing or invalid value is the default. */
export async function askAboveUsd(engine: ConfigReader, unreadable = DEFAULT_ASK_ABOVE_USD): Promise<number> {
  try {
    return parseUsdLimit(await engine.getConfig(ASK_ABOVE_KEY), DEFAULT_ASK_ABOVE_USD, { allowZero: true });
  } catch {
    return unreadable;
  }
}

/** For the consent gate: a setting that cannot be read asks for every paid run. */
export async function askAboveFor(engine: ConfigReader & Pick<BrainEngine, 'setConfig'>): Promise<AskAbove> {
  return { usd: await askAboveUsd(engine, 0), stopAsking: () => engine.setConfig(ASK_ABOVE_KEY, 'off') };
}

export function runsWithoutAsking(ask: Pick<AskAbove, 'usd'>, estUsd: number | null | undefined): boolean {
  return ask.usd === Infinity || (typeof estUsd === 'number' && Number.isFinite(estUsd) && estUsd <= ask.usd);
}

export function askAboveReason(usd: number): string {
  return usd > 0 ? `GBrain asks when the estimate is above ${formatUsdAmount(usd)} or unknown (setting ${ASK_ABOVE_KEY}).`
    : `GBrain asks before every paid run (setting ${ASK_ABOVE_KEY}).`;
}

export const STOP_ASKING_HINT = `If the user does not want to be asked again, run: ${STOP_ASKING}`;

export interface AskToSpendOpts {
  /** Offers "yes, and don't ask again" and saves it. */
  stopAsking?: () => Promise<void>;
  readLine?: (opts: { prompt: string }) => Promise<LineRead>;
  note?: (line: string) => void;
}

/** One question at a terminal. `nobody` is EOF or no answer within the reader's five minutes. */
export async function askToSpend(question: string, opts: AskToSpendOpts = {}): Promise<'yes' | 'no' | 'nobody'> {
  const choices = opts.stopAsking ? "[y/N, a = yes and don't ask again]" : '[y/N]';
  const read = await (opts.readLine ?? readLine)({ prompt: `${question} ${choices} ` });
  if (read.kind !== 'line') return 'nobody';
  if (opts.stopAsking && /^a(lways)?$/i.test(read.text)) {
    const note = opts.note ?? ((line: string) => { process.stderr.write(`${line}\n`); });
    try {
      await opts.stopAsking();
      note(`[consent] Saved ${ASK_ABOVE_KEY} = off: gbrain sync and gbrain embed --stale no longer ask. Ask again: gbrain config unset ${ASK_ABOVE_KEY}`);
    } catch (e) {
      note(`[consent] This run goes ahead, but "don't ask again" could not be saved (${e instanceof Error ? e.message : String(e)}). Try: ${STOP_ASKING}`);
    }
    return 'yes';
  }
  return /^y(es)?$/i.test(read.text) ? 'yes' : 'no';
}
