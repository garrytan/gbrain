/** A stop is handled while nothing is held, and the same turn of the event loop then goes on into a held part, as `backup --out` does. */
import { mkdirSync, rmSync } from 'node:fs';
import { holdStops, throwIfStopped, watchStops } from '../../src/core/custody/stop.ts';
import { installSignalHandlers } from '../../src/core/process-cleanup.ts';

const [signal, folder] = process.argv.slice(2) as [NodeJS.Signals, string];
installSignalHandlers();
watchStops();
const handled = new Promise<void>(resume => { process.on(signal, () => resume()); });
process.kill(process.pid, signal);
await handled;
await holdStops('files', async () => { mkdirSync(folder); try { await throwIfStopped(); } finally { rmSync(folder, { recursive: true }); } });
