import { appendFileSync, writeFileSync } from 'node:fs';
const root = '/code/garrytan/gbrain';
const scratch = '/var/tmp/c1/embed-first-boundary/';
const { RustEngine } = await import(`${root}/src/core/rust-engine.ts`);
const originalConnect = RustEngine.prototype.connect;
RustEngine.prototype.connect = async function (...args: unknown[]) {
  if (!this.databasePath.startsWith(scratch)) throw new Error('TRACE_SAFETY: database outside isolated scratch');
  return originalConnect.apply(this, args);
};
let sequence = 0;
for (const member of ['executeRaw', 'executeRawDirect']) {
  const original = RustEngine.prototype[member];
  Object.defineProperty(RustEngine.prototype, member, { configurable: true, writable: true, value: function (...args: unknown[]) {
    const ordinal = ++sequence;
    const phase = process.env.C1_TRACE_PHASE ?? 'unknown';
    const prefix = `${scratch}${phase}-raw-${String(ordinal).padStart(3, '0')}`;
    if (typeof args[0] === 'string') writeFileSync(`${prefix}.sql`, args[0]);
    const event = { ordinal, phase, member, databasePath: this.databasePath, sql: args[0], params: args[1], stack: new Error('RAW_CALL').stack };
    appendFileSync(`${scratch}${phase}-raw.jsonl`, `${JSON.stringify(event)}\n`);
    console.error(`TRACE_RAW ${ordinal} ${member} ${prefix}.sql\n${event.stack}`);
    return original.apply(this, args);
  }});
}
