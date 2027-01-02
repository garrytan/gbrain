/** Existing trusted core source entry points retain their ordinary result shapes. */
import { resolve } from 'node:path';
import { isOwnerOnlySourceConfig } from '../access/owner-only.ts';
import { ensureOwnerOnlyMarkTriggersAtRun } from '../access/owner-only-marks.ts';
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { msysToNativePath } from '../path-confine.ts';
import { defaultCloneDir, type AddSourceOpts, type SourceRow } from '../sources-ops.ts';
import { isInsideManagedClonesDir } from '../url-clone.ts';
import { googleTuningConfig } from '../google/source-config.ts';
import { runManagedSourceLifecycle, type SourceLifecycleInput } from './source-lifecycle.ts';
import { isValidSourceId } from '../source-id.ts';
import { chooseMeetingsRecord, meetingsSourceConfig } from '../meetings/source-add.ts';
import { slackSourceConfig } from '../slack/source-add.ts';
import { imessageSourceConfig } from '../imessage/source-add.ts';
import { appleContactsSourceConfig } from '../apple-contacts/source-add.ts';
import { countInitialFeedFlags, publishedWorksSourceConfig } from '../published-works/source-add.ts';
import { collectorSourceConfig } from '../connectors/collector-config.ts';
import { WRITE_ERROR_CODES, type WriteErrorCode } from './types.ts';

