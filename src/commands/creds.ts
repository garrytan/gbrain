/**
 * gbrain creds — the generic credential-vault surface.
 *
 * Provider-agnostic: stores/inspects/lists/removes vault entries and produces
 * encrypted transfer bundles for hosted-upgrade moves. Provider-SPECIFIC
 * connect flows live in their own commands (gbrain google connect); this
 * command never prints a secret.
 *
 *   gbrain creds list [--provider p] [--json]
 *   gbrain creds set <provider> [--account <acct>] [--kind api_key|bearer]
 *     [--scopes <csv>] [--label <text>] [--offline-capable] [--mutating]
 *     [--replace] (--from-env <VAR> | --stdin) [--json]
 *   gbrain creds status [--provider <p> | --ids <csv>] [--json]
 *   gbrain creds remove <id> [--json]
 *   gbrain creds export --out <file> [--ids a,b] [--passphrase-env VAR]
 *   gbrain creds import <file> [--passphrase-env VAR] [--json]
 *   gbrain creds run --env <NAME>=<id> -- <command>   (creds-run.ts)
 *   gbrain creds 1password connect|preview|sync|status|test|restore|disconnect   (creds-onepassword.ts)
 *
 * Export custody rules (approved D3-A): per-credential confirmation lives in
 * the calling flow; a byo Google entry whose consent screen is not known to
 * be published-to-Production gets a loud warning (its 7-day Testing expiry
 * travels with the tokens).
 */

import { consentGate } from '../core/consent-cli.ts';
import { otherKeyInUseNotice, savedKeySavedNotice } from '../core/ai/saved-key-report.ts';
import { ALL_SAVED_KEY_PROVIDERS, isProviderKeyId, savedKeyId } from '../core/ai/saved-provider-keys.ts';
import { GitHubSourceRefusal, previewGitHubSource, type RepoAccess } from '../core/github-saved-key.ts';
import type { BrainEngine } from '../core/engine.ts';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { gbrainPath, loadConfig, toEngineConfig } from '../core/config.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { CredentialError, isCredentialError } from '../core/creds/errors.ts';
import { serverInEnv } from '../core/creds/onepassword-server.ts';
import { compareNext, CONNECTION_ID as ONEPASSWORD_CONNECTION_ID, ONEPASSWORD_PROVIDER } from '../core/creds/onepassword.ts';
import { exportBundle, importBundle, type EncryptedBundle } from '../core/creds/export.ts';
import {
  ENV_VAR_NAME_RE,
  CHAT_LOGIN_PROVIDER,
  OAUTH_MANAGED_PROVIDERS,
  PROVIDER_SLUG_RE,
  buildCredentialStatusRecord,
  formatRedactedErrorTrace,
  redactCredentialText,
  splitCredentialId,
  validateSecretValue,
} from '../core/creds/redact.ts';
import { deleteCredentialAsync, readableSignIns } from '../core/connectors/credentials.ts';
import { returnSignIns, tendSignIns } from '../core/connectors/sign-in-custody.ts';
import { backUpStoredKey } from '../core/creds/vault-custody.ts';
import {
  FileVaultBackend,
  credentialId,
  grantGeneration,
  isGrantVault,
  openVault,
  redactEntry,
  type CredentialEntry,
  type CredentialKind,
  type CredentialVault,
  type ProviderClientRecord,
  type GitHubSourceYes,
  type OnePasswordSent,
} from '../core/creds/vault.ts';
import { exitCodeForCode } from '../core/error-catalogue.ts';
import { shellQuote } from '../core/shell-quote.ts';
import { readStdinPayload, type StdinPayload } from '../core/stdin-read.ts';
import { runWithKeys } from './creds-run.ts';
import { runOnePassword, type OnePasswordCliRuntime } from './creds-onepassword.ts';
import { readLineSafe } from './init.ts';

