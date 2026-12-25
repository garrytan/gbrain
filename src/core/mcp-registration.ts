/**
 * mcp-registration.ts — shared MCP-registration helpers: the per-harness
 * registration profile (`registrationProfile`) and serve argv every stdio
 * registration gbrain writes or prints builds from (setup, readiness, init's
 * quickstart, `bootstrap hooks` for Claude Code / Codex / opencode, the
 * Hermes writer, the plugin generator), plus the HTTP+bearer
 * wiring helpers (extracted from src/commands/connect.ts for #4043 [F5]: the
 * harness lane in src/core/bootstrap/ needs these, and core must not import
 * from commands). connect.ts re-exports everything here, so its public
 * surface and tests are unchanged.
 */

import { shellQuote } from './shell-quote.ts';
import type { McpSurface } from '../mcp/surface.ts';
import { STDIO_MEMBER_FLAG } from './stdio-member-flag.ts';

export { shellQuote };

/**
 * Where a stdio registration gbrain writes or prints is going: the harness
 * decides the default profile (`registrationProfile`). `other` covers every
 * host gbrain only prints a line for (Grok Build, opencode, Pi, a generic
 * stdio host) and `gbrain mcp expose`.
 */
export type RegistrationHarness = 'claude-code' | 'codex' | 'hermes' | 'opencode' | 'openclaw' | 'other';

/** A registration's callable surface (`serve --surface`) and its listing (`serve --advertise`, null = the whole surface). */
export interface RegistrationProfile { surface: McpSurface; advertise: McpSurface | null }

/**
 * starter, listing only the seven memory verbs, get_page, correct and request_tools
 * (`serve --surface starter --advertise verbs`): every new registration's
 * profile from 2026-10-24 (gbrain-evals#191; harness-evals#70 approved the
 * verbs listing on 2026-10-25), and still the default everywhere but Codex.
 * Everything starter allows stays callable, and request_tools returns any
 * tool's full schema.
 */
export const STARTER_PROFILE: Readonly<RegistrationProfile> = Object.freeze({ surface: 'starter', advertise: 'verbs' });

/**
 * The 25-tool memory core, listed in full (`serve --surface core`):
 * for hosts like Codex that do not reload their tool list after
 * `request_tools`, keeping tools/list well under 5K tokens while exposing
 * everyday memory, search, page, graph and correction tools directly.
 */
export const CORE_PROFILE: Readonly<RegistrationProfile> = Object.freeze({ surface: 'core', advertise: null });

/** Every operation, listed in full (`serve --surface full`). */
export const FULL_PROFILE: Readonly<RegistrationProfile> = Object.freeze({ surface: 'full', advertise: null });

/**
 * The default each harness ships with. Codex registers core: Codex does not
 * reload its tool list after `request_tools`, while full (~200 tools) costs
 * ~40K+ tokens per turn; core lists the 25 memory tools directly under 5K
 * tokens. Every other harness keeps starter listing the verbs.
 */
const SHIPPED_DEFAULT: Readonly<Partial<Record<RegistrationHarness, 'core' | 'starter' | 'full'>>> = { codex: 'core' };

/** The harnesses whose default a config key can turn (`defaultSurfaceKey`): the ones gbrain setup writes an entry for. */
export const DEFAULT_SURFACE_HARNESSES = ['claude-code', 'codex', 'hermes'] as const;
export type DefaultSurfaceHarness = typeof DEFAULT_SURFACE_HARNESSES[number];

/**
 * The file-plane activation and rollback knob for one harness's default:
 * `gbrain config set mcp.default_surface_codex full|starter|core` overrides
 * Codex's default, and `config unset` returns to the shipped default. Setup
 * reads it on every run, so a re-run moves default-origin entries to it without
 * a release.
 */
export function defaultSurfaceKey(harness: DefaultSurfaceHarness): string {
  return `mcp.default_surface_${harness.replace('-', '_')}`;
}

export function isDefaultSurfaceKey(key: string): boolean {
  return DEFAULT_SURFACE_HARNESSES.some((h) => defaultSurfaceKey(h) === key);
}

/**
 * The profile a new registration for `harness` gets when the user chose no
 * surface: the harness's knob (file plane `mcp.default_surface_<harness>`,
 * `core`, `starter` or `full`), else its shipped default. Every writer and
 * printed registration line reads this one function: setup, the bootstrap
 * harness lane, init's readiness line and the Hermes writer.
 */
