/**
 * `unify-types` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';
import { UnrecoverableError } from '../errors.ts';
import { isValidSourceId } from '../../source-id.ts';
import { OperationError } from '../../ops/contract.ts';

/** The job a submitted `unify-types` is queued as. A worker from before #13393 never claims this name. */
export const CHECKED_UNIFY_TYPES_JOB = 'unify-types-checked';

const SETTINGS = ['target_pack', 'apply', 'source_id', 'sourceId'];
/** What the queue itself adds to a job's data (queue.ts, job-insight.ts). */
const QUEUE_FIELDS = ['__param_hash', '__opts_identity', '__submitter'];

/**
 * The source the job is limited to, or undefined for every source. A setting this job does not know, or a source that
 * does not exist, stops the job: running without the limit would change every source (#13393).
 */
async function jobSource(engine: BrainEngine, data: Record<string, unknown>): Promise<string | undefined> {
  const unknown = Object.keys(data).filter(key => !SETTINGS.includes(key) && !QUEUE_FIELDS.includes(key));
  if (unknown.length) throw new UnrecoverableError(`unify-types: unknown setting ${unknown.map(key => `'${key}'`).join(', ')}; it takes target_pack, apply and source_id. No page was changed.`);
  const named = [data.source_id, data.sourceId].filter(value => value !== undefined);
  if (!named.length) return undefined;
  const [source] = named;
  if (named.some(value => value !== source)) throw new UnrecoverableError('unify-types: source_id and sourceId name different sources; pass source_id only. No page was changed.');
  if (!isValidSourceId(source) || !await engine.getSource(source)) {
    throw new UnrecoverableError(`unify-types: no source ${JSON.stringify(source)}; run \`gbrain sources list\` for the names, or leave source_id out to migrate every source. No page was changed.`);
  }
  return source;
}

/**
 * v0.42 type-unification (T10): unify-types PROTECTED handler. Pack-upgrade
 * migration that retypes 25K+ pages, creates alias rows, converts edge-
 * shaped pages to link rows, AND flips the active pack at end of run.
 * manual_only via src/core/onboard/render.ts:MANUAL_ONLY_PROTECTED_JOBS.
 * Dry-run preview: `gbrain jobs submit unify-types --params
 * '{"target_pack":"gbrain-base-v2"}' --follow` (`jobs submit` opts protected
 * names in itself); apply with '{"target_pack":"gbrain-base-v2","apply":true}'.
 * `source_id` limits the job to one source.
 */
export function makeUnifyTypesHandler(engine: BrainEngine): MinionHandler {
  return async (job) => {
    const { runUnifyTypes } = await import('../../schema-pack/unify-types-handler.ts');
    const data = (job.data ?? {}) as {
      target_pack?: string;
      apply?: boolean;
    };
    if (!data.target_pack) {
      throw new Error(`unify-types: missing required 'target_pack' parameter`);
    }
    const sourceId = await jobSource(engine, data);
    const ctx = {
      engine,
      cfg: null,
      remote: false,
    } as unknown as import('../../operations.ts').OperationContext;
    // #5634: a managed-brain refusal is deterministic; dead-letter it on the
    // first attempt instead of burning every retry.
    return await runUnifyTypes(ctx, {
      target_pack: data.target_pack,
      // #1575: default matches the handler interface's "Default false
      // (dry-run)" — a destructive one-shot migration must be opted into
      // with apply:true (the onboard remediation + the printed migration
      // command both carry it explicitly).
      apply: data.apply ?? false,
      sourceId,
      onProgress: (msg: string) => {
        job.updateProgress({ phase: 'unify-types', message: msg }).catch(() => {});
        process.stderr.write(msg + '\n');
      },
    }).catch((error: unknown) => {
      if (error instanceof OperationError && error.code === 'writer_coordinator_required') {
        throw new UnrecoverableError(`${error.code}: ${error.message}`);
      }
      throw error;
    });
  };
}