export interface CredsRuntimeDeps {
  vault?: CredentialVault;
  env?: Record<string, string | undefined>;
  stdinIsTTY?: boolean;
  readStdin?: (example: string) => Promise<StdinPayload>;
  now?: () => Date;
  logDir?: string;
  /** Replaces 1Password and the key checks in tests. */
  onepassword?: OnePasswordCliRuntime['onepassword'];
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

interface ResolvedCredsRuntime {
  vault: CredentialVault;
  env: Record<string, string | undefined>;
  stdinIsTTY: boolean;
  readStdin: (example: string) => Promise<StdinPayload>;
  now: () => Date;
  logDir: string;
  onepassword?: OnePasswordCliRuntime['onepassword'];
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}

function resolveRuntime(deps?: CredsRuntimeDeps): ResolvedCredsRuntime {
  return {
    vault: deps?.vault ?? openVault(),
    env: deps?.env ?? process.env,
    stdinIsTTY: deps?.stdinIsTTY ?? process.stdin.isTTY === true,
    readStdin:
      deps?.readStdin ??
      ((example) => readStdinPayload(example, { credential: true, maxBytes: 64 * 1024 })),
    now: deps?.now ?? (() => new Date()),
    logDir: deps?.logDir ?? gbrainPath('creds', 'logs'),
    onepassword: deps?.onepassword,
    stdout: deps?.stdout ?? ((chunk) => { process.stdout.write(chunk); }),
    stderr: deps?.stderr ?? ((chunk) => { process.stderr.write(chunk); }),
  };
}

function writeRedactedTraceFile(
  logDir: string,
  err: unknown,
  command: string,
  now: Date,
  secrets: readonly string[],
): string | undefined {
  try {
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    try { chmodSync(logDir, 0o700); } catch { /* best-effort mode tightening */ }
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const file = join(logDir, `creds-internal-${stamp}-${randomBytes(4).toString('hex')}.log`);
    const body = formatRedactedErrorTrace(err, { command, at: now.toISOString() }, secrets);
    const fd = openSync(file, 'wx', 0o600);
    try {
      writeSync(fd, body, undefined, 'utf8');
    } finally {
      closeSync(fd);
    }
    return file;
  } catch {
    return undefined;
  }
}

function emitCredsError(
  err: CredentialError,
  opts: { json: boolean; tracePath?: string; secrets: readonly string[]; rt: ResolvedCredsRuntime; extra?: Record<string, unknown> },
): number {
  const code = exitCodeForCode(err.code);
  const rawJson = err.toJSON();
  const safeErr = {
    code: rawJson.code,
    problem: redactCredentialText(rawJson.problem, opts.secrets),
    cause: redactCredentialText(rawJson.cause, opts.secrets),
    fix: redactCredentialText(rawJson.fix, opts.secrets),
    doc_url: rawJson.doc_url,
  };
  if (opts.json) {
    const payload = {
      ok: false,
      status: 'error',
      code: safeErr.code,
      error: safeErr,
      ...(opts.tracePath ? { trace_path: opts.tracePath } : {}),
      ...opts.extra,
    };
    opts.rt.stdout(JSON.stringify(payload, null, 2) + '\n');
  } else {
    const human =
      `${safeErr.problem}\n  fix: ${safeErr.fix}\n  why: ${safeErr.cause}\n  docs: ${safeErr.doc_url}` +
      (opts.tracePath ? `\n  trace: ${opts.tracePath}` : '') +
      '\n';
    opts.rt.stderr(human);
  }
  return code;
}

function handleUnexpectedCredsError(
  err: unknown,
  opts: { command: string; json: boolean; secrets: readonly string[]; rt: ResolvedCredsRuntime; extra?: Record<string, unknown> },
): number {
  if (isCredentialError(err)) {
    return emitCredsError(err, { json: opts.json, secrets: opts.secrets, rt: opts.rt, extra: opts.extra });
  }
  const tracePath = writeRedactedTraceFile(opts.rt.logDir, err, opts.command, opts.rt.now(), opts.secrets);
  const rawMsg = err instanceof Error ? err.message : String(err);
  const safeMsg = redactCredentialText(rawMsg, opts.secrets).split('\n')[0]?.slice(0, 160) ?? '';
  const detail = safeMsg ? ` (${safeMsg})` : '';
  const wrapped = new CredentialError('creds_internal', detail);
  return emitCredsError(wrapped, {
    json: opts.json,
    tracePath,
    secrets: opts.secrets,
    rt: opts.rt,
  });
}

// ── set ──────────────────────────────────────────────────────────────────────

interface ParsedSetArgs {
  help: boolean;
  json: boolean;
  provider: string;
  account: string;
  kind: Extract<CredentialKind, 'api_key' | 'bearer'>;
  scopes?: string[];
  label?: string;
  offlineCapable: boolean;
  mutating: boolean;
  replace: boolean;
  fromEnv?: string;
  stdin: boolean;
}

function readFlagValue(args: string[], i: number, inline: string | undefined, flagName: string): { value: string; nextIdx: number } {
  if (inline !== undefined) return { value: inline, nextIdx: i };
  const next = args[i + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new CredentialError('creds_input_invalid', ` (missing value for ${flagName})`);
  }
  return { value: next, nextIdx: i + 1 };
}

function parseSetArgs(args: string[]): ParsedSetArgs {
  let help = false;
  let json = false;
  let provider: string | undefined;
  let accountRaw: string | undefined;
  let kindRaw: string | undefined;
  let scopesRaw: string | undefined;
  let labelRaw: string | undefined;
  let offlineCapable = false;
  let mutating = false;
  let replace = false;
  let fromEnv: string | undefined;
  let stdin = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (!afterDoubleDash && token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (token === '--help' || token === '-h')) {
      help = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token : token.slice(0, eq);
      const inline = eq === -1 ? undefined : token.slice(eq + 1);
      if (name === '--json') {
        if (inline !== undefined) throw new CredentialError('creds_input_invalid', ' (--json takes no value)');
        json = true;
      } else if (name === '--offline-capable') {
        if (inline !== undefined) throw new CredentialError('creds_input_invalid', ' (--offline-capable takes no value)');
        offlineCapable = true;
      } else if (name === '--mutating') {
        if (inline !== undefined) throw new CredentialError('creds_input_invalid', ' (--mutating takes no value)');
        mutating = true;
      } else if (name === '--replace') {
        if (inline !== undefined) throw new CredentialError('creds_input_invalid', ' (--replace takes no value)');
        replace = true;
      } else if (name === '--stdin') {
        if (inline !== undefined) throw new CredentialError('creds_input_invalid', ' (--stdin takes no value)');
        stdin = true;
      } else if (name === '--from-env') {
        if (fromEnv !== undefined) throw new CredentialError('creds_input_invalid', ' (--from-env passed more than once)');
        const r = readFlagValue(args, i, inline, '--from-env');
        fromEnv = r.value;
        i = r.nextIdx;
      } else if (name === '--account') {
        const r = readFlagValue(args, i, inline, '--account');
        accountRaw = r.value;
        i = r.nextIdx;
      } else if (name === '--kind') {
        const r = readFlagValue(args, i, inline, '--kind');
        kindRaw = r.value;
        i = r.nextIdx;
      } else if (name === '--scopes') {
        const r = readFlagValue(args, i, inline, '--scopes');
        scopesRaw = r.value;
        i = r.nextIdx;
      } else if (name === '--label') {
        const r = readFlagValue(args, i, inline, '--label');
        labelRaw = r.value;
        i = r.nextIdx;
      } else {
        // Never echo unknown flag values: a caller might have passed --token <secret>.
        throw new CredentialError('creds_input_invalid', ` (unknown flag ${name})`);
      }
      continue;
    }
    if (provider === undefined) {
      provider = token;
    } else {
      // Immediately reject positional secret arguments without echoing them.
      throw new CredentialError(
        'creds_input_invalid',
        ' (unexpected positional argument — secrets are never accepted on the command line)',
      );
    }
  }

  if (help) {
    return {
      help: true,
      json,
      provider: '',
      account: 'default',
      kind: 'api_key',
      offlineCapable,
      mutating,
      replace,
      stdin,
    };
  }

  if (!provider || !PROVIDER_SLUG_RE.test(provider)) {
    throw new CredentialError(
      'creds_input_invalid',
      ' (provider must match /^[a-z][a-z0-9_-]{0,47}$/)',
    );
  }

  const managedConnect = Object.hasOwn(OAUTH_MANAGED_PROVIDERS, provider)
    ? OAUTH_MANAGED_PROVIDERS[provider]
    : undefined;
  if (managedConnect) {
    throw new CredentialError(
      'creds_input_invalid',
      ` (provider "${provider}" is managed by ${managedConnect}; creds set stores api_key/bearer credentials only)`,
    );
  }

  if ((fromEnv !== undefined) === stdin) {
    throw new CredentialError(
      'creds_input_invalid',
      fromEnv !== undefined
        ? ' (--from-env and --stdin are mutually exclusive; pass exactly one)'
        : ' (missing secret source: pass exactly one of --from-env <VAR> or --stdin)',
    );
  }

  if (fromEnv !== undefined && !ENV_VAR_NAME_RE.test(fromEnv)) {
    throw new CredentialError(
      'creds_input_invalid',
      ' (--from-env requires a valid environment variable name, never a literal secret)',
    );
  }

  const account = (accountRaw ?? 'default').trim().toLowerCase();
  if (!account || account.length > 128 || /[\s,:\x00-\x1f\x7f]/.test(account)) {
    throw new CredentialError(
      'creds_input_invalid',
      ' (invalid --account value: must be 1..128 chars with no whitespace, commas, colons, or control characters)',
    );
  }

