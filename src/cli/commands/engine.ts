/**
 * `gbrain engine`: pre-connect dispatch (engine-free), run by
 * handleCliOnly before the connectEngine() terminator. Moved verbatim from
 * src/cli.ts (refactor wave 1, W4 cli); the record lives in src/cli/command-table.ts.
 */
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';

// db-availability loop (engine-free by design — these must work when the
// DB is down; that is the point).
export async function run(args: string[]): Promise<void> {
  if (args[0] === 'shadow') {
    const { runEngineShadow } = await import('../../commands/engine-shadow.ts');
    setCliExitVerdict(await runEngineShadow(args.slice(1)));
    return;
  }
  if (args[0] === 'install') {
    // Fetches the opt-in Rust engine's program, or refuses the retired first one (retired-rust-engine.ts). Opens no brain.
    const { runEngineInstall } = await import('../../commands/engine-install.ts');
    setCliExitVerdict(await runEngineInstall(args.slice(1)));
    return;
  }
  if (args[0] === 'swap') {
    const { refuseRetiredEngineCommand } = await import('../../commands/engine-install.ts');
    setCliExitVerdict(refuseRetiredEngineCommand('engine swap', args, { out: console.log, err: console.error }));
    return;
  }
  if (args[0] === 'copy' || args[0] === 'compare') {
    const { runEngineCopy } = await import('../../commands/engine-copy.ts');
    setCliExitVerdict(await runEngineCopy(args[0], args.slice(1)));
    return;
  }
  if (args[0] === 'move' || args[0] === 'back') {
    const { runEngineMove } = await import('../../commands/engine-move.ts');
    setCliExitVerdict(await runEngineMove(args[0], args.slice(1)));
    return;
  }
  if (args[0] === 'backup' || args[0] === 'restore') {
    const { runEngineBackup } = await import('../../commands/engine-backup.ts');
    setCliExitVerdict(await runEngineBackup(args[0], args.slice(1)));
    return;
  }
  const { runEngineStatus } = await import('../../commands/engine-status.ts');
  const { getCliOptions } = await import('../../core/cli-options.ts');
  const cliBrain = getCliOptions().brain;
  const statusArgs = cliBrain && !args.includes('--brain') ? [...args, '--brain', cliBrain] : args;
  setCliExitVerdict(await runEngineStatus(statusArgs));
}
