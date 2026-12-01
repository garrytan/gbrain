/**
 * Child for test/shadow-replay-signal.test.ts: installs the CLI's process-wide signal handlers (as cli.ts does before it
 * dispatches), subscribes the replay command's stop handler, prints READY, and after a short wait prints how many
 * stops it saw and exits 0. A run whose handler the generic SIGTERM path overrides exits 143 before DONE.
 */
import { installSignalHandlers } from '../../src/core/process-cleanup.ts';
import { replayStopSignals } from '../../src/commands/engine-shadow-replay.ts';

installSignalHandlers();
let stops = 0;
const off = replayStopSignals(() => { stops += 1; console.log(`STOP ${stops}`); });
console.log('READY');
setTimeout(() => { off(); console.log(`DONE ${stops}`); process.exit(0); }, Number(process.argv[2] ?? 1500));
