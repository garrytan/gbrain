/**
 * #14386: autopilot embeds its own backlog without a question only up to the amount from ask-above.ts. Above it, or
 * without a price, it goes on importing for free and records that it waits, so that `gbrain doctor`, `gbrain autopilot
 * --status` and the next agent session can ask the user. Embedding the user starts himself is not affected.
 *
 * The record is a config row, for everything that opens the brain, and a file beside the autopilot lock, because nothing
 * else can open a PGLite brain while autopilot holds it. For the same reason the user's yes for such a brain is a file.
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Action, Notice } from './agent-output.ts';
import { askAboveReason, askAboveUsd, runsWithoutAsking } from './ask-above.ts';
import { formatUsdAmount } from './budget/format-usd.ts';
import { gbrainPath } from './config.ts';
import { readConsentPreapprovals } from './consent-preapproval.ts';
import { embedBackfillFix, planEmbedBackfill } from './embed-consent.ts';
import type { BrainEngine } from './engine.ts';
import { embedBackfillWorkerSurface } from './minions/embed-backfill-admission.ts';
import { resolveSpendPosture } from './spend-posture.ts';

export const AUTOPILOT_EMBED_WAIT_KEY = 'autopilot.embed_wait';
/** Autopilot repeats the record in each cycle. One older than this is left from an autopilot that no longer runs. */
const WAIT_IS_OLD_MS = 2 * 24 * 60 * 60_000;

export interface AutopilotEmbedWait {
  /** When it began to wait, and when it last found that it still has to (ISO). */
  since: string;
  at: string;
  files: number;
  est_usd: number | null;
  ask_above_usd: number;
}

const waitPath = () => join(gbrainPath(), 'autopilot-embed-wait.json');
const approvalPath = () => join(gbrainPath(), 'autopilot-embed-approved.json');

function parseWait(raw: string | null | undefined): AutopilotEmbedWait | null {
  if (!raw) return null;
  try {
    const wait = JSON.parse(raw) as AutopilotEmbedWait;
    return typeof wait.files === 'number' && Date.now() - Date.parse(wait.at) < WAIT_IS_OLD_MS ? wait : null;
  } catch { /* silent-read-ok: a damaged record is written again in the next cycle */ return null; }
}
function readFile(path: string): string | null {
  try { return readFileSync(path, 'utf-8'); } catch { /* silent-read-ok: no file means no wait and no approval */ return null; }
}
function removeFile(path: string): void {
  try { unlinkSync(path); } catch { /* not there */ }
}

/** What autopilot waits for: from the open brain, or without one from this host's file. */
export async function readAutopilotEmbedWait(engine: Pick<BrainEngine, 'getConfig'> | null): Promise<AutopilotEmbedWait | null> {
  return engine ? parseWait(await engine.getConfig(AUTOPILOT_EMBED_WAIT_KEY)) : hostAutopilotEmbedWait();
}
export function hostAutopilotEmbedWait(): AutopilotEmbedWait | null {
  return parseWait(readFile(waitPath()));
}

/** The user's yes on this host. `up_to_usd` null: no price was known, and he agreed to that. */
export function approveAutopilotEmbedding(up_to_usd: number | null): void {
  mkdirSync(gbrainPath(), { recursive: true });
  writeFileSync(approvalPath(), JSON.stringify({ at: new Date().toISOString(), up_to_usd }), { mode: 0o600 });
}
export function autopilotEmbeddingApproval(): { up_to_usd: number | null } | null {
  try {
    const approval = JSON.parse(readFile(approvalPath()) ?? 'null') as { up_to_usd?: unknown } | null;
    if (!approval || !('up_to_usd' in approval)) return null;
    return approval.up_to_usd === null || typeof approval.up_to_usd === 'number' ? { up_to_usd: approval.up_to_usd } : null;
  } catch { /* silent-read-ok: a damaged approval is no approval */ return null; }
}