export function assertTopologyCommitted(result:Record<string,unknown>):void{
  if(result.state==='committed')return;
  const code=result.state==='failed'?String(result.write_error??'storage_error'):'write_pending';
  const error=new OperationError(code,'Source lifecycle has not committed.','Inspect the same request_id before submitting another lifecycle intent.');
  error.writeError=(WRITE_ERROR_CODES as readonly string[]).includes(code)?code as WriteErrorCode:'storage_error';
  error.writeRequest={request_id:String(result.request_id),state:result.state==='failed'?'failed':'recovering',retry_after_ms:result.state==='failed'?null:1000};
  throw error;
}
/** Normalize one caller intent without provider, database or canonical write work. */
export function managedSourceAddInput(opts:AddSourceOpts):SourceLifecycleInput{
  if(!isValidSourceId(opts.id))throw new OperationError('invalid_params','A valid explicit source ID is required.',
    'Pass a source id of 1-32 lowercase letters, digits and inner hyphens (for example "notes" or "acme-wiki").');
  const connectors=[opts.github,opts.google,opts.meetings,opts.slack,opts.imessage,opts.appleContacts,opts.publishedWorks,opts.collector].filter(Boolean).length;
  if(opts.remoteUrl&&opts.localPath||connectors>1||connectors&&(opts.remoteUrl||opts.localPath))
    throw new OperationError('invalid_params','Choose exactly one source location: path, remote URL, GitHub, Google, meetings, or Slack.',
      `Add source ${opts.id} with exactly one of a local path, a Git remote URL, or one connector (GitHub, Google, meetings, Slack).`);
  if(opts.cloneDir&&!opts.remoteUrl)throw new OperationError('invalid_params','cloneDir requires a remote URL.',
    `Drop the clone directory for source ${opts.id}, or pass it together with the Git remote URL it should clone.`);
  if(opts.force!==undefined&&typeof opts.force!=='boolean'||opts.federated!=null&&typeof opts.federated!=='boolean')
    throw new OperationError('invalid_params','force and federated must be boolean values.','Pass force and federated as true or false, or omit them.');
  let path=opts.localPath?resolve(msysToNativePath(opts.localPath)):undefined;
  let config:Record<string,unknown>=opts.federated==null?{}:{federated:opts.federated};
  if(opts.remoteUrl){path=resolve(opts.cloneDir??defaultCloneDir(opts.id));config={...config,remote_url:opts.remoteUrl,url_clone:true,...(isInsideManagedClonesDir(path)?{managed_clone:true}:{}),added_by_remote_caller:opts.addedByRemoteCaller===true};}
  if(opts.github){
    const gh=opts.github;path=resolve(msysToNativePath(gh.dir));
    config={kind:'github',gh_token_env:gh.tokenEnv,gh_handle:gh.handle,gh_scope:gh.scope,gh_repos:gh.repos.join(','),gh_involvement:gh.involvement,
      gh_managed:path===defaultCloneDir(`${opts.id}-github`),federated:opts.federated??true,
      ...(gh.appId!==undefined&&gh.appPemPath!==undefined?{gh_app_id:gh.appId,gh_app_pem_path:gh.appPemPath}:{}),
      ...(gh.appInstallId!==undefined?{gh_app_install_id:gh.appInstallId}:{})};
  }
  if(opts.google){
    const google=opts.google;path=resolve(msysToNativePath(google.dir));
    config={kind:'google',g_account:google.account,g_services:google.services.join(','),g_history_days:google.historyDays,
      ...googleTuningConfig(google),
      ...(google.access&&google.access!=='vault'?{g_access:google.access}:{}),...(google.tokenCommand?{g_token_command:google.tokenCommand}:{}),
      ...(google.tokenEnv?{g_token_env:google.tokenEnv}:{}),g_managed:path===defaultCloneDir(`${opts.id}-google`),federated:opts.federated??true};
  }
  if(opts.meetings){
    const choice=chooseMeetingsRecord(opts.id,opts.meetings.record,opts.meetings.dir);
    path=choice.dir??undefined;
    config=meetingsSourceConfig(opts.meetings,choice,opts.federated,true);
  }
  if(opts.slack){
    const choice=chooseMeetingsRecord(opts.id,opts.slack.record,opts.slack.dir,'slack');
    path=choice.dir??undefined;
    config=slackSourceConfig(opts.slack,choice,opts.federated,true);
  }
  if(opts.imessage){path=undefined;config=imessageSourceConfig(opts.imessage,opts.federated);}
  if(opts.collector){path=undefined;config=collectorSourceConfig(opts.collector,opts.federated);}
  if(opts.appleContacts){
    const choice=chooseMeetingsRecord(opts.id,opts.appleContacts.record,opts.appleContacts.dir,'apple-contacts');
    path=choice.dir??undefined;
    config=appleContactsSourceConfig(opts.appleContacts,choice,opts.federated,true);
  }
  if(opts.publishedWorks){
    if(countInitialFeedFlags(opts.publishedWorks)>0&&(!opts.publishedWorks.feeds||opts.publishedWorks.feeds.length===0)){
      throw new OperationError('invalid_params','Published-works feed flags require preflight feed resolution before source creation.',
        'Run gbrain sources add with --kind published-works so feeds are resolved and validated before persistence.');
    }
    const choice=chooseMeetingsRecord(opts.id,opts.publishedWorks.record,opts.publishedWorks.dir,'published-works');
    path=choice.dir??undefined;
    config=publishedWorksSourceConfig(opts.publishedWorks,choice,opts.federated,true);
  }
  return {operation:'add',sourceId:opts.id,path,name:opts.name,config,remoteUrl:opts.remoteUrl,
    createDirectory:!!(opts.github||opts.google||(opts.meetings||opts.slack||opts.appleContacts||opts.publishedWorks)&&path),requireGitContent:!!(path&&!opts.remoteUrl&&!opts.github&&!opts.google&&!opts.meetings&&!opts.slack&&!opts.imessage&&!opts.appleContacts&&!opts.publishedWorks&&!opts.collector&&!opts.force),...(opts.force?{allowDuplicateImport:true}:{}),requestId:opts.requestId,expectedIncarnation:opts.expectedIncarnation};
}
export async function addManagedSource(engine:BrainEngine,opts:AddSourceOpts):Promise<SourceRow>{
  const input=managedSourceAddInput(opts);
  const result=await runManagedSourceLifecycle(engine,input);
  assertTopologyCommitted(result);
  const [row]=await engine.executeRaw<SourceRow>('SELECT * FROM sources WHERE id=$1 AND incarnation=$2::uuid',[opts.id,result.source_incarnation]);
  if(!row)throw new OperationError('source_changed','The created source was subsequently removed.',
    `Source ${opts.id} committed and was then removed by another lifecycle change before it could be read. Check the registered sources before adding it again.`);
  if(isOwnerOnlySourceConfig(input.config))await ensureOwnerOnlyMarkTriggersAtRun(engine,true);
  return row;
}
