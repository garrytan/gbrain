/**
 * `import` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { opError } from '../../ops/contract.ts';
import type { MinionHandler } from '../types.ts';
import { withEmbedRunBreaker } from '../../embed-run-breaker.ts';

export function makeImportHandler(engine: BrainEngine): MinionHandler {
  return async (job) => {
    // import.ts Core extraction deferred (import has parallel workers +
    // checkpointing; the typed-API split lands in W7 of the fix-wave).
    // W0 (Tier-1 #5): runImport no longer contains ANY process.exit — all
    // five preflight sites throw typed ImportAbortError, which this
    // handler's catch converts to a normal failJob. No worker-kill risk.
    const { runImport } = await import('../../../commands/import.ts');
    const importArgs: string[] = [];
    if (job.data.dir) importArgs.push(String(job.data.dir));
    if (job.data.noEmbed) importArgs.push('--no-embed');
    // Kept here, because the database can stay away for the rest of the run too, and any other error would run the job again.
    let unknown: string | undefined;
    const result = await withEmbedRunBreaker(() => runImport(engine, importArgs, { signal: job.signal, sourceId: typeof job.data.sourceId === 'string' ? job.data.sourceId : undefined,
      onOutcomeUnknown: message => { unknown ??= message; } })).catch((error: unknown) => { if (!unknown) throw error; return null; });
    if (unknown || !result) {
      throw opError('write_outcome_unknown', `${result ? `${result.imported} file(s) imported, ${result.errors} failed. ` : ''}${unknown}`,
        'gbrain does not run this import again by itself, because that could pay for embeddings twice. If the user agrees, submit the same import again; it skips every file already saved.',
        { reason: 'paid_call_unanswered', retryable: false });
    }
    if (result.errors > 0) {
      throw new Error(`Import failed for ${result.errors} file(s); fix rejected documents and retry the job.`);
    }
    return { imported: true, ...(result.pending ? { pending: result.pending } : {}) };
  };
}