  const kind = (kindRaw ?? 'api_key') as string;
  if (kind !== 'api_key' && kind !== 'bearer') {
    throw new CredentialError(
      'creds_input_invalid',
      ' (--kind must be api_key or bearer; OAuth providers use their own connect command)',
    );
  }

  let scopes: string[] | undefined;
  if (scopesRaw !== undefined) {
    const parsed = [...new Set(scopesRaw.split(',').map((s) => s.trim()).filter(Boolean))];
    if (parsed.length === 0) {
      throw new CredentialError('creds_input_invalid', ' (--scopes must list at least one scope)');
    }
    scopes = parsed;
  }

  let label: string | undefined;
  if (labelRaw !== undefined) {
    const trimmed = labelRaw.trim();
    if (!trimmed || /[\r\n\x00-\x1f\x7f]/.test(trimmed)) {
      throw new CredentialError('creds_input_invalid', ' (--label must be a single-line non-empty string)');
    }
    label = trimmed;
  }

  return {
    help: false,
    json,
    provider,
    account,
    kind,
    ...(scopes ? { scopes } : {}),
    ...(label ? { label } : {}),
    offlineCapable,
    mutating,
    replace,
    ...(fromEnv !== undefined ? { fromEnv } : {}),
    stdin,
  };
}

const SET_HELP = `gbrain creds set — store an API key or bearer token in the credential vault

Usage:
  gbrain creds set <provider> [--account <acct>] [--kind api_key|bearer]
    [--scopes <csv>] [--label <text>] [--offline-capable] [--mutating]
    [--replace] (--from-env <VAR> | --stdin) [--json]

Input rules (fail-closed):
  - Exactly one of --from-env <VAR> or piped --stdin is required.
  - Positional secret arguments and interactive TTY --stdin are rejected.
  - Unset, empty, whitespace-only, or multi-line values exit 2 with nothing stored.
  - Overwriting an existing <provider>:<account> requires --replace.`;

/** The arguments that name the same entry again: without --account a command means `<provider>:default`. */
const setTarget = (p: ParsedSetArgs): string => p.account === 'default' ? p.provider : `${p.provider} --account ${shellQuote(p.account)}`;

async function runSet(args: string[], rt: ResolvedCredsRuntime): Promise<number> {
  const json = args.includes('--json');
  const sensitiveValues: string[] = [];
  try {
    const parsed = parseSetArgs(args);
    if (parsed.help) {
      rt.stdout(SET_HELP + '\n');
      return 0;
    }

    let secretValue: string;
    if (parsed.fromEnv !== undefined) {
      const raw = rt.env[parsed.fromEnv];
      if (raw === undefined) {
        // Never echo parsed.fromEnv: an accidentally expanded alphanumeric secret passes ENV_VAR_NAME_RE.
        throw new CredentialError('creds_env_missing', '');
      }
      sensitiveValues.push(raw);
      secretValue = validateSecretValue(raw, 'env', 'env var');
      sensitiveValues.push(secretValue);
    } else {
      if (rt.stdinIsTTY) {
        throw new CredentialError('creds_stdin_tty', '');
      }
      const payload = await rt.readStdin(`printf '%s' "$VAR" | gbrain creds set ${setTarget(parsed)} --stdin`);
      if (!payload.ok) {
        throw new CredentialError('creds_input_invalid', ` (${payload.message})`);
      }
      let decodedStdin: string;
      try {
        decodedStdin = new TextDecoder('utf-8', { fatal: true }).decode(payload.raw);
      } catch {
        throw new CredentialError('creds_input_invalid', ' (stdin contains invalid UTF-8 bytes)');
      }
      sensitiveValues.push(decodedStdin);
      secretValue = validateSecretValue(decodedStdin, 'stdin', 'stdin');
      sensitiveValues.push(secretValue);
    }

    if (!isGrantVault(rt.vault)) {
      throw new CredentialError(
        'creds_internal',
        ' (vault backend does not support atomic compare-and-swap commitGrant writes)',
      );
    }

    const id = credentialId(parsed.provider, parsed.account);
    const existing = await rt.vault.get(id);
    if (existing !== null && existing.kind !== 'api_key' && existing.kind !== 'bearer') {
      throw new CredentialError(
        'creds_input_invalid',
        ` (${id} is an ${existing.kind} grant; creds set cannot overwrite OAuth grants — use its provider connect or creds remove flow)`,
      );
    }
    if (existing?.secret.sign_in) {
      throw new CredentialError('creds_input_invalid', ` (${id} is the sign-in that GBrain syncs with; to replace it, run gbrain connectors auth ${parsed.provider}${parsed.account === 'default' ? '' : ` --account ${parsed.account}`})`);
    }
    if (existing !== null && !parsed.replace) {
      throw new CredentialError('creds_already_exists', ` (${id})`, undefined, setTarget(parsed));
    }

    const replaced = existing !== null;
    const expectedGeneration = grantGeneration(existing);
    const nowIso = rt.now().toISOString();
    const draft: CredentialEntry = {
      id,
      provider: parsed.provider,
      kind: parsed.kind,
      client_ref: 'byo',
      secret: { token: secretValue },
      meta: {
        account: parsed.account,
        ...(parsed.scopes ? { scopes: parsed.scopes } : {}),
        ...(parsed.label ? { label: parsed.label } : {}),
        connected_at: nowIso,
        ...(isProviderKeyId(id) ? { use_allowed_at: nowIso } : {}),
        mutating: parsed.mutating,
        offline_capable: parsed.offlineCapable,
      },
    };

    const saved = rt.vault instanceof FileVaultBackend
      ? await rt.vault.upsertGrant({ entry: draft, expectedGeneration, keepSwitchedOff: true })
      : await rt.vault.commitGrant({ entry: draft, expectedGeneration });

    const meta = redactEntry(saved);
    const use = isProviderKeyId(id) ? savedKeySavedNotice(parsed.provider, rt.env) : null;
    if (parsed.json) {
      const out = {
        ok: true,
        status: replaced ? 'replaced' : 'stored',
        replaced,
        revokes_device_copies: replaced,
        credential: meta,
        ...(use ? { notice: use } : {}),
      };
      rt.stdout(JSON.stringify(out, null, 2) + '\n');
    } else {
      const verb = replaced ? 'Replaced' : 'Stored';
      const consequence = replaced
        ? ' Bumped grant_generation so synced device copies are revoked on next sync.'
        : '';
      const line =
        `${verb} ${meta.id} (kind=${meta.kind}, generation=${meta.grant_generation ?? 0}, ` +
        `mutating=${meta.mutating === true}, offline_capable=${meta.offline_capable === true}).${consequence}${use ? ` ${use}` : ''}\n`;
      rt.stdout(line);
    }
    return 0;
  } catch (err) {
    return handleUnexpectedCredsError(err, {
      command: 'creds set',
      json,
      secrets: sensitiveValues,
      rt,
    });
  }
}

