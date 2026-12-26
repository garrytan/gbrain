/**
 * The brain identity the warm CLI socket is bound to. A serve computes it once
 * when it binds; the CLI computes it per call and sends it in the request. The
 * serve answers only a CLI whose identity matches its own part by part
 * (`cliSocketIdentityMismatch`), so a CLI aimed at another database, another
 * GBRAIN_HOME, another brain (mount), a config file edited in any setting that
 * could reach a read (HARMLESS_CONFIG_KEYS lists the rest), a different
 * read-behavior environment or another gbrain release always takes its own
 * cold path, and the refusal names the part that differed. The socket path
 * alone never decides.
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import type { GBrainConfig } from '../config.ts';
import { listRecipes } from '../ai/recipes/index.ts';
import { mergedProviderEnv } from '../ai/provider-env.ts';
import { loadedGuardrailSource } from '../guardrails.ts';

/**
 * The GBRAIN_* variables that can change what a socket read (search, query,
 * get, recall) answers or where its text goes. An explicit allow-list:
 * connection sizing and driver tuning (GBRAIN_POOL_SIZE, GBRAIN_PREPARE, ...)
 * never change an answer, so a serve and a CLI may differ there. Variables that
 * only choose a location are compared by what they resolve to, never by whether
 * they are set: GBRAIN_HOME as the config home, GBRAIN_BRAIN_ID as the brain id,
 * the database URL variables as the database target (`DatabaseTarget`). GBRAIN_SOURCE
 * travels in every request and is resolved per call.
 * test/cli-socket.test.ts classifies every GBRAIN_* name in src, so a new one
 * cannot skip this decision.
 */
