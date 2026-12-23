import type { SourceLifecycleInput } from './source-lifecycle.ts';
export interface TopologyCloneRecovery {
  /** 2 for a reclone since #13737: a release that deletes the old checkout without asking what only it holds refuses the record. */
  version:1|2;kind:'clone';phase:'reserved'|'prepared'|'aborting';operation:'add'|'reclone';
  sourceId:string;incarnation:string;worktreeId:string;ownerHostId:string;ownerEpoch:string;
  target:string;stage:string;aside:string;beforeHash:string|null;afterHash:string|null;
  manifest:{digest:string;file_count?:number;files?:Record<string,string>;canonical_stamp?:string;scope?:'git'}|null;
  /** #6099: the manifest scope beforeHash and afterHash are computed in; absent on records older releases wrote (tree). */
  hashScope?:'git'|'tree';
  canonicalStamp:string;checkpoint:string|null;sourceRemoteUrl:string|null;input:SourceLifecycleInput;cloneBudget:number;
  stageIdentity?:{device:string;inode:string;birthNs:string};failureCode?:string;
}