// ── status ───────────────────────────────────────────────────────────────────

const STATUS_HELP = `gbrain creds status — secret-free authoritative readiness snapshot

Usage:
  gbrain creds status [--provider <p> | --ids <csv>] [--json]`;

interface ParsedStatusArgs {
  help: boolean;
  json: boolean;
  provider?: string;
  ids?: string[];
}

function parseStatusArgs(args: string[]): ParsedStatusArgs {
  let help = false;
  let json = false;
  let provider: string | undefined;
  let idsRaw: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--help' || token === '-h') {
      help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token : token.slice(0, eq);
      const inline = eq === -1 ? undefined : token.slice(eq + 1);
      if (name === '--json') {
        if (inline !== undefined) throw new CredentialError('creds_input_invalid', ' (--json takes no value)');
        json = true;
      } else if (name === '--provider') {
        const r = readFlagValue(args, i, inline, '--provider');
        provider = r.value.trim();
        i = r.nextIdx;
      } else if (name === '--ids') {
        const r = readFlagValue(args, i, inline, '--ids');
        idsRaw = r.value;
        i = r.nextIdx;
      } else {
        throw new CredentialError('creds_input_invalid', ` (unknown flag ${name})`);
      }
      continue;
    }
    throw new CredentialError('creds_input_invalid', ' (unexpected positional argument for creds status)');
  }

  if (help) return { help: true, json };

  if (provider !== undefined && idsRaw !== undefined) {
    throw new CredentialError('creds_input_invalid', ' (--provider and --ids are mutually exclusive)');
  }
  if (provider !== undefined && !PROVIDER_SLUG_RE.test(provider)) {
    throw new CredentialError('creds_input_invalid', ' (invalid --provider slug)');
  }
  let ids: string[] | undefined;
  if (idsRaw !== undefined) {
    const parsed = [
      ...new Set(
        idsRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((rawId) => {
            const { provider: p, account: a } = splitCredentialId(rawId);
            return a ? credentialId(p, a) : rawId;
          }),
      ),
    ];
    if (parsed.length === 0) {
      throw new CredentialError('creds_input_invalid', ' (--ids must name at least one credential id)');
    }
    ids = parsed;
  }

  return {
    help: false,
    json,
    ...(provider !== undefined ? { provider } : {}),
    ...(ids !== undefined ? { ids } : {}),
  };
}

async function runStatus(args: string[], rt: ResolvedCredsRuntime): Promise<number> {
  const json = args.includes('--json');
  try {
    const parsed = parseStatusArgs(args);
    if (parsed.help) {
      rt.stdout(STATUS_HELP + '\n');
      return 0;
    }
    const now = rt.now();
    // Strictly read-only redacted metadata: never calls vault.get().
    const metas = await rt.vault.list(parsed.provider ? { provider: parsed.provider } : undefined);
    const credentials = buildCredentialStatusRecord(metas, {
      ...(parsed.ids ? { ids: parsed.ids } : {}),
      nowMs: now.getTime(),
    });
    if (parsed.json) {
      rt.stdout(
        JSON.stringify(
          {
            ok: true,
            authoritative: true,
            checked_at: now.toISOString(),
            credentials,
          },
          null,
          2,
        ) + '\n',
      );
      return 0;
    }
    const items = Object.values(credentials);
    if (items.length === 0) {
      rt.stdout('Credential vault has no matching entries.\n');
      return 0;
    }
    for (const c of items) {
      rt.stdout(
        `${c.id}  readiness=${c.readiness}  kind=${c.kind ?? 'none'}  gen=${c.grant_generation}  mutating=${c.mutating}  offline_capable=${c.offline_capable}${
          c.expiry ? `  expiry=${c.expiry}` : ''
        }\n`,
      );
    }
    return 0;
  } catch (err) {
    return handleUnexpectedCredsError(err, {
      command: 'creds status',
      json,
      secrets: [],
      rt,
    });
  }
}

// ── list / remove / export / import ──────────────────────────────────────────

async function passphraseFrom(args: string[]): Promise<string> {
  const envIdx = args.indexOf('--passphrase-env');
  if (envIdx !== -1) {
    const name = args[envIdx + 1];
    const v = name ? process.env[name] : undefined;
    if (!v) {
      console.error(`--passphrase-env ${name ?? ''}: env var is unset.`);
      process.exit(2);
    }
    return v;
  }
  const typed = await readLineSafe('Bundle passphrase (min 8 chars): ', '', 120_000);
  if (typed.length < 8) {
    console.error('Passphrase required (>= 8 chars). Non-TTY: pass --passphrase-env <VAR>.');
    process.exit(2);
  }
  return typed;
}

async function runList(args: string[], rt: ResolvedCredsRuntime): Promise<number> {
  const json = args.includes('--json');
  const pIdx = args.indexOf('--provider');
  const provider = pIdx !== -1 ? args[pIdx + 1] : undefined;
  const metas = await rt.vault.list(provider ? { provider } : undefined);
  if (json) {
    rt.stdout(JSON.stringify({ ok: true, status: 'ok', credentials: metas }, null, 2) + '\n');
    return 0;
  }
  if (metas.length === 0) {
    rt.stdout('Credential vault is empty. Connect a provider first (e.g. `gbrain google connect` or `gbrain creds set`).\n');
    return 0;
  }
  for (const m of metas) {
    rt.stdout(
      `${m.id}  kind=${m.kind}  client_ref=${m.client_ref}  connected=${m.connected_at.slice(0, 10)}${
        m.last_refresh_ok_at ? `  last_refresh=${m.last_refresh_ok_at.slice(0, 10)}` : ''
      }\n`,
    );
  }
  return 0;
}

const USE_RISK: Readonly<Record<string, string>> = {
  exa: "Runs of gbrain dedupe with --exa may then spend money on this Exa account, within dedupe.exa_run_cap and dedupe.exa_total_cap_usd. Money already spent can't be taken back.",
  github: 'Nothing is read yet: each GitHub source also needs your yes (--source <id>). What a source has read is then in the brain for everyone who can use it.',
};