export const READ_BEHAVIOR_ENV: readonly string[] = [
  'GBRAIN_SEARCH_EXCLUDE', 'GBRAIN_SEARCH_SALVAGE', 'GBRAIN_SEARCH_DEBUG', 'GBRAIN_SEARCH_SUPERSESSION_PROMOTE', 'GBRAIN_SOURCE_BOOST', 'GBRAIN_RECENCY_DECAY',
  'GBRAIN_FTS_LANGUAGE', 'GBRAIN_HNSW_ITERATIVE_SCAN', 'GBRAIN_VECTOR_LEGACY_GUARD', 'GBRAIN_VECTOR_HALFVEC_INDEX', 'GBRAIN_PROJECTION_READINESS_CACHE',
  'GBRAIN_REMOTE_PRIVATE_PAGES', 'GBRAIN_RLS_SCOPE_BINDING', 'GBRAIN_STALENESS_CEILING_HOURS', 'GBRAIN_SERVE_DEGRADED',
  'GBRAIN_STATEMENT_TIMEOUT', 'GBRAIN_MAX_REGEX_INPUT_CHARS', 'GBRAIN_SCHEMA_PACK',
  'GBRAIN_CONTENT_SANITY_DISABLED', 'GBRAIN_NO_SANITY', 'GBRAIN_MAX_MARKUP_RATIO',
  'GBRAIN_RETRIEVAL_REFLEX', 'GBRAIN_RETRIEVAL_REFLEX_LEXICAL_ARMS', 'GBRAIN_RETRIEVAL_REFLEX_VOLUNTEER', 'GBRAIN_RETRIEVAL_REFLEX_WINDOW_TURNS',
  'GBRAIN_MEMORY_MOMENT_BOUNDED_RESPONSE', 'GBRAIN_MEMORY_MOMENT_CORRECTION_MODE', 'GBRAIN_MEMORY_MOMENT_PRE_ACTION_CHECK', 'GBRAIN_MEMORY_MOMENT_RULE_RESOLUTION', 'GBRAIN_MEMORY_MOMENT_SELECT_OR_SILENT',
  'GBRAIN_DECIDE_SLOTS', 'GBRAIN_MEMORABLE', 'GBRAIN_MEMORABLE_CONFIG', 'GBRAIN_SYNOPSIS_DOC_MAX_CHARS',
  'GBRAIN_MODEL', 'GBRAIN_MODEL_DISCOVERY', 'GBRAIN_CHAT_MODEL', 'GBRAIN_CHAT_FALLBACK_CHAIN', 'GBRAIN_CHAT_FALLBACK_ON_REFUSAL',
  'GBRAIN_EXPANSION_MODEL', 'GBRAIN_CONTEXTUAL_SYNOPSIS_MODEL',
  'GBRAIN_EMBEDDING_MODEL', 'GBRAIN_EMBEDDING_DIMENSIONS', 'GBRAIN_EMBEDDING_MULTIMODAL', 'GBRAIN_EMBEDDING_MULTIMODAL_MODEL',
  'GBRAIN_EMBEDDING_IMAGE_OCR', 'GBRAIN_EMBEDDING_IMAGE_OCR_MODEL', 'GBRAIN_MAX_CHUNK_TOKENS',
  'GBRAIN_QUERY_EMBED_TIMEOUT_MS', 'GBRAIN_AI_EMBED_TIMEOUT_MS', 'GBRAIN_AI_CHAT_TIMEOUT_MS', 'GBRAIN_AI_EXPANSION_TIMEOUT_MS', 'GBRAIN_AI_MULTIMODAL_TIMEOUT_MS',
  'GBRAIN_RECIPES_DIR', 'GBRAIN_PLUGIN_PATH', 'GBRAIN_GUARDRAILS_MODULE', 'GBRAIN_AI_CALL_LOG', 'GBRAIN_CONTRIBUTOR_MODE',
  'GBRAIN_CLAUDE_CLI_BIN', 'GBRAIN_CLAUDE_CLI_HERMETIC_CONFIG', 'GBRAIN_CLAUDE_CLI_USER_SETTINGS',
];
/** Provider credentials: `BehaviorEnv` names the ones that are set; the socket identity also compares each as a SHA-256 (`provider_keys`), so a rotated key is refused. Every other provider variable (endpoints, deployments, versions, org/project/group ids) enters with its value. */
const SECRET_PROVIDER_ENV = /(_API_KEY|_TOKEN|_SECRET)$/;
/** Provider env names read outside the recipe registry: the Google alias and the compatibility endpoints. */
const EXTRA_PROVIDER_ENV = ['GEMINI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'GOOGLE_GENERATIVE_AI_BASE_URL'];
/**
 * Connection-string parameters that only tune the driver or the transport.
 * Postgres receives every other one as a session setting (`search_path`,
 * `options`, `role`, ...), which can change what a statement sees, so it is
 * compared.
 */
const DRIVER_URL_PARAMS = new Set([
  'prepare', 'application_name', 'connect_timeout', 'idle_timeout', 'max_lifetime', 'max', 'max_pipeline', 'transaction_pipeline', 'inflight_timeout', 'inflight_max', 'inflight_grace',
  'backoff', 'keep_alive', 'debug', 'fetch_types', 'publications', 'sslnegotiation', 'target_session_attrs', 'pgbouncer', 'connection_limit', 'pool_timeout',
  'ssl', 'sslmode', 'sslrootcert', 'ssl_min_protocol_version', 'channel_binding', 'allow_md5_auth', 'statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout',
]);
/**
 * Supavisor pooler hosts (the same patterns as connection-manager.ts). One
 * pooler host serves the session lane (5432) and the transaction lane (6543)
 * of every project, and the project is part of the user name, so the same host
 * and user on another port is the same database. On any other host a port is
 * another server.
 */
const POOLER_HOST = /(^|\.)pooler\.supabase\.com$/i;

/**
 * Top-level config.json settings that no socket read uses: they cannot change which brain is read, what a read answers
 * or where its text goes, so editing one while a serve runs refuses nothing. Everything else, a setting this list has
 * never heard of included, refuses until the serve restarts. Add a name only when no code that search, query, get,
 * recall or the AI gateway runs reads it.
 */
export const HARMLESS_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'skills', // skill resolver, pins and follow settings: hook lanes, setup, skill commands
  'self_upgrade', 'autopilot', 'minions', 'backup', 'doctor', 'migrate', 'google', // upgrade state, daemons, checks and the token socket
  'push', 'hooks', 'secrets', // publishing, session hooks and write screening
  'protocol_installed_at',
]);

