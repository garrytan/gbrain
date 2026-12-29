/** What `google/<source>.json`, beside a brain of the opt-in rust-next engine, has of a Google source: its settings and how far it has read. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGoogleSourceConfig } from '../google/source-config.ts';
import type { GoogleService } from '../google/types.ts';
import { opError } from '../ops/contract.ts';

/** `t:` a thread, `c:` a contact, `e:` an event, each with Google's own id. */
export interface Waiting { k: string; tries?: number; at?: number; why?: string; /** Google's list didn't name it, so it goes if it can't be fetched either. */ unlisted?: true }
export interface GoogleSettings {
  /** As the other engines keep them in the source: `g_account`, `g_services`, and so on. */
  config: Record<string, unknown>;
  /** Codes and passwords in mail aren't saved. */
  redact_credentials?: boolean;
  gmail?: { history: string; since: number; read: number };
  contacts?: { token: string | null; fields: string; groups?: Record<string, string> };
  /** `since`: how far back it was listed. */
  calendar?: { token: string | null; id: string; since: number; horizon?: number };
  /** Those whose pages have to be compared with a complete list again, because too many would have gone. */
  again?: GoogleService[];
  waiting?: Waiting[];
  last?: GoogleRun;
}
export interface GoogleRun { at: string; saved: number; deleted: number; waiting: number; failing: Array<{ item: string; why: string }>; errors: Record<string, string>; notes: string[] }

export const googleSettingsFile = (dir: string, source: string) => join(dir, 'google', `${source}.json`);
export function googleSettings(dir: string, source: string): GoogleSettings | null {
  const file = googleSettingsFile(dir, source);
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')) as GoogleSettings; } catch { throw opError('config_error', `${file} can't be read, so nothing was taken from Google for ${source}.`, 'Correct it. To read everything again, keep only its config.'); }
}

/** Each Google source with its account, for `gbrain google status`. */
export const linkedGoogle = (dir: string) => (existsSync(join(dir, 'google')) ? readdirSync(join(dir, 'google')) : []).filter(f => f.endsWith('.json')).sort().map(f => {
  const id = f.slice(0, -5), { account, services } = parseGoogleSourceConfig(googleSettings(dir, id)!.config, '');
  return { id, account, services };
});