async function runUse(args: string[], rt: ResolvedCredsRuntime): Promise<number> {
  const json = args.includes('--json');
  const valued = SUBCOMMAND_FLAGS.use!.valued;
  const flag = (name: string): string | undefined => {
    const at = args.findIndex(a => a === name || a.startsWith(`${name}=`));
    return at === -1 ? undefined : args[at]!.includes('=') ? args[at]!.slice(name.length + 1) : args[at + 1];
  };
  const [name, mode, extra] = args.filter((a, i) => !a.startsWith('--') && !valued.includes(args[i - 1] ?? ''));
  const provider = ALL_SAVED_KEY_PROVIDERS.find(p => p.provider === name);
  const sourceId = flag('--source');
  const secrets: string[] = [];
  try {
    if (!provider || (mode !== 'on' && mode !== 'off') || extra !== undefined || (sourceId !== undefined && provider.provider !== 'github')) {
      throw new CredentialError('creds_input_invalid', ` (usage: gbrain creds use <${ALL_SAVED_KEY_PROVIDERS.map(p => p.provider).join('|')}> on|off; --source <id> only with github)`);
    }
    const id = savedKeyId(provider.provider);
    if (!(rt.vault instanceof FileVaultBackend)) throw new CredentialError('creds_internal', ' (this vault has no switch)');
    const entry = await rt.vault.get(id);
    if (!entry) throw new CredentialError('not_connected', ` for ${id}`);
    if (entry.secret.token) secrets.push(entry.secret.token);
    if (sourceId !== undefined) return await runUseForSource(sourceId, mode === 'on', entry, rt.vault, flag('--expect'), args, rt);
    if (mode === 'on' && !entry.meta.use_allowed_at) {
      const consent = await consentGate({
        command: 'creds use', effects: ['credentials'], actor: 'user',
        what: `Let GBrain call ${provider.name} with the saved key ${id}`,
        why: `${provider.name} calls that need a key fail until one is available.`,
        risk: USE_RISK[provider.provider] ?? `Searches, imports and background jobs may then spend money on this ${provider.name} account, within the spending limits set in GBrain. Money already spent can't be taken back.`,
        user_message: `May GBrain use your saved ${provider.name} key?${USE_RISK[provider.provider] ? '' : ' Background jobs may spend money with it.'} You can stop it later with: gbrain creds use ${provider.provider} off`,
        argv: ['gbrain', 'creds', 'use', provider.provider, 'on'], args,
      }, { json, env: { preapprovals: {} } });
      if (!consent) return 3;
    }
    if (mode === 'off' || !entry.meta.use_allowed_at) await rt.vault.setProviderKeyUse(id, mode === 'on', mode === 'on' ? grantGeneration(entry) : undefined);
    const notice = otherKeyInUseNotice(provider.provider, rt.env, !!entry.meta.use_first_at);
    if (json) rt.stdout(JSON.stringify({ ok: true, credential_id: id, use: mode, notice }, null, 2) + '\n');
    else rt.stdout(mode === 'on'
      ? `${provider.provider in USE_RISK ? savedKeySavedNotice(provider.provider, {}) : `GBrain now uses the saved ${provider.name} key (${id}), background jobs included.`}${notice ? ` ${notice}` : ''}\n`
      : `GBrain no longer uses the saved ${provider.name} key (${id}). The key is still saved.${provider.provider === 'github' ? ' Each GitHub source needs your yes again before it reads with it.' : ''}${notice ? ` ${notice}` : ''}\n`);
    return 0;
  } catch (err) {
    return handleUnexpectedCredsError(err, { command: 'creds use', json, secrets, rt });
  }
}

/** One GitHub source reading with the saved key: shows the repositories first, and `--yes` counts only for the list that was shown (`--expect`). */
async function runUseForSource(sourceId: string, on: boolean, entry: CredentialEntry, vault: FileVaultBackend, expect: string | undefined, args: string[], rt: ResolvedCredsRuntime): Promise<number> {
  const json = args.includes('--json');
  let yes: GitHubSourceYes | null = null;
  if (on) {
    const shown = await withBrain(engine => previewGitHubSource(engine, sourceId, entry)).catch((err: unknown) => {
      throw err instanceof GitHubSourceRefusal ? new CredentialError('creds_input_invalid', ` (${err.message})`) : err;
    });
    const named = (visibility: RepoAccess['visibility']) => shown.repositories.filter(r => r.visibility === visibility).map(r => r.renamed_to ? `${r.name} (now ${r.renamed_to})` : r.name).join(', ') || 'none';
    const consent = await consentGate({
      command: 'creds use', effects: ['credentials'], actor: 'user',
      what: `Let the GitHub source "${sourceId}" read these repositories with the saved key. Private: ${named('private')}. Public: ${named('public')}. Not found with this key: ${named('not_found')}`,
      why: `The source reads nothing with the saved key until you allow it.`,
      risk: 'Their issues, pull requests and comments are then in the brain for everyone who can use it, and background syncs keep them up to date. A private repository that is added later is not read until you allow it here.',
      user_message: `May the GitHub source "${sourceId}" read these repositories with your saved GitHub key? Private: ${named('private')}. Public: ${named('public')}. Everyone who can use this brain can then see their issues, pull requests and comments. You can stop it later with: gbrain creds use github off --source ${sourceId}`,
      argv: ['gbrain', 'creds', 'use', 'github', 'on', '--source', sourceId, '--expect', shown.confirm],
      args: expect === shown.confirm ? args : args.filter(a => a !== '--yes'),
    }, { json, env: { preapprovals: {} } });
    if (!consent) return 3;
    yes = shown.yes;
  }
  if (!await vault.setGitHubSourceUse(sourceId, yes, on ? grantGeneration(entry) : undefined)) throw new CredentialError('not_connected', ` for ${entry.id}`);
  const notice = otherKeyInUseNotice('github', rt.env);
  if (json) rt.stdout(JSON.stringify({ ok: true, credential_id: entry.id, source_id: sourceId, use: on ? 'on' : 'off', private_repositories: yes?.private_repos.map(r => r.name) ?? [], notice }, null, 2) + '\n');
  else rt.stdout(`GitHub source "${sourceId}" ${on ? 'now reads' : 'no longer reads'} with the saved key.${on ? ` To read it now: gbrain sync --source ${sourceId}` : ' What it read before stays in the brain.'}${notice ? ` ${notice}` : ''}\n`);
  return 0;
}

async function withBrain<T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const cfg = loadConfig();
  if (!cfg) throw new CredentialError('creds_input_invalid', ' (there is no brain here yet; run gbrain init)');
  const { createEngine } = await import('../core/engine-factory.ts');
  const engineConfig = toEngineConfig(cfg);
  const engine = await createEngine(engineConfig);
  await engine.connect(engineConfig);
  try { return await run(engine); } finally { await engine.disconnect(); }
}