/** The settings of `config` a read could use, as text: a harmless edit, or one that only moves whitespace, leaves it the same. */
function readSettings(config: object, ignore: ReadonlySet<string> = HARMLESS_CONFIG_KEYS): string {
  return JSON.stringify(Object.entries(config).filter(([key, value]) => value !== undefined && !ignore.has(key)));
}

/** Set from the merged config into the serve's environment at connect (db-plane-config.ts), so a later loadConfig() reads them back; while set, the identity compares them as env. */
const ENV_STASHED_CONFIG_KEYS = { embedding_multimodal: 'GBRAIN_EMBEDDING_MULTIMODAL', embedding_image_ocr: 'GBRAIN_EMBEDDING_IMAGE_OCR', embedding_image_ocr_model: 'GBRAIN_EMBEDDING_IMAGE_OCR_MODEL' };

/** True when `now` (loadConfig() as the socket opens) no longer holds the read settings `connected` had when the serve connected with it. */
export function readSettingsChanged(connected: GBrainConfig, now: GBrainConfig | null, env: Record<string, string | undefined>): boolean {
  const ignore = new Set([...HARMLESS_CONFIG_KEYS, ...Object.entries(ENV_STASHED_CONFIG_KEYS).filter(([, name]) => env[name] !== undefined).map(([key]) => key)]);
  return readSettings(connected, ignore) !== readSettings(now ?? {}, ignore);
}

let providerEnvNames: string[] | undefined;
export function providerEnv(): string[] {
  providerEnvNames ??= [...new Set([
    ...listRecipes().flatMap(recipe => [...(recipe.auth_env?.required ?? []), ...(recipe.auth_env?.optional ?? [])]),
    ...EXTRA_PROVIDER_ENV,
  ])].sort();
  return providerEnvNames;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A guardrail module receives query text, so replacing the file at the same path counts as a change. A process that loaded it runs the text it loaded, whatever the file says now. */
function guardrailModule(spec: string): string {
  const loaded = loadedGuardrailSource(spec.trim());
  if (loaded !== undefined) return `${spec}\0${loaded}`;
  try { return `${spec}\0${readFileSync(spec.startsWith('~') ? homedir() + spec.slice(1) : spec, 'utf8')}`; } catch { return spec; }
}

/**
 * Provider variables that cannot reach any answer from this side: every name belongs only to providers that cannot
 * authenticate here, because one of their required variables is absent from the provider environment the gateway
 * builds (`mergedProviderEnv`: this environment plus the config file's provider fields) and none of their credential
 * variables is set. A provider with no required variable (local servers) and the compatibility endpoints never count.
 * The serve compares such a name only when the other side can use its provider, so a variable of a provider neither
 * side can call (an Azure API version on a brain with no Azure endpoint) no longer sends a CLI to its cold path.
 */
function inertProviderEnv(merged: Record<string, string | undefined>): Set<string> {
  const inert = new Set<string>();
  const live = new Set<string>(EXTRA_PROVIDER_ENV);
  for (const recipe of listRecipes()) {
    const required = recipe.auth_env?.required ?? [];
    const names = [...required, ...(recipe.auth_env?.optional ?? [])];
    const callable = required.length === 0 || required.every(name => merged[name] !== undefined)
      || names.some(name => SECRET_PROVIDER_ENV.test(name) && merged[name] !== undefined);
    for (const name of names) (callable ? live : inert).add(name);
  }
  for (const name of live) inert.delete(name);
  return inert;
}

/** The parts of the environment that change what a read answers or where its text goes, each value as a SHA-256 and credentials as names only. */
export interface BehaviorEnv {
  /** READ_BEHAVIOR_ENV names that are set, with the SHA-256 of each value; routing variables (base URLs, endpoints, deployments, ids) of providers this side can call likewise. */
  values: Record<string, string>;
  /** The provider credentials that are set, by name (never the value), for every provider. */
  credentials: string[];
}

/** `fileConfig`: the config file's contents, whose provider fields (keys, the Azure endpoint and deployment) can make a provider callable. */
export function behaviorEnv(env: Record<string, string | undefined>, fileConfig: GBrainConfig | null = null): BehaviorEnv {
  const values: Record<string, string> = {};
  for (const name of READ_BEHAVIOR_ENV) if (env[name] !== undefined) values[name] = sha256(name === 'GBRAIN_GUARDRAILS_MODULE' ? guardrailModule(env[name]!) : env[name]!);
  const set = providerEnv().filter(name => env[name] !== undefined && env[name] !== '');
  const inert = inertProviderEnv(mergedProviderEnv(fileConfig, env));
  for (const name of set) if (!SECRET_PROVIDER_ENV.test(name) && !inert.has(name)) values[name] = sha256(env[name]!);
  return { values, credentials: set.filter(name => SECRET_PROVIDER_ENV.test(name)) };
}

/** A database URL reduced to what decides which database a read sees: never the password, and query parameters only when they change what a statement sees. */
export interface DatabaseTarget {
  protocol: string;
  host: string;
  port: string;
  database: string;
  user: string;
  params: string;
}

/**
 * `env`: libpq variables fill what the URL leaves out. Every part is kept as the driver uses it (vendor/postgres
 * parseOptions): the path undecoded, the last value of a repeated parameter, the case of a Unix socket directory. A
 * target of several hosts (in the URL or PGHOST), each with or without its own port, is compared whole, with every such variable.
 */
export function databaseTarget(databaseUrl: string, env: Record<string, string | undefined> = {}): DatabaseTarget {
  let url: URL | null;
  try { url = new URL(databaseUrl); } catch { url = null; }
  const host = url?.hostname || env.PGHOST || '';
  if (!url || /,|%2c/i.test(host)) return { protocol: 'unparsed', host: sha256([databaseUrl, ...['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSERNAME', 'PGUSER'].map(name => env[name] ?? '')].join('\0')), port: '', database: '', user: '', params: '' };
  const params = Object.fromEntries([...url.searchParams].filter(([key]) => !DRIVER_URL_PARAMS.has(key)));
  const byName = Object.entries(params).sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()));
  const user = decodeURIComponent(url.username) || env.PGUSERNAME || env.PGUSER || '';
  return {
    protocol: url.protocol === 'postgres:' ? 'postgresql:' : url.protocol,
    host: /\/|%2f/i.test(host) ? host : host.toLowerCase(),
    port: url.port || env.PGPORT || '5432',
    database: url.pathname.length > 1 ? url.pathname : `/${env.PGDATABASE || user}`,
    user,
    params: new URLSearchParams(byName).toString(),
  };
}

