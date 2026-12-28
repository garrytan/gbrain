/**
 * gbrain batch: the opt-in Anthropic batch route's operator surface (#9820).
 *
 *   gbrain batch status [--source <id>] [--json]
 *   gbrain batch cancel <id>
 *   gbrain batch release <id> [--yes]
 *   gbrain batch pickup [--source <id>] [--wait <seconds>] [--json]
 *   gbrain batch allow <source-id> [--yes]
 *   gbrain batch revoke <source-id>
 *
 * Local owner CLI only (no MCP operation). `pickup` collects ended batches and
 * applies stored answers through extract_atoms' own code, capturing nothing
 * and calling no model, even when the phase is off. `--wait` polls every 30 s
 * up to one deadline, holding no cycle or page lock, and reopens the engine
 * for each poll so other commands can use a PGLite brain in between.
 */

import type { BrainEngine } from '../core/engine.ts';
import { RETENTION_WARNING, RETENTION_WARNING_VERSION, cancelBatch, pickupBatches, releaseBatch, type BatchLaneDeps, type PickupReport } from '../core/ai/batch/lane.ts';
import * as ledger from '../core/ai/batch/ledger.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';

export { BATCH_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';

export const BATCH_POLL_MS = 30_000;

export function printUsage(): void {
  process.stdout.write([
    'gbrain batch — the opt-in Anthropic batch route (half the per-token price, answers within a day)',
    '  status  [--source <id>] [--json]       batches with phase, source, request outcomes, money held and spent, next step',
    '  cancel  <id>                           ask Anthropic to cancel one batch; confirmed unbilled requests release their hold',
    '  release <id> [--yes]                   free an unconfirmed or quarantined batch: delete it at Anthropic, ask its requests again',
    '  pickup  [--source <id>] [--wait <s>]   collect ended batches and apply stored answers; spends nothing new',
    '  allow   <source-id> [--yes]            let a private source batch (prints the 29-day retention warning first)',
    '  revoke  <source-id>                    stop batching that private source',
    '',
    'Turn the route on: gbrain config set cycle.extract_atoms.route batch',
  ].join('\n') + '\n');
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
}

function nextStep(b: ledger.BatchRow): string {
  switch (b.state) {
    case 'in_progress': return 'waiting on Anthropic (usually within an hour, at most a day); gbrain batch pickup collects it';
    case 'ended': return 'answers are ready: gbrain batch pickup';
    case 'collected': return 'answers stored; gbrain batch pickup deletes the batch at Anthropic';
    case 'unknown_submission': return `the send did not confirm; gbrain batch pickup adopts it once Anthropic ends it, or after 25 hours with no match asks its requests again; gbrain batch release ${b.id} --yes does that now`;
    case 'quarantined': return `held: ${b.last_error ?? 'its results did not match its manifest'}; nothing is applied; gbrain batch release ${b.id} --yes deletes it at Anthropic and asks its requests again`;
    case 'preparing': return 'never sent (a crash before the send); its hold is kept until reviewed';
    default: return '';
  }
}

export async function batchStatus(engine: BrainEngine, args: string[]): Promise<void> {
  const rows = await ledger.listBatches(engine, { sourceId: flag(args, '--source') });
  const out = [];
  for (const b of rows) {
    out.push({ id: b.id, provider_batch_id: b.provider_batch_id, phase: b.phase, source_id: b.source_id, model: b.model, state: b.state,
      requests: b.request_count, outcomes: await ledger.attemptCounts(engine, b.id), reserved_usd: b.reserved_usd, settled_usd: b.settled_usd,
      created_at: b.created_at, expires_at: b.expires_at, last_error: b.last_error, next: nextStep(b) });
  }
  if (args.includes('--json')) { process.stdout.write(JSON.stringify({ batches: out, held_usd: await ledger.heldUsd(engine, flag(args, '--source') ?? null) }, null, 2) + '\n'); return; }
  if (out.length === 0) { process.stdout.write('No batches. Turn the route on with: gbrain config set cycle.extract_atoms.route batch\n'); return; }
  for (const b of out) {
    const counts = Object.entries(b.outcomes).map(([k, v]) => `${v} ${k}`).join(', ');
    process.stdout.write(`${b.id}  ${b.phase}  source=${b.source_id}  ${b.state}  ${b.requests} requests (${counts})  held $${b.reserved_usd.toFixed(4)}  spent $${b.settled_usd.toFixed(4)}\n`);
    if (b.next) process.stdout.write(`  next: ${b.next}\n`);
  }
}

export async function batchCancel(engine: BrainEngine, args: string[]): Promise<void> {
  const id = args[1];
  if (!id) { process.stderr.write('Usage: gbrain batch cancel <id>\n'); setCliExitVerdict(2); return; }
  const res = await cancelBatch(engine, id);
  if (!res.ok) { process.stderr.write(`gbrain batch cancel: ${res.reason}\n`); setCliExitVerdict(1); return; }
  process.stdout.write(`Asked Anthropic to cancel ${res.batch.id}. Requests it confirms unbilled release their hold when gbrain batch pickup collects the batch; those pages run again later.\n`);
}

export async function batchRelease(engine: BrainEngine, args: string[], deps?: BatchLaneDeps): Promise<void> {
  const id = args[1];
  if (!id) { process.stderr.write('Usage: gbrain batch release <id> [--yes]\n'); setCliExitVerdict(2); return; }
  const apply = args.includes('--yes');
  const res = await releaseBatch(engine, id, { apply, deps });
  if (!res.ok) { process.stderr.write(`gbrain batch release: ${res.reason}\n`); setCliExitVerdict(1); return; }
  const what = `${res.batch.id} (${res.batch.state}, ${res.requests} request(s), $${Math.max(res.batch.reserved_usd - res.batch.settled_usd, 0).toFixed(4)} held)`;
  if (!apply) {
    process.stdout.write(`Would release ${what}: ${res.batch.provider_batch_id ? 'delete it at Anthropic, ' : ''}free its hold and ask its requests again on a later run.` +
      (res.batch.state === 'unknown_submission' ? ' If Anthropic did receive it, those requests are paid twice.' : '') + `\nNothing changed. To release it: gbrain batch release ${res.batch.id} --yes\n`);
    return;
  }
  process.stdout.write(`Released ${what}. Its requests are asked again on a later run.\n`);
}

/** One pickup pass: collect, then apply stored answers for every source that has them. */
export async function pickupPass(engine: BrainEngine, sourceId: string | undefined, deps?: BatchLaneDeps): Promise<{ collected: PickupReport; applied: Record<string, number>; open: number }> {
  const collected = await pickupBatches(engine, { phase: 'extract_atoms', sourceId, deps });
  const sources = sourceId ? [sourceId] : await ledger.sourcesWithAnswers(engine, 'extract_atoms');
  const applied: Record<string, number> = {};
  const { runPhaseExtractAtoms } = await import('../core/cycle/extract-atoms.ts');
  for (const source of sources) {
    const result = await runPhaseExtractAtoms(engine, { sourceId: source, batchReplayOnly: true, _batchDeps: deps });
    applied[source] = Number(((result.details as Record<string, unknown> | undefined)?.model_batch as { applied?: number } | undefined)?.applied ?? 0);
  }
  const open = (await ledger.openBatches(engine, 'extract_atoms', sourceId ?? null)).filter(b => b.state === 'in_progress' || b.state === 'unknown_submission').length;
  return { collected, applied, open };
}

export async function batchPickup(connect: () => Promise<BrainEngine>, release: (engine: BrainEngine) => Promise<void>, args: string[], sleep: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)), deps?: BatchLaneDeps): Promise<void> {
  const sourceId = flag(args, '--source');
  const waitSeconds = Number(flag(args, '--wait') ?? 0);
  const deadline = Date.now() + (Number.isFinite(waitSeconds) && waitSeconds > 0 ? waitSeconds * 1000 : 0);
  let last: Awaited<ReturnType<typeof pickupPass>> | null = null;
  for (;;) {
    const engine = await connect();
    try { last = await pickupPass(engine, sourceId, deps); } finally { await release(engine); }
    if (last.open === 0 || Date.now() + BATCH_POLL_MS > deadline) break;
    await sleep(BATCH_POLL_MS);
  }
  if (args.includes('--json')) { process.stdout.write(JSON.stringify(last, null, 2) + '\n'); return; }
  const applied = Object.values(last!.applied).reduce((s, n) => s + n, 0);
  process.stdout.write(`Collected ${last!.collected.collected} batch(es), stored ${last!.collected.answers_stored} answer(s), applied ${applied}, settled $${last!.collected.settled_usd.toFixed(4)}.` +
    (last!.open ? ` ${last!.open} batch(es) still waiting on Anthropic.` : '') + '\n');
  for (const e of last!.collected.errors) process.stderr.write(`  ${e}\n`);
}

