/**
 * secrets.on_write (file plane, so only the brain host's operator sets it): what every path that saves text does with a
 * credential in it. `off` (the default) saves the text as it was given, unscanned. `redact` and `block` hide it: a
 * remote page write follows write-secrets.ts, and text nobody can be asked to send again (a chat, a call, a captured
 * session, a profile import) is saved redacted under either. An unknown value, or a config file that exists and can't
 * be read, counts as `block`. The scan before a Git push (secrets.on_push) doesn't depend on this.
 */
import { existsSync } from 'node:fs';
import { configPath, loadConfigFileOnly } from '../config.ts';

export const ON_WRITE_KEY = 'secrets.on_write';
export const ON_WRITE_MODES = ['off', 'redact', 'block'] as const;
export type OnWrite = typeof ON_WRITE_MODES[number];

export function onWriteMode(): OnWrite {
  const cfg = loadConfigFileOnly();
  if (!cfg) return existsSync(configPath()) ? 'block' : 'off';
  const mode = cfg.secrets?.on_write;
  if (mode == null) return 'off';
  return ON_WRITE_MODES.includes(mode as OnWrite) ? mode as OnWrite : 'block';
}

/** Whether text is scanned for credentials, and redacted, while it's saved. */
export function redactsWhileSaving(): boolean {
  return onWriteMode() !== 'off';
}