async function runEncryption(sub: 'encrypt' | 'decrypt', args: string[], rt: ResolvedCredsRuntime): Promise<number> {
  const json = args.includes('--json');
  try {
    if (args.some(a => !a.startsWith('--'))) throw new CredentialError('creds_input_invalid', ` (usage: gbrain creds ${sub} [--json])`);
    if (!(rt.vault instanceof FileVaultBackend)) throw new CredentialError('creds_internal', ' (this vault has its own encryption)');
    const { path } = rt.vault;
    const done = sub === 'encrypt' ? await rt.vault.encrypt('asked') : await rt.vault.decrypt();
    const sign_ins_readable = sub === 'encrypt' ? (await tendSignIns(path, async () => {})).map(notice => notice.message) : [];
    const back = sub === 'decrypt' ? await returnSignIns(path) : { returned: [], kept: [] };
    const status = sub === 'encrypt' && done === 'nothing_saved' && existsSync(path) && await rt.vault.encrypted() ? 'encrypted' : done; // only sign-ins were saved
    const key_backup = await backUpStoredKey(path);
    const text = {
      encrypted: `The saved keys in ${path} are encrypted. GBrain opens them by itself on this computer. An older GBrain refuses the file; run \`gbrain creds decrypt\` before you go back to one. Copies made before now can still be read.`,
      already_encrypted: `The saved keys in ${path} are encrypted, and this computer can open them.`,
      left_unencrypted: `The saved keys in ${path} were left as they are.`,
      nothing_saved: 'No keys are saved yet. The first one you save will be encrypted.',
      decrypted: `The saved keys in ${path} are no longer encrypted. They stay that way until you run \`gbrain creds encrypt\`.`,
      not_encrypted: `The saved keys in ${path} aren't encrypted, so nothing changed.`,
    }[status];
    const advice = key_backup === 'exported' ? ' The only backup of the key that opens them is on this computer. Make one with `gbrain custody backup --out <file>`, and keep it away from this computer.'
      : key_backup === 'failed' ? ' The backup of the key that opens them failed. Run `gbrain custody backup --to-storage` to see why.'
      : key_backup === 'no_storage' ? ' No backup holds the key that opens them yet. Make one with `gbrain custody backup --out <file>`, and keep it away from this computer.' : '';
    rt.stdout(json ? JSON.stringify({ ok: true, status, key_backup, ...(sign_ins_readable.length ? { sign_ins_readable } : {}), ...(back.returned.length ? { sign_ins_returned: back.returned } : {}), ...(back.kept.length ? { sign_ins_kept: back.kept } : {}) }, null, 2) + '\n' : [
      `${text}${advice}`, ...sign_ins_readable,
      ...(back.returned.length ? [`An older GBrain can use these sign-ins again: ${back.returned.join(', ')}.`] : []),
      ...(back.kept.length ? [`An older GBrain doesn't know these sign-ins. They stay saved for when you come back: ${back.kept.join(', ')}.`] : []),
    ].join('\n') + '\n');
    return 0;
  } catch (err) {
    return handleUnexpectedCredsError(err, { command: `creds ${sub}`, json, secrets: [], rt });
  }
}

/** The keys the owner picked to go to 1Password too. */
const onePasswordSends = async (vault: CredentialVault): Promise<Record<string, OnePasswordSent>> => (await vault.get(ONEPASSWORD_CONNECTION_ID))?.meta.onepassword_vault?.sends ?? {};

async function runRemove(args: string[]): Promise<void> {
  const json = args.includes('--json');
  const id = args.find((a) => !a.startsWith('--'));
  if (!id) {
    console.error('Usage: gbrain creds remove <id>   (ids from `gbrain creds list`)');
    process.exit(2);
  }
  const vault = openVault();
  const entry = await vault.get(id), signIn = entry?.secret.sign_in;
  const synced = entry?.meta.onepassword !== undefined && !id.startsWith(`${ONEPASSWORD_PROVIDER}:`);
  const picked = (await onePasswordSends(vault))[id], sent = picked?.item_id ?? picked?.sending;
  const throughConnect = serverInEnv(process.env) !== null || (await vault.get(ONEPASSWORD_CONNECTION_ID))?.meta.onepassword_vault?.server !== undefined;
  const deleted = signIn ? await deleteCredentialAsync(signIn.provider, { account: id.slice(signIn.provider.length + 1) }) : await vault.delete(id);
  const left = deleted ? readableSignIns().find(copy => id === `${copy.provider}:default`)?.files.join(', ') : undefined;
  if (json) {
    process.stdout.write(JSON.stringify({ ok: deleted, status: deleted ? 'removed' : 'not_found', ...(left ? { readable_sign_in: left } : {}) }, null, 2) + '\n');
  } else {
    process.stdout.write(deleted ? `Removed ${id}.${sent ? ` You picked it to go to 1Password too, ${throughConnect ? 'but its item stays there, because a Connect server can only delete for good. If you don\'t need it, delete it in 1Password yourself.' : `so the next sync moves its item there to the archive. To leave the item where it is: gbrain creds 1password send --stop ${id}`}` : synced ? ' It came from 1Password and stays there. GBrain brings it back only when its item changes.' : ''}${left ? `${sent ? '\n' : ' '}GBrain can still use the sign-in in ${left}. To remove that one too, delete the file.` : ''}\n` : `No credential ${id}.\n`);
  }
  if (!deleted) setCliExitVerdict(1);
}