function realpathOr(path: string): string {
  try { return realpathSync(path); } catch { return `absent:${path}`; }
}

function readConfigFile(path: string): { digest: string; config: GBrainConfig | null } {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return { digest: 'absent', config: null }; }
  let config: GBrainConfig | null = null;
  // A file that is no JSON object is compared byte for byte.
  try { const parsed: unknown = JSON.parse(text); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as GBrainConfig; } catch { /* compared byte for byte */ }
  return { digest: sha256(config ? readSettings(config) : text), config };
}

export interface CliSocketIdentityInput {
  /** The serve's: the config its engine connected with. The CLI's: the config it would connect with. */
  config: Pick<GBrainConfig, 'engine' | 'database_url'>;
  /** The resolved brain id (src/core/brain-resolver.ts resolveBrainId). */
  brainId: string;
  configDir: string;
  configFile: string;
  version: string;
  env: Record<string, string | undefined>;
  /** The serve's: the config merged with the brain's database, where a provider key can live that the file and the environment do not show. */
  mergedConfig?: GBrainConfig;
}

export interface CliSocketIdentity {
  version: string;
  brain: string;
  engine: string;
  database: DatabaseTarget | null;
  config_dir: string;
  config_file: string;
  /** SHA-256 of the config file's read settings (every key but HARMLESS_CONFIG_KEYS). */
  config_sha256: string;
  env: BehaviorEnv;
  /** Each provider credential that is set, as a SHA-256: a serve holding another key would bill and send text to another account. */
  provider_keys: Record<string, string>;
  /** Variables (as SHA-256) that matter only in some cases: routing variables of providers this side's environment and file cannot call (compared for `database_callable` and by `routingMismatch`), and CLAUDE_LOGIN_ENV (`claudeLoginMismatch`). */
  idle_env: Record<string, string>;
  /** The serve's: routing variables of providers it can call only because their key is in the brain's database. */
  database_callable: string[];
}

