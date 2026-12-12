import { rustRefusal, rustMemberCapability } from '/var/tmp/p8/wt/test/engine-parity/rust-arm.ts';
for (const m of ['acquireCycleLock','refreshCycleLock','releaseCycleLock','readCycleLocks','deleteCycleLock','deleteCycleLockIfStale','listSourceLocalPaths','transaction']) console.log(m, rustMemberCapability(m), rustRefusal(m));
