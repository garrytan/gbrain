/** X among the collectors (`../connectors/collectors.ts`): what the owner chose, the key, and the run. */
import { VERSION } from '../../version.ts';
import type { ConnectorFetch } from '../connectors/client.ts';
import { connectorSignInWorked, SIGN_INS_LOCKED } from '../connectors/credentials.ts';
import { CollectorStoppedError, type Collector, type CollectorRun, type CollectorSettings, type CollectorSourceSpec } from '../connectors/saving.ts';
import { CredentialError } from '../creds/errors.ts';
import { opError } from '../ops/contract.ts';
import { xApi, XAccountUnavailableError } from './client.ts';
import { collectX, X_BEGAN, type XSettings } from './collect.ts';
import { xKey, xNotConnected, xOperationError } from './key.ts';
import { X_STREAMS, type XStream } from './types.ts';
import { XUsage, X_POST_USD, X_USER_USD } from './usage.ts';

export interface XDeps { token?: string; usage?: XUsage; fetchImpl?: ConnectorFetch; now?: () => number; sleep?: (ms: number) => Promise<void>; minDelayMs?: number }

const connect = (token: string, usage: XUsage, deps: XDeps) => xApi({
  token, usage, userAgent: `gbrain/${VERSION} (+https://github.com/garrytan/gbrain)`,
  ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.minDelayMs !== undefined ? { minDelayMs: deps.minDelayMs } : {}),
});

/** Of a run, the settings as they were saved. What is missing has its usual value. */
export function xSettings(settings: CollectorSettings): XSettings {
  const time = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : null);
  const streams = Array.isArray(settings.streams) ? X_STREAMS.filter(s => (settings.streams as readonly string[]).includes(s)) : X_STREAMS;
  return {
    timezone: typeof settings.timezone === 'string' ? settings.timezone : null,
    streams, start: { posts: time(settings.start), mentions: time(settings.mentions_start) },
  };
}

async function collect(run: CollectorRun, deps: XDeps = {}) {
  let token: string | null;
  try { token = deps.token ?? xKey(); } catch (error) {
    if (error instanceof CredentialError && error.code === 'vault_key_unavailable') throw new CollectorStoppedError({ reason: 'failing', message: `x: ${SIGN_INS_LOCKED}` });
    throw error;
  }
  if (!token) throw new CollectorStoppedError({ reason: 'signed_out', message: 'x: no key of an app at X is saved (gbrain connectors auth x --token -)' });
  const usage = deps.usage ?? new XUsage();
  const settings = xSettings(run.source.settings);
  if (settings.streams.every(s => !run.position(s))) process.stderr.write(`[x] ${run.source.id}: ${readsFirst('this run', settings, usage)}\n`);
  return collectX(connect(token, usage, deps), run, settings,
    { ...(deps.now ? { now: deps.now } : {}), ...(deps.token ? {} : { accepted: () => connectorSignInWorked('x') }) });
}

/** For the owner, before it costs him anything. */
function readsFirst(who: string, { streams, start }: XSettings, usage: XUsage): string {
  const what = streams.map(s => {
    const from = start[s];
    if (from === null) return s === 'posts' ? 'the newest 3,200 posts of the account' : 'the newest 800 mentions of it';
    return `${s === 'posts' ? 'the posts of the account' : 'the mentions of it'} since ${from === X_BEGAN ? 'the beginning' : new Date(from).toISOString().slice(0, 10)}`;
  }).join(' and ');
  const limit = usage.report().limit;
  return `${who} reads ${what}, as far as X gives them, with the posts they answer or quote and the names of their authors. X charges the owner of the key about $${X_POST_USD} a post and $${X_USER_USD} a person. `
    + (limit === null ? 'There is no limit in dollars; --limit-usd sets one.' : `It stops at your limit of $${limit} a month.`);
}

const FLAGS = ['account', 'timezone', 'start', 'mentions-start', 'streams', 'limit-usd'] as const;
const wrong = (message: string, suggestion: string) => opError('invalid_params', message, suggestion);

/** Undefined: not given. Null: no limit. */
function limitOf(flags: Readonly<Record<string, string>>): number | null | undefined {
  const limit = flags['limit-usd'];
  if (limit === undefined) return undefined;
  const dollars = limit === 'none' ? null : Number(limit);
  if (dollars !== null && !(dollars > 0 && Number.isFinite(dollars))) throw wrong('--limit-usd must be dollars a month.', 'Pass a number such as 50, or none for no limit.');
  return dollars;
}

/** The limit is for the key and not for the source, so it is set only once the source is there. */
function added(flags: Readonly<Record<string, string>>, source: { settings: CollectorSettings; created: boolean }, deps: XDeps = {}): string | null {
  const limit = limitOf(flags);
  const usage = deps.usage ?? new XUsage();
  if (limit !== undefined) usage.setLimit(limit);
  if (source.created) return readsFirst('The first run', xSettings(source.settings), usage);
  if (limit === undefined) return null;
  return limit === null ? 'Reading at X has no limit in dollars.' : `Reading at X stops at $${limit} a month.`;
}

/** Checks what the owner chose and asks X who the account is. Only what was given comes back as a setting. */
async function spec(flags: Readonly<Record<string, string>>, deps: XDeps = {}): Promise<CollectorSourceSpec> {
  const handle = (flags.account ?? '').trim().replace(/^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\//i, '').replace(/^@/, '').replace(/\/$/, '');
  if (!/^\w{1,15}$/.test(handle)) throw wrong('--account must be the name of the account at X.', 'Pass it without the @, for example --account alice_example.');
  const settings: CollectorSettings = {};
  const { timezone, streams } = flags;
  if (timezone !== undefined) {
    try { settings.timezone = new Intl.DateTimeFormat('en-US', { timeZone: timezone }).resolvedOptions().timeZone; } catch { throw wrong('--timezone is not a time zone.', 'Pass a name such as America/Los_Angeles.'); }
  }
  for (const [flag, name] of [['start', 'start'], ['mentions-start', 'mentions_start']] as const) {
    const value = flags[flag];
    if (value === undefined) continue;
    const at = value === 'all' ? X_BEGAN : /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
    if (!(at >= X_BEGAN && at < (deps.now ?? Date.now)())) throw wrong(`--${flag} must be a day in the past.`, 'Pass it as 2020-01-31, or all for everything since 2006.');
    settings[name] = new Date(at).toISOString().slice(0, 10);
  }
  if (streams !== undefined) {
    const chosen = streams.split(',').map(s => s.trim()).filter(Boolean);
    if (!chosen.length || chosen.some(s => !X_STREAMS.includes(s as XStream))) throw wrong('--streams takes posts, mentions, or both.', 'Pass --streams posts to leave mentions out.');
    settings.streams = chosen;
  }
  limitOf(flags);
  const usage = deps.usage ?? new XUsage();
  try {
    const token = deps.token ?? xKey();
    if (!token) throw xNotConnected();
    const account = await connect(token, usage, deps).account({ handle });
    if (!deps.token) await connectorSignInWorked('x');
    if (account.protected) throw new XAccountUnavailableError('protected', `@${account.handle}`);
    return { account: { service: 'x', id: account.id, label: `@${account.handle}` }, ownerOnly: true, settings };
  } catch (error) {
    throw xOperationError(error);
  }
}

export const xCollector = { service: 'x', collect, setup: { flags: FLAGS, spec, added } } satisfies Collector & { setup: unknown };
