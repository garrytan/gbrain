import type { BrainEngine } from '../core/engine.ts';
import { MinionQueue } from '../core/minions/queue.ts';
import { currentSubmissionAuthority } from '../core/minions/submission-authority.ts';
import { NATIVE_BASELINE_SOURCES } from '../core/persistence/native-raw-baseline-runner.ts';
import { nativeBaselineHeader } from '../core/persistence/native-raw-baseline.ts';
import { digest } from '../core/persistence/digest.ts';

export async function runNativeRawBaseline(engine: BrainEngine, args: string[]): Promise<void> {
  const authority = currentSubmissionAuthority();
  if (authority && authority.kind !== 'application') throw new Error('Native baseline requires the existing local root operator.');
  if (args.includes('--help') || args.includes('-h')) {
    console.log('gbrain sources native-baseline start|resume|status [--source <approved-native-id>] [--json]\n'
      + 'Start/resume submits unbilled, sequential, source-local provider reads in the background. Run only after cutover verification and services resume.\n'
      + 'Status reports the stopped census, captured raw anchors, held pages, persisted retry time and immutable completion digest.\n'
      + 'No renderer, model, embedding, full sync, source cursor reset or credential relink runs in this path.');
    return;
  }
  const verb = args[0];
  if (!['start', 'resume', 'status'].includes(verb)) throw new Error('Use native-baseline start|resume|status [--source <id>] [--json].');
  let selected: string | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--source') { selected = args[++i]; if (!selected) throw new Error('--source requires an approved native id.'); }
    else if (args[i] !== '--json') throw new Error(`Unknown native-baseline argument: ${args[i]}`);
  }
  if (selected && !(NATIVE_BASELINE_SOURCES as readonly string[]).includes(selected)) throw new Error('Native baseline is restricted to the six approved sources.');
  const sources = selected ? [selected] : [...NATIVE_BASELINE_SOURCES];
  if (verb === 'status') {
    const statuses = [];
    for (const id of sources) {
      const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1 AND archived=false', [id]);
      const header = source ? await nativeBaselineHeader(engine, id, source.incarnation) : null;
      const reasons = source ? await engine.executeRaw<{ reason: string; count: number }>(`SELECT completed_keys->0->>'reason' AS reason,count(*)::int AS count
        FROM op_checkpoints WHERE op='native-raw-baseline-held' AND fingerprint LIKE $1
        GROUP BY completed_keys->0->>'reason' ORDER BY reason`, [`${id}:${source.incarnation}:%`]) : [];
      statuses.push({ source_id: id, status: !source ? 'source_unavailable' : !header ? 'not_started' : header.completed_at ? 'complete' : header.blocked ? 'held' : 'pending',
        total: header?.total ?? null, scanned: header?.scanned ?? 0, anchored: header?.anchored ?? 0,
        unresolved: header?.held ?? 0,
        census_binding_held: header?.census_binding_held ?? 0, held_reasons: reasons, retry_at: header?.retry_at ?? null,
        blocked: header?.blocked ?? null, completed_at: header?.completed_at ?? null, completion_sha256: header?.completion_sha256 ?? null });
    }
    console.log(JSON.stringify({ model_calls: 0, embedding_calls: 0, baseline_usd: 0, sources: statuses }, null, 2));
    return;
  }
  const submission = [];
  const sourceIncarnations: Record<string, string> = {};
  for (const id of sources) {
    const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1 AND archived=false', [id]);
    if (!source) throw new Error(`Approved source ${id} is unavailable.`);
    const [stopped] = await engine.executeRaw('SELECT fingerprint FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
      ['incremental-embedding-baseline', `${id}:${source.incarnation}`]);
    if (!stopped) throw new Error(`Source ${id} lacks the installed stopped baseline; no provider reads were queued.`);
    submission.push({ id, incarnation: source.incarnation, header: await nativeBaselineHeader(engine, id, source.incarnation) });
    sourceIncarnations[id] = source.incarnation;
  }
  const job = await new MinionQueue(engine).add('native-raw-baseline', { sourceIds: sources, sourceIncarnations },
    { queue: 'default', timeout_ms: 15 * 60_000, max_attempts: 3, idempotency_key: `native-baseline-start:${digest(submission)}` },
    { allowProtectedSubmit: true });
  console.log(JSON.stringify({ status: 'submitted', job_id: job.id, source_ids: sources,
    writes: 'raw-proof-checkpoints-only', provider_reads: true, model_calls: 0, embedding_calls: 0,
    next: ['gbrain', 'sources', 'native-baseline', 'status', '--json'] }));
}