export async function batchAllow(engine: BrainEngine, args: string[]): Promise<void> {
  const sourceId = args[1];
  if (!sourceId) { process.stderr.write('Usage: gbrain batch allow <source-id> [--yes]\n'); setCliExitVerdict(2); return; }
  const incarnation = await ledger.sourceIncarnation(engine, sourceId);
  if (!incarnation) { process.stderr.write(`gbrain batch allow: no source ${sourceId}\n`); setCliExitVerdict(1); return; }
  process.stdout.write(`${RETENTION_WARNING}\nAllowing source ${sourceId} lets its private and owner-only text (transcripts included) go into batches.\n`);
  if (!args.includes('--yes')) { process.stdout.write(`Nothing changed. To allow it: gbrain batch allow ${sourceId} --yes\n`); return; }
  await ledger.setSourceGrant(engine, sourceId, incarnation, RETENTION_WARNING_VERSION);
  process.stdout.write(`Allowed. The grant holds for this source only as it exists now; a source deleted and recreated under the same id needs a fresh grant. Undo: gbrain batch revoke ${sourceId}\n`);
}

export async function batchRevoke(engine: BrainEngine, args: string[]): Promise<void> {
  const sourceId = args[1];
  if (!sourceId) { process.stderr.write('Usage: gbrain batch revoke <source-id>\n'); setCliExitVerdict(2); return; }
  const removed = await ledger.revokeSourceGrant(engine, sourceId);
  process.stdout.write(removed ? `Revoked. Private text from ${sourceId} no longer batches; requests already sent finish and are deleted at Anthropic once collected.\n` : `Source ${sourceId} had no batch grant.\n`);
}