async function runExport(args: string[]): Promise<void> {
  const json = args.includes('--json');
  const outIdx = args.indexOf('--out');
  const out = outIdx !== -1 ? args[outIdx + 1] : undefined;
  if (!out) {
    console.error('Usage: gbrain creds export --out <file> [--ids a,b] [--passphrase-env VAR]');
    process.exit(2);
  }
  const idsIdx = args.indexOf('--ids');
  const onlyIds = idsIdx !== -1 ? (args[idsIdx + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean) : null;

  const vault = openVault();
  const metas = await vault.list();
  const chosen = metas.filter((m) => m.provider !== ONEPASSWORD_PROVIDER && m.provider !== CHAT_LOGIN_PROVIDER && (!onlyIds || onlyIds.includes(m.id)));
  if (metas.some(m => m.id === ONEPASSWORD_CONNECTION_ID)) process.stderr.write('The 1Password connection stays on this computer. Keys that came from it are in the export. On the other one, connect again as you did here, such as with: gbrain creds 1password connect --stdin\n');
  if (chosen.length === 0) {
    console.error(onlyIds ? `No matching credentials for --ids ${onlyIds.join(',')}.` : 'Vault is empty; nothing to export.');
    process.exit(1);
  }

  const entries: CredentialEntry[] = [], sends = await onePasswordSends(vault);
  for (const m of chosen) {
    // Testing-mode custody warning (D3-A): the 7-day expiry travels with the tokens.
    if (m.provider === 'google' && m.client_ref === 'byo' && m.consent_publish_state !== 'production') {
      process.stderr.write(
        `warning: ${m.id} — consent screen not known to be published to Production; ` +
          `if it's still in Testing, the transferred refresh token dies within 7 days. ` +
          `Publish first (https://console.cloud.google.com/auth/audience) or expect weekly re-auth on the target.\n`,
      );
    }
    const full = await vault.get(m.id);
    if (full && sends[m.id]?.own) delete full.meta.onepassword; // on the other computer it is the owner's own key, which follows no item
    if (full) entries.push(full);
  }
  // Refresh tokens are bound to the client that minted them: every selected byo
  // account's issuing client (provider-wide or personal) travels with the bundle.
  const clients: ProviderClientRecord[] = [];
  const pushClient = (c: ProviderClientRecord) => {
    if (!clients.some((p) => p.provider === c.provider && p.client_id === c.client_id && (p.account ?? '') === (c.account ?? ''))) {
      clients.push(c);
    }
  };
  for (const e of entries) {
    if (e.kind !== 'oauth2' || e.client_ref !== 'byo') continue;
    let client: ProviderClientRecord | null = null;
    if (e.meta.client_id) {
      client = isGrantVault(vault)
        ? await vault.getClientById(e.provider, e.meta.client_id, e.meta.account)
        : await vault.getClient(e.provider);
      if (client && (client.client_id !== e.meta.client_id || (client.account && client.account !== (e.meta.account ?? '').toLowerCase()))) {
        client = null;
      }
    } else if (isGrantVault(vault)) {
      const wide = (await vault.listClients(e.provider)).filter((c) => !c.account);
      client = wide.length === 1 ? wide[0]! : null;
    } else {
      client = await vault.getClient(e.provider);
    }
    if (!client) {
      const msg = `Cannot export ${e.id}: its issuing OAuth client${e.meta.client_id ? ` (${e.meta.client_id})` : ''} is missing from the vault.`;
      if (json) {
        process.stdout.write(JSON.stringify({ ok: false, status: 'error', error: { message: msg } }, null, 2) + '\n');
      } else {
        console.error(msg);
      }
      process.exit(1);
    }
    // Pin legacy single-client exports so import order on a multi-client vault stays exact.
    e.meta = { ...e.meta, client_id: client.client_id };
    pushClient(client);
  }

  const passphrase = await passphraseFrom(args);
  const bundle = exportBundle({ credentials: entries, clients }, passphrase);
  writeFileSync(out, JSON.stringify(bundle, null, 2) + '\n', { mode: 0o600 });
  if (json) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        status: 'exported',
        out,
        credentials: entries.map((e) => e.id),
        clients: clients.map((c) => c.provider),
        next_action: { command: `gbrain creds import ${out}` },
      }, null, 2) + '\n',
    );
    return;
  }
  process.stdout.write(
    `Exported ${entries.length} credential(s) + ${clients.length} client record(s) to ${out} (encrypted).\n` +
      `Import on the target with: gbrain creds import ${out}\n`,
  );
}

async function runImport(args: string[]): Promise<void> {
  const json = args.includes('--json');
  // Positional = first non-flag token that is NOT a valued flag's value
  // (`--passphrase-env VAR bundle.json` must not pick up `VAR` as the file).
  const VALUED_FLAGS = new Set(['--passphrase-env']);
  let file: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUED_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('--')) continue;
    file = a;
    break;
  }
  if (!file) {
    console.error('Usage: gbrain creds import <bundle-file> [--passphrase-env VAR] [--json]');
    process.exit(2);
  }
  const fail = (message: string): never => {
    if (json) {
      process.stdout.write(JSON.stringify({ ok: false, status: 'error', error: { message } }, null, 2) + '\n');
    } else {
      console.error(message);
    }
    process.exit(1);
  };
  let bundle: EncryptedBundle;
  try {
    bundle = JSON.parse(readFileSync(file, 'utf-8')) as EncryptedBundle;
  } catch (e) {
    return fail(`Could not read bundle: ${e instanceof Error ? e.message : String(e)}`);
  }
  const passphrase = await passphraseFrom(args);
  let payload;
  try {
    payload = importBundle(bundle, passphrase);
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  const vault = openVault();
  const destClientsByProvider = new Map<string, ProviderClientRecord[]>();
  const getDestClients = async (provider: string): Promise<ProviderClientRecord[]> => {
    const cached = destClientsByProvider.get(provider);
    if (cached) return cached;
    const list = isGrantVault(vault)
      ? await vault.listClients(provider)
      : ((await vault.getClient(provider)) ? [await vault.getClient(provider) as ProviderClientRecord] : []);
    destClientsByProvider.set(provider, list);
    return list;
  };
  // Validate every BYO OAuth2 entry (binding legacy unbound entries and resolving an exact account-compatible issuer) before mutating the vault.
  const resolvedClients = new Map<string, ProviderClientRecord>();
  for (const e of payload.credentials) {
    if (e.kind !== 'oauth2' || e.client_ref !== 'byo') continue;
    if (!e.meta.client_id) {
      const providerWide = payload.clients.filter((c) => c.provider === e.provider && !c.account);
      if (providerWide.length !== 1) {
        return fail(`Cannot determine the issuing OAuth client for ${e.id}; export it again from the original vault.`);
      }
      e.meta = { ...e.meta, client_id: providerWide[0]!.client_id };
    }
    const acct = (e.meta.account ?? '').toLowerCase();
    const findMatch = (list: readonly ProviderClientRecord[]) =>
      list.find((c) => c.provider === e.provider && c.client_id === e.meta.client_id && c.account === acct)
      ?? list.find((c) => c.provider === e.provider && c.client_id === e.meta.client_id && !c.account);
    const destClients = await getDestClients(e.provider);
    const bundleMatch = findMatch(payload.clients);
    if (bundleMatch && !bundleMatch.account && acct) {
      const shadowingDest = destClients.find(
        (c) => c.provider === e.provider && c.client_id === e.meta.client_id && c.account === acct,
      );
      if (shadowingDest && shadowingDest.client_secret !== bundleMatch.client_secret) {
        return fail(
          `Cannot import ${e.id}: destination vault has an account-scoped OAuth client for ${acct} (${e.meta.client_id}) ` +
            'with a different secret that would shadow the bundle provider-wide client; purge the account client first.',
        );
      }
    }
    const resolved = bundleMatch ?? findMatch(destClients);
    if (!resolved) {
      return fail(`Cannot import ${e.id}: issuing OAuth client ${e.meta.client_id} is missing from both the bundle and destination vault.`);
    }
    resolvedClients.set(e.id, resolved);
  }
  const committedClients = new Set<ProviderClientRecord>();
  // Each grant gets a fresh generation on this vault, committed together with
  // its resolved issuing client (bundle or destination) so multi-client imports
  // never prune a destination issuer validated during preflight.
  if (vault instanceof FileVaultBackend) await compareNext(vault, payload.credentials.map(e => e.id));
  const sends = await onePasswordSends(vault);
  for (const e of payload.credentials) {
    delete e.meta.use_allowed_at;
    delete e.meta.github_sources; // the yes was for the other computer's sources
    delete e.meta.use_first_at;
    // It can be older than the key in 1Password. One that also goes there is compared; any other one keeps its mark, and the sync reads its item again.
    if (Object.hasOwn(sends, e.id)) delete e.meta.onepassword;
    const matchingClient = resolvedClients.get(e.id);
    if (isGrantVault(vault)) {
      await vault.commitGrant({
        entry: e,
        ...(matchingClient ? { client: matchingClient } : {}),
        expectedGeneration: grantGeneration(await vault.get(e.id)),
      });
      if (matchingClient) committedClients.add(matchingClient);
    } else {
      if (matchingClient) {
        await vault.putClient(matchingClient);
        committedClients.add(matchingClient);
      }
      await vault.put(e);
    }
  }
  for (const c of payload.clients) {
    if (!committedClients.has(c)) await vault.putClient(c);
  }
  const off = payload.credentials.map(c => c.id).filter(isProviderKeyId);
  if (off.length > 0) process.stderr.write(`GBrain doesn't use imported provider keys until you allow it: ${off.map(id => `gbrain creds use ${id.split(':')[0]} on`).join(', ')}\n`);
  if (json) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        status: 'imported',
        imported: payload.credentials.map((c) => c.id),
        clients: payload.clients.map((c) => c.provider),
      }, null, 2) + '\n',
    );
  } else {
    process.stdout.write(
      `Imported ${payload.credentials.length} credential(s): ${payload.credentials.map((c) => c.id).join(', ')}\n`,
    );
  }
}