export function registrationProfile(harness: RegistrationHarness, config?: { mcp?: object } | null): RegistrationProfile {
  const knob = (DEFAULT_SURFACE_HARNESSES as readonly string[]).includes(harness)
    ? (config?.mcp as Record<string, unknown> | undefined)?.[defaultSurfaceKey(harness as DefaultSurfaceHarness).slice('mcp.'.length)]
    : undefined;
  const shipped = SHIPPED_DEFAULT[harness] ?? 'starter';
  const choice = knob === 'core' || knob === 'starter' || knob === 'full'
    ? knob
    : shipped === 'full' && sessionWidenOff((config?.mcp as Record<string, unknown> | undefined)?.allow_session_widen)
      ? 'starter'
      : shipped;
  return { ...(choice === 'full' ? FULL_PROFILE : choice === 'core' ? CORE_PROFILE : STARTER_PROFILE) };
}

/** Whether an `mcp.allow_session_widen` value turns session widening off: the one check `gbrain serve` and setup share. */
export function sessionWidenOff(v: unknown): boolean {
  return v === false || (typeof v === 'string' && /^(false|0|off|no)$/i.test(v.trim()));
}

/** Whether two profiles render the same serve argv (an advertise no narrower than the surface lists it whole). */
export function sameProfile(a: RegistrationProfile, b: RegistrationProfile): boolean {
  return stdioServeArgv('', a.surface, a.advertise).join(' ') === stdioServeArgv('', b.surface, b.advertise).join(' ');
}

/** The setup flags that pin a profile exactly: `--surface S`, plus `--advertise A` when it lists less than S. */
export function profileFlags(p: RegistrationProfile): string[] {
  return stdioServeArgv('', p.surface, p.advertise).slice(2);
}

/**
 * The surface the Codex and Claude Code plugin manifests pin: `full`, so every
 * tool stays callable on an existing plugin install.
 */
export const PLUGIN_SURFACE: McpSurface = 'full';

/**
 * The profile each plugin manifest pins. Claude Code lists what `gbrain setup
 * claude-code` lists and loads the rest with request_tools; Codex does not
 * reload its tool list after request_tools, so its plugin lists every tool.
 */
export const PLUGIN_PROFILE: Readonly<Record<'claude-code' | 'codex', RegistrationProfile>> = Object.freeze({
  'claude-code': { surface: PLUGIN_SURFACE, advertise: 'verbs' },
  codex: { surface: PLUGIN_SURFACE, advertise: null },
});

/** A registration command's surface value (`verbs`, `core`, `starter` or `full`). */
export function isRegistrationSurface(v: unknown): v is McpSurface {
  return v === 'verbs' || v === 'core' || v === 'starter' || v === 'full';
}

const SURFACE_ORDER: readonly McpSurface[] = ['verbs', 'core', 'starter', 'full'];

/**
 * `<bin> serve --surface <surface> [--advertise <advertise>]`. `null` renders
 * a bare `<bin> serve` (config/default resolution): never-narrow keeps an
 * existing bare registration bare when it replaces it. `--advertise` is
 * written only when it is narrower than the surface.
 */
export function stdioServeArgv(bin: string, surface: McpSurface | null, advertise: McpSurface | null = null, stdioMember?: string): string[] {
  const member = stdioMember !== undefined ? [STDIO_MEMBER_FLAG, stdioMember] : [];
  if (!surface) return [bin, 'serve', ...member];
  return [bin, 'serve', '--surface', surface, ...(advertise && SURFACE_ORDER.indexOf(advertise) < SURFACE_ORDER.indexOf(surface) ? ['--advertise', advertise] : []), ...member];
}

/**
 * The listing a registration writes. A surface the user chose (flag or
 * GBRAIN_SURFACE) is listed in full; an existing registration keeps its own
 * `--advertise` (none on registrations written before the verbs listing); a
 * new registration lists what its harness's default profile lists.
 */
export function registrationAdvertise(opts: { userChoseSurface: boolean; prior?: { advertise?: McpSurface | null } | null; profile: RegistrationProfile }): McpSurface | null {
  if (opts.userChoseSurface) return null;
  if (opts.prior) return opts.prior.advertise ?? null;
  return opts.profile.advertise;
}