/** The brain id, the database target, the config home and file (realpath and read settings), the read-behavior env and the gbrain version. */
export function cliSocketIdentity(input: CliSocketIdentityInput): CliSocketIdentity {
  const file = readConfigFile(input.configFile);
  const { env } = input;
  const read = behaviorEnv(env, file.config);
  const inert = inertProviderEnv(mergedProviderEnv(file.config, env));
  const stillInert = input.mergedConfig ? inertProviderEnv(mergedProviderEnv(input.mergedConfig, env)) : inert;
  const routing = [...inert].filter(name => !SECRET_PROVIDER_ENV.test(name));
  const idle = [...routing, ...CLAUDE_LOGIN_ENV];
  return {
    version: input.version,
    brain: input.brainId,
    engine: input.config.engine,
    database: input.config.database_url ? databaseTarget(input.config.database_url, env) : null,
    config_dir: realpathOr(input.configDir),
    config_file: realpathOr(input.configFile),
    config_sha256: file.digest,
    env: read,
    provider_keys: Object.fromEntries(read.credentials.map(name => [name, sha256(env[name]!)])),
    idle_env: Object.fromEntries(idle.filter(name => env[name]).map(name => [name, sha256(env[name]!)])),
    database_callable: routing.filter(name => !stillInert.has(name)),
  };
}

/**
 * Null when `cli` may be answered by the serve bound to `serve`; otherwise the
 * first part that differs (`version`, `database port`, `env GBRAIN_MODEL`,
 * `provider key VOYAGE_API_KEY`, ...), named without its value. The database
 * port may differ only on a Supavisor pooler host (POOLER_HOST), where host and
 * user already name the database.
 */
export function cliSocketIdentityMismatch(serve: CliSocketIdentity, cli: CliSocketIdentity): string | null {
  if (!cli.provider_keys || !cli.idle_env) return 'version'; // an older release's identity
  for (const part of ['version', 'brain', 'engine'] as const) if (serve[part] !== cli[part]) return part;
  if (!serve.database || !cli.database) {
    if (serve.database !== cli.database) return 'database';
  } else {
    for (const part of ['protocol', 'host', 'database', 'user', 'params'] as const) {
      if (serve.database[part] !== cli.database[part]) return `database ${part}`;
    }
    if (serve.database.port !== cli.database.port && !POOLER_HOST.test(serve.database.host)) return 'database port';
  }
  if (serve.config_dir !== cli.config_dir) return 'config home';
  if (serve.config_file !== cli.config_file) return 'config file';
  if (serve.config_sha256 !== cli.config_sha256) return 'config contents';
  const env = behaviorEnvMismatch(serve.env, cli.env);
  if (env) return env;
  for (const name of Object.keys(serve.provider_keys)) if (serve.provider_keys[name] !== cli.provider_keys[name]) return `provider key ${name}`;
  const routed = (side: CliSocketIdentity, name: string) => side.idle_env[name] ?? side.env.values[name];
  for (const name of serve.database_callable) if (routed(serve, name) !== routed(cli, name)) return `env ${name}`;
  return null;
}

/**
 * Call it as the socket opens; the function it returns names the first variable an answer can depend on whose value in
 * `env` has changed since. loadConfig() fills process.env from ~/.gbrain/.env while the serve runs and never takes a
 * value back out, so a line added there and removed again would leave the serve on a setting no caller has.
 * (`claudeLoginMismatch` reads its variables on every request.)
 */
export function behaviorEnvWatch(env: Record<string, string | undefined>): () => string | null {
  const names = [...READ_BEHAVIOR_ENV, ...providerEnv()];
  const opened = names.map(name => env[name]);
  return () => {
    const changed = names.find((name, i) => env[name] !== opened[i]);
    return changed ? `${SECRET_PROVIDER_ENV.test(changed) ? 'provider key' : 'env'} ${changed}` : null;
  };
}