const HELP = `gbrain creds — the credential vault (provider-agnostic)

  list     [--provider p] [--json]        redacted inventory
  set      <provider> [--account <acct>] [--kind api_key|bearer] [--scopes <csv>]
           [--label <text>] [--offline-capable] [--mutating] [--replace]
           (--from-env <VAR> | --stdin) [--json]
                                          store an API key or bearer token (fail-closed)
  status   [--provider <p> | --ids <csv>] [--json]
                                          secret-free authoritative readiness snapshot
  run      --env <NAME>=<id> [--env ...] -- <command> [arguments]
                                          start a program with saved keys in its environment
  use      <openai|anthropic|gemini|voyage|exa|github> on|off [--yes] [--json]
                                          let GBrain call that provider with the saved key
                                          (background jobs included), or stop it and keep the key
  use      github on|off --source <id> [--expect <code> --yes] [--json]
                                          show the repositories a GitHub source would read with
                                          the saved key, then allow it or stop it
  remove   <id> [--json]                  delete one credential
  export   --out <file> [--ids a,b] [--passphrase-env VAR] [--json]
                                          encrypted transfer bundle (hosted upgrade)
  import   <file> [--passphrase-env VAR]  inverse of export
  encrypt  [--json]                       encrypt the saved keys (needs a confirmed recovery key:
                                          gbrain custody), or repair the keys that open them
  decrypt  [--json]                       write them back unencrypted, for an older gbrain
  1password connect|preview|sync|status|test|restore|disconnect
                                          bring keys in from one 1Password vault and keep them up to
                                          date (gbrain creds 1password --help)

Secrets live in ~/.gbrain/credentials.json (0600), encrypted once \`gbrain custody\` is set up. Provider connect flows:
  gbrain google connect`;

const SUBCOMMAND_FLAGS: Record<string, { booleans: readonly string[]; valued: readonly string[] }> = {
  list: { booleans: ['--json', '--help', '-h'], valued: ['--provider'] },
  use: { booleans: ['--json', '--yes', '--help', '-h'], valued: ['--source', '--expect'] },
  remove: { booleans: ['--json', '--help', '-h'], valued: [] },
  encrypt: { booleans: ['--json', '--help', '-h'], valued: [] },
  decrypt: { booleans: ['--json', '--help', '-h'], valued: [] },
  export: { booleans: ['--json', '--help', '-h'], valued: ['--out', '--ids', '--passphrase-env'] },
  import: { booleans: ['--json', '--help', '-h'], valued: ['--passphrase-env'] },
};

function checkSubcommandFlags(
  args: string[],
  spec: { booleans: readonly string[]; valued: readonly string[] },
): { error: string | null; help: boolean; json: boolean } {
  const end = args.indexOf('--');
  const flagSlice = end === -1 ? args : args.slice(0, end);
  const json = flagSlice.includes('--json');
  let help = false;
  for (let i = 0; i < flagSlice.length; i++) {
    const token = flagSlice[i]!;
    if (!token.startsWith('-') || token === '-') continue;
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    if (spec.booleans.includes(name)) {
      if (inline !== undefined) return { error: `flag ${name} takes no value`, help, json };
      if (name === '--help' || name === '-h') help = true;
      continue;
    }
    if (spec.valued.includes(name)) {
      if (inline === undefined) {
        if (i + 1 >= flagSlice.length || flagSlice[i + 1]!.startsWith('--')) {
          return { error: `missing value for ${name}`, help, json };
        }
        i++;
      }
      continue;
    }
    return { error: `unknown flag ${name}`, help, json };
  }
  return { error: null, help, json };
}

export async function executeCreds(args: string[], deps?: CredsRuntimeDeps): Promise<number> {
  const [sub, ...rest] = args;
  const rt = resolveRuntime(deps);
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    rt.stdout(HELP + '\n');
    return 0;
  }
  if (sub === 'set') return runSet(rest, rt);
  if (sub === 'status') return runStatus(rest, rt);
  if (sub === 'run') return runWithKeys(rest, rt, (error, opts) => handleUnexpectedCredsError(error, { ...opts, rt }));
  if (sub === '1password') return runOnePassword(rest, rt, (error, opts) => handleUnexpectedCredsError(error, { ...opts, rt }));
  if (Object.hasOwn(SUBCOMMAND_FLAGS, sub)) {
    const checked = checkSubcommandFlags(rest, SUBCOMMAND_FLAGS[sub]!);
    if (checked.error !== null) {
      return emitCredsError(
        new CredentialError('creds_input_invalid', ` (${checked.error} for creds ${sub})`),
        { json: checked.json, secrets: [], rt },
      );
    }
    if (checked.help) {
      rt.stdout(HELP + '\n');
      return 0;
    }
    if (sub === 'list') return runList(rest, rt);
    if (sub === 'use') return runUse(rest, rt);
    if (sub === 'encrypt' || sub === 'decrypt') return runEncryption(sub, rest, rt);
    if (sub === 'remove') {
      await runRemove(rest);
      return 0;
    }
    if (sub === 'export') {
      await runExport(rest);
      return 0;
    }
    if (sub === 'import') {
      await runImport(rest);
      return 0;
    }
  }
  rt.stderr(`Unknown subcommand: ${sub}\n`);
  rt.stdout(HELP + '\n');
  if (!deps) process.exit(2);
  return 2;
}

export async function runCreds(args: string[]): Promise<void> {
  const code = await executeCreds(args);
  if (code !== 0) setCliExitVerdict(code);
}