/** An existing registration's `--advertise` value, `null` when it lists everything it serves. */
export function registeredAdvertise(text: string): McpSurface | null {
  const m = /--advertise[\s=]+["']?(verbs|core|starter|full)\b/.exec(text);
  return m ? m[1] as McpSurface : null;
}

/**
 * The surface form of an existing registration's command text (`mcp get`
 * output, an opencode `command` array joined): the pinned value, `null` for
 * a bare `serve`, `undefined` when no serve command is visible.
 */
export function registeredSurface(text: string): McpSurface | null | undefined {
  const pinned = /--surface[\s=]+["']?(verbs|core|starter|full)\b/.exec(text);
  if (pinned) return pinned[1] as McpSurface;
  return /\bserve\b/.test(text) ? null : undefined;
}

export const REDACTED = '***';
export const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

export type UrlResult =
  | { ok: true; url: string; warning?: string }
  | { ok: false; error: string };

/**
 * Block link-local / cloud-metadata addresses — the one class of host that is
 * never a legitimate brain endpoint but IS a token-exfil target (e.g. the AWS/
 * GCP metadata service at 169.254.169.254). Deliberately does NOT block
 * localhost or RFC1918/LAN ranges: self-hosted brains on a private network are
 * a documented, supported topology (`gbrain serve --http --bind`).
 */
export function isLinkLocalOrMetadata(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true; // IPv4 link-local incl. cloud metadata
  if (h.startsWith('fe80:')) return true;                  // IPv6 link-local
  if (h === 'fd00:ec2::254') return true;                  // AWS IMDSv2 over IPv6
  // IPv4-mapped IPv6 (e.g. ::ffff:169.254.169.254 dotted, or ::ffff:a9fe:xxxx
  // hex where a9fe == 169.254) must not slip past the dotted-IPv4 check.
  const mapped = h.match(/^::ffff:(.+)$/);
  if (mapped) {
    if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(mapped[1])) return true;
    if (mapped[1].startsWith('a9fe:')) return true;
  }
  return false;
}

/** True for loopback hosts — the harness lane's `--url` guard [F3]. */
export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/**
 * Normalize an MCP URL to a canonical `<scheme>//<host><path>` ending in /mcp.
 * Explicit spec (not best-effort) — see plan D-codex findings.
 */
export function normalizeMcpUrl(input: string): UrlResult {
  const raw = (input ?? '').trim();
  if (!raw) {
    return { ok: false, error: 'Missing MCP URL. Usage: gbrain connect <https://host/mcp> --token <bearer>' };
  }
  // Require an explicit scheme. A bare `host:3131` parses as scheme `host:`
  // under WHATWG URL, so reject anything without `://`.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const guess = raw.replace(/^\/+/, '');
    return { ok: false, error: `Add an explicit scheme, e.g. https://${guess} (a bare host:port is ambiguous).` };
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: `Invalid URL: ${raw}` };
  }
  const scheme = u.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:') {
    return { ok: false, error: `Only http(s) URLs are supported (got ${u.protocol}).` };
  }
  if (u.username || u.password) {
    return { ok: false, error: 'Remove credentials from the URL (user:pass@host is not supported); pass the token via --token.' };
  }
  if (u.search) {
    return { ok: false, error: 'Remove the query string from the MCP URL.' };
  }
  if (isLinkLocalOrMetadata(u.hostname)) {
    return { ok: false, error: `Refusing to target a link-local / cloud-metadata address (${u.hostname}). Point the MCP URL at the brain host's real address.` };
  }
  const host = u.host; // host:port; hostname already lowercased by URL
  const path = u.pathname;
  const trimmed = path.replace(/\/+$/, '');
  const lower = trimmed.toLowerCase();
  let finalPath: string;
  if (path === '' || path === '/') {
    finalPath = '/mcp';
  } else if (lower === '/mcp') {
    finalPath = '/mcp';
  } else {
    return {
      ok: false,
      error: `Unexpected path '${path}'. Pass the full /mcp URL, e.g. ${scheme}//${host}${trimmed}/mcp`,
    };
  }
  const url = `${scheme}//${host}${finalPath}`;
  if (scheme === 'http:' && !isLoopbackHostname(u.hostname)) {
    return { ok: true, url, warning: 'Warning: http:// sends your bearer token unencrypted. Use https:// unless this is localhost.' };
  }
  return { ok: true, url };
}

/** The OAuth issuer is the server base — the /mcp endpoint's URL minus /mcp. */
export function issuerFromMcpUrl(url: string): string {
  return url.replace(/\/mcp$/, '');
}

export type TokenValidation = { ok: true } | { ok: false; error: string };

/** Reject empty/whitespace/control-char tokens (a newline is a header-injection vector). */
export function validateToken(token: string): TokenValidation {
  if (!token || !token.trim()) return { ok: false, error: 'Token is empty.' };
  if (/\s/.test(token)) return { ok: false, error: 'Token contains whitespace (space/tab/newline) — refusing (header-injection risk).' };
  if (/[\x00-\x1f\x7f]/.test(token)) return { ok: false, error: 'Token contains control characters — refusing (header-injection risk).' };
  return { ok: true };
}

export function isValidName(name: string): boolean {
  return NAME_RE.test(name);
}

/**
 * `claude mcp add` argv for an HTTP+bearer registration. `scope` is optional
 * and appended only when given — the claude CLI's default is `local`, so the
 * harness lane MUST pass 'user' explicitly; the connect lane's historical
 * argv (no scope) is byte-identical when omitted.
 */
