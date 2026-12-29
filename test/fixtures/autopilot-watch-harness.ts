/**
 * Fixture for test/autopilot-watch.test.ts. Usage: bun autopilot-watch-harness.ts <mode>, report interval 100 ms, quiet 300 ms.
 *   works   finishes an item every 20 ms for 1 s.
 *   waits   starts a step that finishes nothing for 1 s while the process answers.
 *   freezes finishes 7 of 40 items, then spins synchronously for 1.2 s (what a PGLite checkpoint that waits for itself does).
 *   waits-then-freezes answers for 1 s without finishing an item, then spins synchronously for 700 ms.
 *   idle    never starts a cycle.
 *   stuck   with `stop` after 1 s: finishes 7 of 40 items, then spins for good.
 *   busy    with `stop` after 1 s: spins for 3 s, but changes a file of the database folder (argv 3) every 100 ms.
 *   late    like busy, but the writes begin after 900 ms, and the next regular look at the files is far away.
 * Prints MOVED for each onMoved call and DONE at the end.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startAutopilotWatch } from '../../src/commands/autopilot-watch.ts';
import { createProgress } from '../../src/core/progress.ts';

const mode = process.argv[2]!;
const watch = startAutopilotWatch({ reportMs: mode === 'late' ? 10_000 : 100, quietMs: 300, onMoved: () => console.log('MOVED'), ...(process.argv[3] ? { stop: { afterMs: 1_000, dataDir: process.argv[3] } } : {}) });
const progress = createProgress({ mode: 'quiet' });
if (mode === 'idle') await Bun.sleep(700);
else {
  watch.cycleStarted();
  progress.start('import.files', 40);
  const items = mode === 'works' ? 40 : mode === 'freezes' || mode === 'stuck' ? 7 : 0;
  for (let i = 0; i < items; i++) { await Bun.sleep(25); progress.tick(); }
  if (mode.startsWith('waits')) await Bun.sleep(1_000);
  if (mode === 'waits-then-freezes') { console.log('FREEZE'); const end = Date.now() + 700; while (Date.now() < end); }
  if (mode === 'freezes') { await Bun.sleep(60); const end = Date.now() + 1_200; while (Date.now() < end); }
  if (mode === 'stuck') { await Bun.sleep(60); for (;;); }
  if (mode === 'busy' || mode === 'late') { await Bun.sleep(60); const end = Date.now() + 3_000; for (let next = mode === 'late' ? Date.now() + 900 : 0; Date.now() < end;) if (Date.now() >= next) { writeFileSync(join(process.argv[3]!, 'base', '1'), String(next)); next = Date.now() + 100; } }
  progress.finish();
  watch.cycleDone(true);
}
watch.dispose();
console.log('DONE');
