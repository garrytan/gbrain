/**
 * secrets.on_write (file plane, so only the brain host's operator sets it): what every path that saves text does with a
 * credential in it. `off` (the default) saves the text as it was given, unscanned. `redact` and `block` hide it: a
 * remote page write follows write-secrets.ts, and text nobody can be asked to send again (a chat, a call, a captured
 * session, a profile import) is saved redacted under either. An unknown value, or a config file that can't be read (anything but
 * a missing one), counts as `block`. The scan before a Git push (secrets.on_push) doesn't depend on this.
 */
import { configPath, type GBrainConfig } from '../config.ts';
import { readConfigFileStrict } from '../gbrain-home-guard.ts';

export const ON_WRITE_KEY = 'secrets.on_write';
export const ON_WRITE_MODES = ['off', 'redact', 'block'] as const;
export type OnWrite = typeof ON_WRITE_MODES[number];

export function onWriteMode(): OnWrite {
  let cfg: GBrainConfig | null;
  try { cfg = readConfigFileStrict(configPath) as GBrainConfig | null; } catch { return 'block'; }
  const mode = cfg?.secrets?.on_write;
  if (mode == null) return 'off';
  return ON_WRITE_MODES.includes(mode as OnWrite) ? mode as OnWrite : 'block';
}

/** Whether text is scanned for credentials, and redacted, while it's saved. */
export function redactsWhileSaving(): boolean {
  return onWriteMode() !== 'off';
}
