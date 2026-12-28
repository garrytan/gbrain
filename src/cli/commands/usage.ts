/**
 * `gbrain usage`: pre-connect dispatch (engine-free). Logic lives in
 * src/commands/usage.ts; the record lives in src/cli/command-table.ts.
 */
import { setCliExitVerdict, writeStdoutFinal } from '../../core/cli-force-exit.ts';
import { readStdinBounded } from '../../core/interaction.ts';
import { UsageLedgerError } from '../../core/usage-ledger/types.ts';

const USAGE_STDIN_MAX_BYTES = 64 * 1024 * 1024;

async function readUsageStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new UsageLedgerError('usage_contract_mismatch', 'usage ingest requires --file, --spool-dir, or piped stdin.', false);
  }
  const result = await readStdinBounded({ maxBytes: USAGE_STDIN_MAX_BYTES });
  if (result.kind === 'data') return result.text;
  if (result.kind === 'empty') return '';
  if (result.kind === 'timeout') {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      'usage ingest timed out waiting for stdin (pass --file, --spool-dir, or pipe NDJSON).',
      false,
    );
  }
  const detail = result.kind === 'error' ? result.error.message : result.kind;
  throw new UsageLedgerError(
    'usage_ledger_unavailable',
    `Failed to read usage ingest stdin: ${detail}`,
    true,
  );
}

export async function run(args: string[]): Promise<void> {
  const { runUsage } = await import('../../commands/usage.ts');
  const res = await runUsage(args, { readStdin: readUsageStdin });
  if (res.exitCode !== 0) setCliExitVerdict(res.exitCode);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.stdout) await writeStdoutFinal(res.stdout);
}
