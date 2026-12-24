/** The Signal collector process as the tests start it: with the made-up signal-cli and short waits. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCollector } from '../../src/core/messages/child.ts';

writeFileSync(join(process.env.MADE_UP_SIGNAL!, 'child'), String(process.pid));
process.exit(await runCollector({ signal: JSON.parse(process.env.MADE_UP!) }));
