/**
 * How the owner's list of sources (`GET /admin/api/sources`) says what each source is and whether its sync works, on every
 * engine. It reads what the syncs have stored and tries nothing itself. An error is said in the words below and never as
 * it was recorded: a recorded text can name a path, an address or a command.
 */
import { loadCredential } from './connectors/credentials.ts';
import { COLLECTOR_KIND } from './connectors/collector-config.ts';
import type { OlderItems } from './connectors/saving.ts';
import { connectorSyncIntervalMs } from './connectors/sync-interval.ts';
import { credentialErrorCodeIn } from './creds/errors.ts';
import type { BrainEngine } from './engine.ts';
import { readSourceSyncRecords, type CollectorLastRun, type FinishedSyncJob } from './engine-sql/source-states.ts';
import { CHANNEL_UNREADABLE } from './slack/types.ts';
import { parseGoogleSourceConfig } from './google/source-config.ts';
import { isConnectorSourceKind } from './persistence/connector-kinds.ts';
import { parseSourceConfig } from './sources-load.ts';
import { isSyncDisabledConfig } from './sync-policy.ts';

export type SourceKind = 'google' | 'slack' | 'x' | 'imessage' | 'whatsapp' | 'signal' | 'git' | 'folder' | 'database' | 'other';
export interface SourceError { at: string; code: string; message: string; what_helps: string | null }
export interface SourceState {
  kind: SourceKind;
  /** Of a Google account: `mail`, `calendar`, `contacts`. */
  services: string[];
  account: string | null;
  /** `unknown`: nothing syncs it, so there is nothing to tell. */
  state: 'working' | 'failing' | 'late' | 'never_synced' | 'off' | 'unknown';
  /** The last sync that ended well, also when it brought nothing new. */
  last_good_sync_at: string | null;
  /** Only one that came after it. */
  last_error: SourceError | null;
  expected_every_seconds: number | null;
  newest_content_at: string | null;
  /** Of a source that reads an account's history back in time: `done` once all of it is here. Null: this source doesn't say. */
  older_items: OlderItems | null;
}
export interface ListedSource extends SourceState { id: string; name: string; federated: boolean }
/** `text` is never shown: it's looked through for the code of an error that was recorded without one. */
export interface FoundError { at: string; code?: string | null; text?: string | null }
/** What is known about a source. */
export interface SourceFacts {
  kind: SourceKind; services?: string[]; account?: string | null; off?: boolean; lastGood?: string | null;
  /** The first one that came after the last good sync counts. */
  errors?: FoundError[]; expectedEverySeconds?: number | null; newestContent?: string | null; olderItems?: OlderItems | null;
}

/** Autopilot looks every 5 minutes, and every 10 while the brain is in good health. */
export const AUTOPILOT_LOOKS_SECONDS = 600;
/** Late is more than this many times the usual wait. */
const LATE_AFTER = 3;
const AGAIN = 'Connect the account again.';
const SIGNED_OUT: [string, string] = ['The sign-in no longer works.', AGAIN];
const BUSY: [string, string] = ['The service takes no more requests for now.', 'Nothing to do. The next sync goes on from there.'];
const WORDS: Record<string, [string, string]> = {
  connector_auth_required: SIGNED_OUT, auth_required: SIGNED_OUT, invalid_grant_revoked: SIGNED_OUT, no_refresh_token: SIGNED_OUT, client_record_mismatch: SIGNED_OUT,
  invalid_client: SIGNED_OUT, gbrainio_not_connected: SIGNED_OUT,
  invalid_grant_testing_expiry: ['The sign-in no longer works. Google ends it after 7 days while your Google project is in testing.', 'Publish the project in the Google Cloud console, then connect the account again.'],
  invalid_grant_clock_skew: ['The sign-in was refused, because the clock of the computer GBrain runs on is wrong.', 'Set the clock of that computer.'],
  not_connected: ['No account is connected.', 'Connect the account.'],
  access_command_failed: ['The program that gives GBrain its sign-in didn\'t give one.', 'Ask your agent to run that program and look at what it says.'],
  access_env_missing: ['GBrain was told where its sign-in is, and nothing is there.', 'Ask your agent to set it again.'],
  scope_missing: ['The sign-in doesn\'t allow reading this.', 'Connect the account again and allow everything that is asked for.'],
  connector_access_denied: ['The sign-in doesn\'t allow reading this.', 'Connect the account again and allow everything that is asked for.'],
  api_not_enabled: ['A Google service that this needs is switched off in your Google project.', 'Switch it on in the Google Cloud console.'],
  connector_account_changed: ['Another account is signed in than the one this came from.', 'Connect the same account again.'],
  pull_failed: ['New changes couldn\'t be fetched from where this repository comes from.', 'Ask your agent to check its address and its sign-in.'],
  behind_other_host: ['Another computer keeps this source, and this one is behind it.', 'Ask your agent to look at the status of this source in GBrain.'],
  channel_unreadable: ['At least one of its channels can\'t be read any more.', 'Add the app to the channel again, or ask your agent which channel it is.'],
  rate_limited: BUSY, gbrainio_limit_reached: BUSY,
  network: ['The service couldn\'t be reached.', 'Nothing to do, unless it stays like this. The next sync tries again.'],
};
const OTHER: [string, string] = ['The last sync ended on an error.', 'Ask your agent to look at the status of this source in GBrain.'];

