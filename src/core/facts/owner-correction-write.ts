/**
 * The owner's own scoped-correction write as one transaction. On a managed brain only a coordinated write may change
 * facts, so the change is admitted as a request of its own and commits together with that request's receipt. The request
 * names the kind of change and the page the correction is about, never its words. Callers establish the owner's
 * confirmation first.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { UNATTRIBUTED_MEMORY_SLUG } from '../facts-fence.ts';
import { opError, type OperationContext } from '../ops/contract.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { beliefStreamSlugs, lockedBeliefBatch } from '../belief/writers.ts';
import { maintenanceTransaction, requestAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite } from '../persistence/context.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';

/** `factIds`: earlier facts the change ends. `ownBeliefs`: the change opens its own belief-ledger batch, under the publication it is given. */
export interface OwnerCorrectionChange { op: 'scoped_correction_save' | 'scoped_correction_undo'; entity: string | null; factIds?: number[]; ownBeliefs?: true }
export interface OwnerCorrectionPublication { publicationId: string; beliefReport: { appended: number } }

export async function ownerCorrectionTransaction<T>(engine: BrainEngine, sourceId: string, change: OwnerCorrectionChange,
  fn: (tx: BrainEngine, publication: OwnerCorrectionPublication) => Promise<T>): Promise<T> {
  const beliefReport = { appended: 0 };
  let publicationId: string = randomUUID();
  if (engine.capabilities && !engine.capabilities.has('raw_sql')) return maintenanceTransaction(engine, tx => fn(tx, { publicationId, beliefReport }));
  const recorded = async (tx: BrainEngine): Promise<T> => change.ownBeliefs ? fn(tx, { publicationId, beliefReport })
    : lockedBeliefBatch(tx, { sourceId, slugs: [...(change.entity ? [change.entity] : []), ...await beliefStreamSlugs(tx, 'facts', change.factIds ?? [])],
      op: change.op, remote: false, publicationId, report: beliefReport }, () => fn(tx, { publicationId, beliefReport }));
  const result = await managedPersistenceEnabled(engine)
    ? await admitted(engine, sourceId, change, (tx, requestId) => { publicationId = requestId; return recorded(tx); })
    : await maintenanceTransaction(engine, recorded);
  if (beliefReport.appended) await markBeliefCommits(engine, [publicationId]).catch(() => undefined);
  return result;
}

/** Runs `write` as one admitted request and commits it with that request's receipt. */
async function admitted<T>(engine: BrainEngine, sourceId: string, change: OwnerCorrectionChange, write: (tx: BrainEngine, requestId: string) => Promise<T>): Promise<T> {
  const { initializeLocalPersistence } = await import('../persistence/page-mutations.ts');
  const { submissionAuthority } = await import('../persistence/authority.ts');
  const { admitWriteInTransaction, completeWrite } = await import('../persistence/journal.ts');
  const ctx = { engine, sourceId, remote: false, config: { engine: engine.kind } as GBrainConfig, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  await initializeLocalPersistence(ctx);
  const slug = change.entity ?? UNATTRIBUTED_MEMORY_SLUG;
  const intent = { kind: change.op };
  return engine.transaction(async (tx) => {
    const locked = await tx.lockSourceRow(sourceId);
    const source = locked && !locked.archived ? await tx.readSourceIncarnation(sourceId) : null;
    if (!source) throw opError('source_changed', 'The correction\'s source is not active.', `Source ${sourceId} is archived or not registered, so nothing was written.`);
    const authority = await submissionAuthority({ ...ctx, engine: tx }, change.op, sourceId, source.incarnation, slug);
    const request = await admitWriteInTransaction(tx, { principal: authority.principal, operation: change.op, sourceId, sourceIncarnation: source.incarnation,
      slug, requestId: randomUUID(), callerIntent: intent, intent, authority });
    return withCoordinatedWrite(tx, [sourceId], async () => {
      const result = await write(tx, request.id);
      await completeWrite(tx, request, 'committed', { [change.op]: { source_id: sourceId } });
      return result;
    }, requestAttribution(request));
  });
}
