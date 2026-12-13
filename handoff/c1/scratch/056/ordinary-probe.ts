import type { DoctorContext } from '/code/c1-056-crashers/src/commands/doctor/context.ts';
import { writeGateHoldAmbiguousEntry } from '/code/c1-056-crashers/src/commands/doctor/checks/write-gate-hold-ambiguous.ts';
const e=Object.assign(new Error('connection reset'),{code:'ECONNRESET'}); const engine={executeRaw:async()=>{throw e},getConfig:async()=>null,capabilities:new Set()};
try { console.log(await writeGateHoldAmbiguousEntry.run({engine,args:[],remote:true} as unknown as DoctorContext)) } catch (x) { console.log('threw same', x===e) }