/** May autopilot embed what waits in the whole brain now? If not, that is recorded, and logged when the wait begins. */
export async function autopilotMayEmbed(engine: BrainEngine): Promise<boolean> {
  const plan = await planEmbedBackfill(engine, {});
  const usd = await askAboveUsd(engine, 0);
  if (!plan.paid || plan.empty || runsWithoutAsking({ usd }, plan.est_usd)) {
    if (await engine.getConfig(AUTOPILOT_EMBED_WAIT_KEY) !== null) await engine.unsetConfig(AUTOPILOT_EMBED_WAIT_KEY);
    removeFile(waitPath());
    removeFile(approvalPath());
    return true;
  }
  const est = plan.est_usd;
  const preapproved = readConsentPreapprovals().paid?.max_usd_per_run;
  const approval = autopilotEmbeddingApproval();
  if (await resolveSpendPosture(engine) === 'tokenmax' || (est !== null && preapproved !== undefined && est <= preapproved)
    || (approval && (est === null || approval.up_to_usd === null || est <= approval.up_to_usd))) return true;
  // Without a count there is nothing to ask about; the next cycle counts again.
  if (plan.files === null) return false;
  const before = await readAutopilotEmbedWait(engine);
  const at = new Date().toISOString();
  const wait: AutopilotEmbedWait = { since: before?.since ?? at, at, files: plan.files, est_usd: est, ask_above_usd: usd };
  await engine.setConfig(AUTOPILOT_EMBED_WAIT_KEY, JSON.stringify(wait));
  try {
    mkdirSync(gbrainPath(), { recursive: true });
    writeFileSync(waitPath(), JSON.stringify(wait), { mode: 0o600 });
  } catch { /* the row is there for everything that opens the brain */ }
  if (!before) console.log(`[autopilot] ${autopilotEmbedWaitText(wait)} Yes: ${embedWaitFix(engine, wait).argv!.join(' ')}`);
  return false;
}

const count = (n: number) => `${n.toLocaleString('en-US')} file${n === 1 ? '' : 's'}`;
const cost = (wait: AutopilotEmbedWait) => wait.est_usd === null ? 'at an unknown price' : `for about ${formatUsdAmount(wait.est_usd)}`;

export function autopilotEmbedWaitText(wait: AutopilotEmbedWait): string {
  return `Autopilot waits for a yes before it embeds ${count(wait.files)} ${cost(wait)}. ${askAboveReason(wait.ask_above_usd)} Importing goes on for free. Until then search finds words in these files, but not meaning.`;
}

/** The yes. While autopilot holds a PGLite brain no other command can open it, so there autopilot itself embeds in its next cycle. */
export function embedWaitFix(engine: Pick<BrainEngine, 'kind'> | null, wait: AutopilotEmbedWait): Action {
  const user_message = `GBrain has imported ${count(wait.files)} that search can find by words, but not yet by meaning. Embedding them sends their text to your embedding provider ${cost(wait)}. OK to do it?`;
  if (engine && embedBackfillWorkerSurface(engine).status === 'worker_backed') {
    return { ...embedBackfillFix({ backlog: wait.files, verifyCheck: 'embeddings' }), why: autopilotEmbedWaitText(wait), user_message };
  }
  return {
    argv: ['gbrain', 'autopilot', 'embed', '--yes'], consent: ['paid'], actor: 'agent', requires_exclusive: false, user_message,
    why: `${autopilotEmbedWaitText(wait)} The command works while autopilot holds the brain; autopilot embeds in its next cycle.`,
    verify: { argv: ['gbrain', 'doctor', '--json', '--only', 'embeddings'] },
  };
}

export function autopilotEmbedWaitNotice(engine: BrainEngine, wait: AutopilotEmbedWait): Notice {
  const fix = embedWaitFix(engine, wait);
  return { code: 'autopilot_embed_wait', kind: 'ask', why: fix.why, user_message: fix.user_message!, fix };
}