/** Null when `cli` and this process (`env`) route every provider callable with `keys` (the gateway's environment now) alike: `gbrain creds` can save a key, and so make a variable matter, after the socket opened. */
export function routingMismatch(cli: CliSocketIdentity, env: Record<string, string | undefined>, keys: Record<string, string | undefined>): string | null {
  const inert = inertProviderEnv(keys);
  const differs = providerEnv().find(name => !SECRET_PROVIDER_ENV.test(name) && !inert.has(name) && (cli.idle_env[name] ?? cli.env.values[name]) !== (env[name] ? sha256(env[name]!) : undefined));
  return differs ? `env ${differs}` : null;
}

/** What picks the account the local `claude` command runs under, when a model uses it. */
const CLAUDE_LOGIN_ENV = ['HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'];

/** Null when `cli` and this process (`env`) would run the `claude` command under the same login, or when nothing in `settings` names a model that runs through it. */
export function claudeLoginMismatch(cli: CliSocketIdentity, env: Record<string, string | undefined>, settings: unknown): string | null {
  const named = new Set([...JSON.stringify(settings).matchAll(/(?<![\w-])([\w-]+)\s*[:/]/g)].map(match => match[1]!.toLowerCase()));
  if (!listRecipes().some(recipe => recipe.implementation === 'claude-cli' && named.has(recipe.id))) return null;
  const differs = CLAUDE_LOGIN_ENV.find(name => cli.idle_env[name] !== (env[name] ? sha256(env[name]!) : undefined));
  return differs ? `env ${differs}` : null;
}

/** Null when two read-behavior environments answer a read alike; otherwise the first variable or provider key that differs, named without its value. */
export function behaviorEnvMismatch(serve: BehaviorEnv, cli: BehaviorEnv): string | null {
  const [first] = behaviorEnvDifferences(serve, cli);
  return first ? `${first.credential ? 'provider key' : 'env'} ${first.name}` : null;
}

/** One variable two read-behavior environments disagree on, and which side sets it. */
export interface BehaviorEnvDifference { name: string; credential: boolean; inServe: boolean; inCli: boolean }

/** Every difference, settings before provider keys; `providers: false` (a read that calls no provider, #12508) compares READ_BEHAVIOR_ENV alone. */
export function behaviorEnvDifferences(serve: BehaviorEnv, cli: BehaviorEnv, opts: { providers?: boolean } = {}): BehaviorEnvDifference[] {
  const providers = opts.providers !== false;
  const names = [...new Set([...Object.keys(serve.values), ...Object.keys(cli.values)])].sort()
    .filter(name => serve.values[name] !== cli.values[name] && (providers || READ_BEHAVIOR_ENV.includes(name)));
  const keys = providers ? [...new Set([...serve.credentials, ...cli.credentials])].sort()
    .filter(name => serve.credentials.includes(name) !== cli.credentials.includes(name)) : [];
  return [...names.map(name => ({ name, credential: false, inServe: serve.values[name] !== undefined, inCli: cli.values[name] !== undefined })),
    ...keys.map(name => ({ name, credential: true, inServe: serve.credentials.includes(name), inCli: cli.credentials.includes(name) }))];
}

/** True when `value` has the shape of a CliSocketIdentity (the request validator's check). An older release sends none of the last three fields; `cliSocketIdentityMismatch` refuses it as `version`. */
export function isCliSocketIdentity(value: unknown): value is CliSocketIdentity {
  const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!record(value) || !record(value.env) || !record(value.env.values) || !Array.isArray(value.env.credentials)) return false;
  if (!['version', 'brain', 'engine', 'config_dir', 'config_file', 'config_sha256'].every(key => typeof value[key] === 'string')) return false;
  if (![value.provider_keys, value.idle_env].every(v => v === undefined || record(v) && Object.values(v).every(hash => typeof hash === 'string'))) return false;
  if (!Object.values(value.env.values).every(v => typeof v === 'string') || !value.env.credentials.every(v => typeof v === 'string')) return false;
  const db = value.database;
  return db === null || (record(db) && ['protocol', 'host', 'port', 'database', 'user', 'params'].every(key => typeof db[key] === 'string'));
}
