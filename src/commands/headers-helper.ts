/**
 * `gbrain connect headers-helper` — print `{"Authorization":"Bearer <token>"}`
 * on stdout for Codex `http_headers_helper` and Claude Code `headersHelper`.
 *
 * Engine-free, zero local DB required. Reads credentials from GBrain's private
 * mode-0600 store (or an explicit `--credentials-file`), reuses or refreshes
 * OAuth access tokens via `remote-token-cache.ts`, and never leaks secrets to
 * stderr.
 */
import { join } from 'node:path';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { resolveCallerPath } from '../core/caller-path.ts';
import { configDir } from '../core/config.ts';
import { validateHarnessArguments } from '../core/harness/arguments.ts';
import { readCredentials, redactCredentialSecrets, type HarnessCredentials } from '../core/harness/credentials.ts';
import {
  defaultConfigPathForHeadersHelper,
  formatHeadersHelperOutput,
  headersHelperCredentialsPath,
  headersHelperStoreRoot,
  headersHelperTokenCacheDir,
  isHeadersHelperHarness,
  resolveHeadersHelperToken,
} from '../core/harness/headers-helper.ts';
import { harnessAdapter } from '../core/harness/registry.ts';
import { isValidName } from '../core/mcp-registration.ts';

const HELP = [
  'gbrain connect headers-helper [--refresh] [--timeout-ms <ms>]',
  'gbrain connect headers-helper --harness <codex|claude-code> [--name <name>] [--refresh] [--timeout-ms <ms>]',
  'gbrain connect headers-helper --credentials-file <private-file> [--refresh] [--timeout-ms <ms>]',
  '',
  'For harness invocation (Codex http_headers_helper / Claude Code headersHelper):',
  'prints {"Authorization":"Bearer <token>"} on stdout. Reads credentials from',
  "GBrain's mode-0600 store, renews expiring OAuth tokens via client_credentials,",
  'and never logs secrets. Operators renewing tokens without printing a bearer',
  'token to stdout should run: gbrain connect <url> --harness <codex|claude-code> --credentials-file <file> --install --headers-helper --fresh-token',
].join('\n');

function normalizeMcpDestinationUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('unsupported protocol');
  }
  parsed.hash = '';
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  return parsed.toString();
}

export interface RunHeadersHelperDeps {
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  env?: Readonly<Record<string, string | undefined>>;
  writeStdout?: (line: string) => void;
  writeStderr?: (line: string) => void;
}

export async function runHeadersHelper(args: string[], deps: RunHeadersHelperDeps = {}): Promise<void> {
  const writeStdout = deps.writeStdout ?? ((line: string) => console.log(line));
  const writeStderr = deps.writeStderr ?? ((line: string) => console.error(line));

  if (args.includes('--help') || args.includes('-h')) {
    writeStdout(HELP);
    return;
  }

  let loadedCreds: HarnessCredentials | undefined;
  try {
    validateHarnessArguments(args, {
      values: ['--credentials-file', '--harness', '--name', '--timeout-ms'],
      flags: ['--refresh'],
      aliases: { '--agent': '--harness' },
      exclusive: [['--credentials-file', '--harness']],
    });

    const value = (flag: string) => {
      const i = args.indexOf(flag);
      return i < 0 ? undefined : args[i + 1];
    };

    const rawTimeout = value('--timeout-ms');
    let timeoutMs: number | undefined;
    if (rawTimeout !== undefined) {
      if (!/^\d+$/.test(rawTimeout)) {
        throw new Error(`Invalid --timeout-ms '${rawTimeout}'; pass an integer in 1000..300000`);
      }
      timeoutMs = Number(rawTimeout);
      if (timeoutMs < 1000 || timeoutMs > 300_000) {
        throw new Error(`--timeout-ms must be between 1000 and 300000 (got ${rawTimeout})`);
      }
    }

    const rawCredFile = value('--credentials-file');
    const rawHarness = value('--harness') ?? value('--agent');
    const rawName = value('--name');
    if (rawName !== undefined && !rawHarness) {
      throw new Error('--name requires --harness');
    }

    let credentialsPath: string;
    let tokenCacheDir: string;
    if (rawCredFile) {
      credentialsPath = resolveCallerPath(rawCredFile, process.env, process.cwd());
      tokenCacheDir = join(configDir(), 'remote-tokens');
    } else if (rawHarness) {
      const adapter = harnessAdapter(rawHarness);
      if (!isHeadersHelperHarness(adapter.id)) {
        throw new Error('--harness must be codex or claude-code for headers-helper');
      }
      const name = rawName ?? 'gbrain';
      if (!isValidName(name)) throw new Error('Invalid connection name');
      const storeRoot = headersHelperStoreRoot(adapter.id, name, defaultConfigPathForHeadersHelper(adapter.id));
      credentialsPath = headersHelperCredentialsPath(storeRoot);
      tokenCacheDir = headersHelperTokenCacheDir(storeRoot);
    } else {
      credentialsPath = join(configDir(), 'credentials.json');
      tokenCacheDir = join(configDir(), 'remote-tokens');
    }

    // Best-effort pre-read so any subsequent error message can redact credential secrets.
    try {
      loadedCreds = readCredentials(credentialsPath);
    } catch { // silent-read-ok: resolveHeadersHelperToken will report the exact read/validation failure
    }

    // Claude Code supplies CLAUDE_CODE_MCP_SERVER_URL to headersHelper; verify it matches
    // the stored handoff's mcp_url before exchanging or emitting any bearer token.
    const harnessDestUrl = (deps.env ?? process.env).CLAUDE_CODE_MCP_SERVER_URL?.trim();
    if (harnessDestUrl) {
      let normalizedDest: string;
      try {
        normalizedDest = normalizeMcpDestinationUrl(harnessDestUrl);
      } catch {
        throw new Error('authentication_failed: CLAUDE_CODE_MCP_SERVER_URL is not a valid HTTP(S) URL');
      }
      const creds = loadedCreds ?? readCredentials(credentialsPath);
      loadedCreds = creds;
      if (normalizeMcpDestinationUrl(creds.mcp_url) !== normalizedDest) {
        throw new Error('authentication_failed: CLAUDE_CODE_MCP_SERVER_URL does not match stored credentials mcp_url');
      }
    }

    const resolved = await resolveHeadersHelperToken({
      credentialsPath,
      tokenCacheDir,
      refresh: args.includes('--refresh'),
      timeoutMs,
      fetchImpl: deps.fetchImpl,
      nowMs: deps.nowMs,
    });
    loadedCreds = resolved.credentials;
    writeStdout(formatHeadersHelperOutput(resolved.token));
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : 'headers-helper failed';
    writeStderr(redactCredentialSecrets(rawMsg, loadedCreds));
    setCliExitVerdict(1);
  }
}
