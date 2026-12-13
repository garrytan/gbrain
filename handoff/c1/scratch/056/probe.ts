import type { DoctorContext } from '/code/c1-056-crashers/src/commands/doctor/context.ts';
import { legacyJobAuthorityEntry } from '/code/c1-056-crashers/src/commands/doctor/checks/legacy-job-authority.ts';
import { legacyTokenGrantsEntry } from '/code/c1-056-crashers/src/commands/doctor/checks/legacy-token-grants.ts';
import { unscopedMultiUserTokenEntry } from '/code/c1-056-crashers/src/commands/doctor/checks/unscoped-multi-user-token.ts';
import { memoryProposalsEntry } from '/code/c1-056-crashers/src/commands/doctor/checks/memory-proposals.ts';
import { autoChronicleEntry } from '/code/c1-056-crashers/src/commands/doctor/checks/auto-chronicle.ts';
import { wakeshiftEntry } from '/code/c1-056-crashers/src/commands/doctor/checks/wakeshift.ts';
import { writeGateHoldAmbiguousEntry } from '/code/c1-056-crashers/src/commands/doctor/checks/write-gate-hold-ambiguous.ts';
const refusal=Object.assign(new Error('not served'),{code:'engine_capability_missing'});
const e={executeRaw:async()=>{throw refusal},getConfig:async()=>null,capabilities:new Set()};
for(const entry of [legacyJobAuthorityEntry,legacyTokenGrantsEntry,unscopedMultiUserTokenEntry,memoryProposalsEntry,autoChronicleEntry,wakeshiftEntry,writeGateHoldAmbiguousEntry]){try{console.log(entry.name,await entry.run({engine:e,args:[],remote:true} as unknown as DoctorContext))}catch(error){console.log('THREW',entry.name,error)}}
