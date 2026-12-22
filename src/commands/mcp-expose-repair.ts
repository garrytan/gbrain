/**
 * The repair command `gbrain mcp expose --status` prints. A sibling of
 * `mcp-expose.ts`, not of the receipt code: the CLI flag registry reads flags
 * out of every module a command imports, and other commands import
 * `serve-service.ts`.
 */
import type { ExposeReceipt } from '../core/serve-service.ts';

/** For a publish whose settings are not on record: every flag that changes what is published. */
export const PUBLISH_FLAGS_UNKNOWN = "gbrain can't tell which flags this server was published with, so when you publish again, pass the --port, --funnel, --surface, --enable-dcr, --no-tailscale and --no-service you used; a flag you leave out gets its default.";

/**
 * How to publish again with a receipt's own settings: the command, or no
 * command when the receipt does not hold a setting. A default is never guessed
 * for one: the default surface is `full`, which tokens issued for a narrower
 * server would gain. Surface `full` needs no `--surface`; the re-run keeps the
 * receipt's listing (`advertise`).
 */
export function exposeRepair(receipt: ExposeReceipt, defaultPort: number): { command: string | null; message: string } {
  const isSurface = (v: unknown): boolean => v === 'verbs' || v === 'core' || v === 'starter' || v === 'full';
  const missing: string[] = [];
  if (!isSurface(receipt.surface) || (receipt.advertise !== undefined && !isSurface(receipt.advertise))) missing.push('--surface');
  if (typeof receipt.enable_dcr !== 'boolean') missing.push('--enable-dcr');
  const flags: string[] = [];
  if (receipt.port !== defaultPort) flags.push(`--port ${receipt.port}`);
  if (receipt.mode === 'funnel') flags.push('--funnel');
  if (receipt.surface !== 'full' && !missing.includes('--surface')) flags.push(`--surface ${receipt.surface}`);
  if (receipt.enable_dcr === true) flags.push('--enable-dcr');
  if (!receipt.tailscale.binary && !receipt.tailscale.dns_name) flags.push('--no-tailscale');
  if (receipt.service.state === 'skipped') flags.push('--no-service');
  if (missing.length) {
    const known = flags.length ? ` It does record ${flags.join(' ')}.` : '';
    return { command: null, message: `The expose receipt does not say what was used for ${missing.join(', ')}, so there is no repair command.${known} When you publish again, pass every flag you used; a flag you leave out gets its default.` };
  }
  const command = ['gbrain mcp expose', ...flags, '--yes'].join(' ');
  return { command, message: `Fix the failed check, then publish again with the same settings: ${command}` };
}
