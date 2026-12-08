/**
 * `gbrain usage`: pre-connect dispatch (engine-free). Logic lives in
 * src/commands/usage.ts; the record lives in src/cli/command-table.ts.
 */
import { setCliExitVerdict, writeStdoutFinal } from '../../core/cli-force-exit.ts';

export async function run(args: string[]): Promise<void> {
  const { runUsage } = await import('../../commands/usage.ts');
  const res = await runUsage(args);
  if (res.exitCode !== 0) setCliExitVerdict(res.exitCode);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.stdout) await writeStdoutFinal(res.stdout);
}
