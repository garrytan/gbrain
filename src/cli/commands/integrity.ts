/**
 * `gbrain integrity`: pre-connect dispatch (engine-free), run by
 * handleCliOnly before the connectEngine() terminator. Moved verbatim from
 * src/cli.ts (refactor wave 1, W4 cli); the record lives in src/cli/command-table.ts.
 */

import { setCliExitVerdict } from '../../core/cli-force-exit.ts';

export async function run(args: string[]): Promise<void> {
  const { runIntegrity } = await import('../../commands/integrity.ts');
  const result = await runIntegrity(args);
  if (result?.errors) setCliExitVerdict(1);
}
