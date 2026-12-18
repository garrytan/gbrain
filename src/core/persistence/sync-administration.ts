import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { resolveSourceId } from '../source-resolver.ts';
import { currentVerifiedLocalWriter } from './identity.ts';
import { submissionAuthority } from './authority.ts';
import type { OperationContext } from '../ops/contract.ts';
import { validateSyncWireParams } from './sync-wire.ts';
import { retiredWireNotice } from '../wire-skew.ts';
import { readManagedMode } from './managed-mode.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';

/** Private CLI transport: wire fields can never manufacture a trust lane. */
export async function runAuthenticatedSyncSlice(engine: BrainEngine, params: Record<string,unknown>): Promise<Record<string,unknown>> {
  const verified=currentVerifiedLocalWriter();
  if(!verified||verified.remote||verified.principal.kind!=='local_cli')throw trustedCliRequired('Sync requires a current trusted CLI registration.');
  const wire=validateSyncWireParams(params);
  if(wire.ignored)console.error(retiredWireNotice(wire.ignored));
  const sourceId=await resolveSourceId(engine,wire.options.sourceId??null,wire.cwd,{skipLocalSignals:true});
  const [source]=await engine.executeRaw<{incarnation:string;archived:boolean}>('SELECT incarnation,archived FROM sources WHERE id=$1',[sourceId]);
  if(!source||source.archived)throw opError('source_changed','The selected sync source is unavailable.',
    `Source ${sourceId} is archived or missing, so nothing was synced. Choose an active source with --source, or ask the user to restore ${sourceId}.`,
    {fix:{argv:['gbrain','sources','list','--json'],consent:[],actor:'agent',why:'Lists sources with their archived state, read-only.',requires_exclusive:false}});
  await submissionAuthority({engine,remote:false,sourceId} as OperationContext,'submit_job',sourceId,source.incarnation,'__managed_sync_checkpoint__');
  const controller=new AbortController();
  const timer=wire.timeoutSeconds>0?setTimeout(()=>controller.abort(),wire.timeoutSeconds*1000):undefined;
  timer?.unref?.();
  let work:Promise<Record<string,unknown>>|undefined;
  const unregister=engine.registerBeforeDisconnect(async()=>{controller.abort();await work?.catch(()=>{});});
  try {
    work=(async()=>{
      if(!await readManagedMode(engine)) {
        const {performSync}=await import('../../commands/sync.ts');
        // Delegation bypasses runSync's inline embedding cost/config gate.
        // Preserve import-only publication; the owner drains accepted embeds.
        const result=await performSync(engine,{...wire.options,sourceId,noEmbed:true,signal:controller.signal});
        if(!wire.options.dryRun&&!wire.options.noEmbed&&result.added+result.modified>0 &&
          !await (await import('../company-brain/profile.ts')).getCompanyBrainProfile(engine,sourceId)) {
          (await import('../serve-sync-runner.ts')).scheduleDeferredSyncEmbeds(engine,sourceId);
        }
        return {...result,source_id:sourceId};
      }
      const {performManagedSync}=await import('./sync-run.ts');
      // #6543 C1: a CLI sync on a managed brain implies --no-pull (sync/managed-no-pull.ts); this lane is that CLI, delegated
      // before it could read the mode, so the owner applies the same rule and the CLI prints the same notice.
      const impliedNoPull=!wire.options.noPull&&!wire.options.dryRun;
      return {...await performManagedSync(engine,{...wire.options,...(impliedNoPull?{noPull:true}:{}),sourceId,signal:controller.signal},{maxPages:25,maxMs:1000}),
        source_id:sourceId,...(impliedNoPull?{implied_no_pull:true}:{})};
    })();
    return await work;
  } finally {if(timer)clearTimeout(timer);unregister();}
}
