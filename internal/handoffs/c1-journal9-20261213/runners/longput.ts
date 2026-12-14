// Scratch preload (not committed): delays the consumer's preparation so a claim renewal must run.
import { installFaultHook } from '/code/wt-c1-journal/src/core/persistence/fault-points.ts';
import { appendFileSync } from 'node:fs';
const delay = Number(process.env.PROBE_PREP_DELAY_MS ?? 0);
const every = process.env.PROBE_PREP_DELAY_EVERY === '1';
let n = 0;
const log = (s: string) => process.env.PROBE_LONG_LOG && appendFileSync(process.env.PROBE_LONG_LOG, `${new Date().toISOString()} ${s}\n`);
installFaultHook(async (point: string, detail: any) => {
  if (point !== 'consumer:preparing') return;
  n++; log(`preparing #${n} write=${detail?.writeId}`);
  if (delay && (every || n === 1)) { await new Promise(r => setTimeout(r, delay)); log(`preparing #${n} delay done aborted=${detail?.signal?.aborted} reason=${JSON.stringify(detail?.signal?.reason ?? null)}`); }
});