export function sourceState(facts: SourceFacts, now = Date.now()): SourceState {
  const { kind, services = [], account = null, off = false, lastGood = null, expectedEverySeconds: every = null, newestContent = null, olderItems = null } = facts;
  let lastError: SourceError | null = null;
  const error = facts.errors?.find(({ at }) => !lastGood || Date.parse(at) > Date.parse(lastGood));
  if (error) {
    const { at, text } = error;
    const code = error.code ?? credentialErrorCodeIn(text ?? '');
    const [message, what_helps] = (code && WORDS[code]) || OTHER;
    lastError = { at, code: code && /^[\w-]{1,64}$/.test(code) ? code : 'sync_failed', message, what_helps };
  }
  const state = off ? 'off' : lastError ? 'failing' : lastGood ? (every && now - Date.parse(lastGood) > LATE_AFTER * every * 1000 ? 'late' : 'working') : every ? 'never_synced' : 'unknown';
  return { kind, services, account, state, last_good_sync_at: lastGood, last_error: lastError, expected_every_seconds: every, newest_content_at: newestContent, older_items: olderItems };
}

const SHOWN_KINDS = ['google', 'slack', 'x', 'imessage', 'whatsapp', 'signal'] as const;
const shownKind = (name: unknown): SourceKind | undefined => SHOWN_KINDS.find(shown => shown === name);
export const shownServices = (services: readonly string[]): string[] => services.map(service => (service === 'gmail' ? 'mail' : service));
const iso = (value: unknown): string | null => (value ? new Date(value as string | Date).toISOString() : null);

/** The newest finished sync, if it failed or left a part of the account out. A run that only used up its allowance goes on by itself. */
function jobError(job: FinishedSyncJob | undefined): FoundError[] {
  if (!job) return [];
  const at = iso(job.at)!;
  if (job.status !== 'completed') return [{ at, text: job.error_text }];
  if (job.reason === 'pull_failed' || job.reason === 'behind_other_host') return [{ at, code: job.reason }];
  const causes = Array.isArray(job.causes) ? job.causes.filter((cause): cause is string => typeof cause === 'string') : [];
  return causes.length > 0 && job.stopped_on !== 'usage_limit' ? [{ at, code: causes.some(cause => cause.startsWith(CHANNEL_UNREADABLE)) ? CHANNEL_UNREADABLE : null, text: causes.join(' ') }] : [];
}

const STOPPED_CODES: Partial<Record<string, string>> = { signed_out: 'connector_auth_required', permission_missing: 'connector_access_denied' };

/** What a collector's source is and how its last run ended, on every engine. A run that only ran out of time or requests goes on by itself. */
export function collectorFacts(service: string, label: string | null, last?: Omit<CollectorLastRun, 'source_id'> | null): Pick<SourceFacts, 'kind' | 'account' | 'olderItems'> & { errors: FoundError[] } {
  const { stopped = null, message = null, finished_at: at = null, older_items: olderItems = null } = last ?? {};
  const isError = at !== null && stopped !== null && (stopped === 'failing' || stopped in STOPPED_CODES);
  return { kind: shownKind(service) ?? 'other', account: label, olderItems, errors: isError ? [{ at, code: STOPPED_CODES[stopped], text: message }] : [] };
}

/** Every source that isn't archived, on PGLite and Postgres. */
export async function listSourceStates(engine: Pick<BrainEngine, 'executeRaw'>, now = Date.now()): Promise<ListedSource[]> {
  const { sources, failures, collectors, jobs } = await readSourceSyncRecords(engine);
  return sources.map(source => {
    const config = parseSourceConfig(source.config) as Record<string, unknown>;
    const connector = isConnectorSourceKind(config.kind) ? config.kind : null;
    const google = connector === 'google' ? parseGoogleSourceConfig(config, '') : null;
    const collector = connector === COLLECTOR_KIND
      ? collectorFacts(String(config.service), typeof config.account_label === 'string' ? config.account_label : null, collectors.find(run => run.source_id === source.id)) : null;
    const kind: SourceKind = collector?.kind ?? shownKind(config.kind) ?? (config.kind ? 'other' : source.local_path ? (source.last_commit || config.remote_url ? 'git' : 'folder') : 'database');
    return {
      id: source.id, name: source.name, federated: config.federated === true,
      ...sourceState({
        kind, services: shownServices(google?.services ?? []),
        account: collector ? collector.account : google ? google.account || null : connector === 'slack' && !config.s_token_env ? loadCredential(connector)?.accountLabel ?? null : null,
        off: isSyncDisabledConfig(config), lastGood: iso(source.last_sync_at),
        olderItems: collector?.olderItems,
        errors: [...collector?.errors ?? [], ...failures.filter(failure => failure.source_id === source.id), ...jobError(jobs.find(job => job.source_id === source.id))],
        expectedEverySeconds: connector || source.local_path ? connectorSyncIntervalMs(config, AUTOPILOT_LOOKS_SECONDS * 1000) / 1000 : null, newestContent: iso(source.newest_content_at),
      }, now),
    };
  });
}
