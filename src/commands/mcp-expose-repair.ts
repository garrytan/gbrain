/**
 * The repair command `gbrain mcp expose --status` prints. A sibling of
 * `mcp-expose.ts`, not of the receipt code: the CLI flag registry reads flags
 * out of every module a command imports, and other commands import
 * `serve-service.ts`.
 */
import { readFileSync } from 'node:fs';
import type { ExposeReceipt } from '../core/serve-service.ts';

/** For a publish whose settings are not on record: every flag that changes what is published. */
export const PUBLISH_FLAGS_UNKNOWN = "gbrain can't tell which flags this server was published with, so when you publish again, pass the --port, --funnel, --surface, --enable-dcr, --no-tailscale and --no-service you used; a flag you leave out gets its default.";

const SURFACES: readonly unknown[] = ['verbs', 'core', 'starter', 'full'];
const SERVICE_STATES: Record<ExposeReceipt['service']['state'], true> = { running: true, loaded: true, stopped: true, 'not-installed': true, manual: true, unknown: true, skipped: true };

/** What the installed wrapper serves with; null when it is missing, unreadable or not one gbrain wrote. */
function wrapperSettings(path: string): { port: number; surface: string; enableDcr: boolean } | null {
  let line: string;
  try {
    line = readFileSync(path, 'utf-8').split('\n').findLast(l => l.startsWith('exec ')) ?? '';
  // silent-read-ok: null matches no receipt, so the repair command is withheld
  } catch { return null; }
  const port = / --port (\d+)(?: |$)/.exec(line)?.[1];
  const surface = / --surface ([a-z]+)(?: |$)/.exec(line)?.[1];
  return port && surface ? { port: Number(port), surface, enableDcr: / --enable-dcr(?: |$)/.test(line) } : null;
}

/** The live handler for the receipt's port: its Funnel flag, `absent` when there is none, `unknown` when it could not be read. */
export type LiveFunnel = boolean | 'absent' | 'unknown';

/**
 * How to publish again with a receipt's own settings: the command, or no
 * command when the receipt does not hold a setting, or when the installed
 * wrapper (port, surface, DCR) or the live handler (Funnel) says otherwise or
 * could not be read. A default is never guessed: the
 * default surface is `full`, which tokens issued for a narrower server would
 * gain, and leaving out `--no-tailscale` publishes on the tailnet. Surface
 * `full` needs no `--surface`; the re-run keeps the receipt's listing
 * (`advertise`).
 */
export function exposeRepair(receipt: ExposeReceipt, o: { defaultPort: number; wrapperPath: string; liveFunnel: LiveFunnel }): { command: string | null; message: string } {
  const absent: string[] = [];
  const differs: string[] = [];
  const managed = receipt.service.state !== 'skipped';
  const receiptSettings = { port: receipt.port, surface: receipt.surface, enableDcr: receipt.enable_dcr };
  const installed = managed ? wrapperSettings(o.wrapperPath) : receiptSettings;
  const local = receipt.tailscale.binary === null && receipt.tailscale.dns_name === null && !receipt.public_url.startsWith('https://') && receipt.mode === 'tailnet';
  const viaTailscale = !!receipt.tailscale.binary?.trim() && !!receipt.tailscale.dns_name?.trim() && receipt.public_url.startsWith('https://');
  if (!Number.isInteger(receipt.port) || receipt.port < 1 || receipt.port > 65535) absent.push('--port');
  else if (installed?.port !== receipt.port) differs.push('--port');
  if (receipt.mode === 'funnel' && (o.liveFunnel === false || o.liveFunnel === 'unknown')) differs.push('--funnel');
  if (!SURFACES.includes(receipt.surface) || (receipt.advertise !== undefined && !SURFACES.includes(receipt.advertise))) absent.push('--surface');
  else if (installed?.surface !== receipt.surface) differs.push('--surface');
  if (typeof receipt.enable_dcr !== 'boolean') absent.push('--enable-dcr');
  else if (installed?.enableDcr !== receipt.enable_dcr) differs.push('--enable-dcr');
  if (!local && !viaTailscale) absent.push('--no-tailscale');
  if (!Object.hasOwn(SERVICE_STATES, receipt.service.state)) absent.push('--no-service');
  if (absent.length || differs.length) {
    const why = [
      ...(absent.length ? [`The expose receipt does not say what was used for ${absent.join(', ')}.`] : []),
      ...(differs.length ? [`What the expose receipt says about ${differs.join(', ')} does not match what is installed, or that could not be checked.`] : []),
    ].join(' ');
    return { command: null, message: `${why} So there is no repair command. ${PUBLISH_FLAGS_UNKNOWN}` };
  }
  const flags: string[] = [];
  if (receipt.port !== o.defaultPort) flags.push(`--port ${receipt.port}`);
  if (receipt.mode === 'funnel') flags.push('--funnel');
  if (receipt.surface !== 'full') flags.push(`--surface ${receipt.surface}`);
  if (receipt.enable_dcr) flags.push('--enable-dcr');
  if (local) flags.push('--no-tailscale');
  if (!managed) flags.push('--no-service');
  const command = ['gbrain mcp expose', ...flags, '--yes'].join(' ');
  return { command, message: `Fix the failed check, then publish again with the same settings: ${command}` };
}
