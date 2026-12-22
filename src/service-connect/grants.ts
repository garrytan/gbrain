/**
 * The owner's rules for connected services: which approved endpoint each
 * service has, and what one user, brain, client and account may call on it.
 * The file (~/.gbrain/services.json, 0600) names credentials, never holds one.
 */
import { existsSync } from 'node:fs';
import { gbrainPath } from '../core/config.ts';
import { assertSecureEndpoint, readPrivateText } from '../core/harness/credentials.ts';

export interface Principal { user: string; brain: string; client: string }
export interface ServiceGrant extends Principal { service: string; account: string; tools: string[] }
export interface GrantedService { name: string; url: string; account: string; tools: ReadonlySet<string> }

const MAX_BYTES = 256 * 1024;
const SERVICE_NAME = /^[a-z][a-z0-9-]{0,47}$/;
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= 256;

/**
 * The services this exact principal may use, read fresh on every call so an
 * edit reaches clients that are already running. No file means no grants; a
 * malformed file throws, so nothing is granted from a half-understood rule.
 */
export function grantedServices(who: Principal, path = gbrainPath('services.json')): Map<string, GrantedService> {
  const out = new Map<string, GrantedService>();
  if (!existsSync(path)) return out;
  const raw = JSON.parse(readPrivateText(path, MAX_BYTES)) as { version?: unknown; services?: unknown; grants?: unknown };
  if (raw?.version !== 1 || !Array.isArray(raw.services) || !Array.isArray(raw.grants)) throw new Error('expected version 1 with services and grants lists');
  const urls = new Map<string, string>();
  for (const s of raw.services as Array<Record<string, unknown>>) {
    if (typeof s?.name !== 'string' || !SERVICE_NAME.test(s.name) || !isText(s.url)) throw new Error('every service needs a lowercase name and a url');
    if (urls.has(s.name)) throw new Error(`service ${s.name} is listed twice`);
    assertSecureEndpoint(s.url);
    urls.set(s.name, s.url);
  }
  for (const g of raw.grants as Array<Partial<Record<keyof ServiceGrant, unknown>>>) {
    if (!g || ![g.user, g.brain, g.client, g.service, g.account].every(isText) || !Array.isArray(g.tools) || !g.tools.every(isText)) {
      throw new Error('every grant needs user, brain, client, service, account and a tools list');
    }
    const url = urls.get(g.service as string);
    if (!url) throw new Error(`a grant names the unknown service ${g.service}`);
    if (g.user !== who.user || g.brain !== who.brain || g.client !== who.client) continue;
    if (out.has(g.service as string)) throw new Error(`${who.client} has two grants for ${g.service}; keep one account per client`);
    out.set(g.service as string, { name: g.service as string, url, account: g.account as string, tools: new Set(g.tools as string[]) });
  }
  return out;
}
