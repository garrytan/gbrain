/** `bun --preload` for the real CLI: signals its own process the nth time it reaches a crash seam (`GBRAIN_TEST_FAULT=<point>=<signal>=<n>`), after creating `GBRAIN_TEST_FAULT_FILE`. */
import { writeFileSync } from 'node:fs';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';

const [point, signal, nth] = (process.env.GBRAIN_TEST_FAULT ?? '').split('=');
let seen = 0;
if (point) installFaultHook(async reached => {
  if (reached !== point || ++seen !== Number(nth ?? 1)) return;
  writeFileSync(process.env.GBRAIN_TEST_FAULT_FILE!, point);
  process.kill(process.pid, signal as NodeJS.Signals);
  await Bun.sleep(50);
});