export function buildClaudeMcpAddArgv(p: {
  name: string;
  url: string;
  headerToken: string;
  scope?: 'local' | 'user' | 'project';
}): string[] {
  return [
    'mcp', 'add', p.name,
    ...(p.scope ? ['--scope', p.scope] : []),
    '-t', 'http', p.url,
    '-H', `Authorization: Bearer ${p.headerToken}`,
  ];
}

/** Codex reads the bearer from an env var at runtime — the token is NOT in argv. */
export function buildCodexMcpAddArgv(p: { name: string; url: string; envVar: string }): string[] {
  return ['mcp', 'add', p.name, '--url', p.url, '--bearer-token-env-var', p.envVar];
}

/**
 * `opencode mcp add` argv for a remote HTTP server. The header value carries
 * opencode's `{env:VAR}` interpolation LITERALLY — opencode resolves it at
 * read time, so the token never enters argv or the config file (verified
 * against opencode 1.18.18; OPENCODE-CLI-PIN.md §mcp add).
 */
export function buildOpencodeMcpAddArgv(p: { name: string; url: string; envVar: string }): string[] {
  return ['mcp', 'add', p.name, '--url', p.url, '--header', `Authorization=Bearer {env:${p.envVar}}`];
}

/** Render `<binary> <argv...>` as a copy-pasteable, shell-safe command string. */
export function cmdString(binary: string, argv: string[]): string {
  return `${binary} ${argv.map(shellQuote).join(' ')}`;
}

/**
 * OAuth client-secret hygiene note. Moved here from src/commands/connect.ts
 * (cathedral-6: the agent-register lane extends it with scoped-to/expiry/
 * revoke lines and core must not import from commands); connect.ts re-exports
 * it, so its surface — and this text — is unchanged.
 */
export const OAUTH_SECRET_NOTE =
  'Note: the client secret is sensitive — store it like a password. It mints ' +
  'short-lived, scoped access tokens; revoke with `gbrain auth revoke-client`.';

/**
 * Paste-ready OpenClaw wiring block, run on the OpenClaw machine (never the
 * host that printed it, so it names no host path): a thin gbrain install for
 * the OAuth client minted for it, then OpenClaw's own `mcp add` for that
 * thin client's `gbrain serve`, which is a stdio bridge to the brain host
 * with this client's grant (#8543). The launcher resolves on the OpenClaw
 * machine. Deliberately NOT an mcpServers JSON entry: that key belongs to
 * installed bundle manifests, and the bundle plugin already registers gbrain.
 * A narrow home (`gbrainHome`) goes on both the init line and the entry.
 */
export function openclawThinClientBlock(opts: {
  issuerUrl: string;
  mcpUrl: string;
  clientId: string;
  clientSecret: string;
  gbrainHome?: string;
}): string {
  const home = opts.gbrainHome ? `GBRAIN_HOME=${shellQuote(opts.gbrainHome)}` : '';
  const init = (home ? `${home} ` : '') + cmdString('gbrain', [
    'init',
    '--mcp-only',
    '--issuer-url', opts.issuerUrl,
    '--mcp-url', opts.mcpUrl,
    '--oauth-client-id', opts.clientId,
    '--oauth-client-secret', opts.clientSecret,
  ]);
  const add = 'openclaw mcp add gbrain --command "$(command -v gbrain)" --arg serve --arg --surface --arg full'
    + (home ? ` --env ${home}` : '');
  return [
    '# On the OpenClaw machine, install the gbrain CLI, then run:',
    init,
    add,
    '',
    "On that thin client `gbrain serve` is a stdio bridge: OpenClaw's tool calls reach the brain host with this",
    "client's grant and nothing more. If gbrain's OpenClaw bundle plugin is installed there, it already registers",
    'gbrain: run only the init line.',
    ...(home ? [] : ['To keep this client apart from another gbrain on that machine, put the same GBRAIN_HOME=<dir> before',
      'the init line and add --env GBRAIN_HOME=<dir> to the mcp add line.']),
    "OpenClaw's native remote MCP client (streamable HTTP + `openclaw mcp login`) is the other scoped",
    'route, with its own OAuth login (docs/mcp/OPENCLAW.md).',
  ].join('\n');
}

export function redactToken(s: string, token: string | null): string {
  // Exact-substring scrub of the known token, plus a defense-in-depth pass over
  // any `Bearer <value>` shape the SDK/CLI might echo in a transformed form the
  // exact match would miss.
  let out = token ? s.split(token).join(REDACTED) : s;
  out = out.replace(/Bearer\s+\S+/gi, `Bearer ${REDACTED}`);
  return out;
}
