/**
 * A nightly replay the parent test kills by itself (test/shadow-replay-resume.serial.test.ts, "a hard crash"): it runs
 * the replay of the brain under GBRAIN_HOME with small import calls and SIGKILLs its own process inside the Rust import
 * call number `killAt`, after the PGLite copy received the rows inside its open transaction. The import intent stays
 * pending in seed-progress.json and the replay lock stays behind.
 *
 * argv: <home> <killAt>
 */
import { openReplayBrain, newWatch, replayDeps } from './shadow-replay-pieces-kit.ts';
import { runNightlyReplay } from '../../src/shadow/replay-run.ts';

const [, , home, killAt] = process.argv as [string, string, string, string];
const b = openReplayBrain(home);
const w = newWatch();
const deps = replayDeps(b, w, { seedOptions: { batchRows: 4 } });
const open = deps.openStore;
deps.openStore = async (addon, path) => {
  const store = await open(addon, path);
  const run = store.importRelation.bind(store);
  let n = 0;
  store.importRelation = async (...a: Parameters<typeof run>) => {
    if (++n === Number(killAt)) { process.stdout.write(`KILL ${n}\n`); process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    return run(...a);
  };
  return store;
};
await runNightlyReplay(deps);
process.stdout.write('FINISHED\n');
