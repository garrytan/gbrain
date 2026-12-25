/**
 * #13130: Offline check for a leftover GBRAIN_DIRECT_DATABASE_URL in process.env,
 * ~/.gbrain/env, or ~/.gbrain/.env that targets another Postgres host or database than
 * database_url. Lives in src/commands/ (CLI/host plane), keeping src/core/ world-read-free.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactPgUrl } from '../core/url-redact.ts';
import { deriveDirectUrl, deriveSessionPoolerUrl } from '../core/supabase-pooler-url.ts';
import { splitDotenvLines } from '../core/env-trust.ts';

const DIRECT_ENV_ASSIGNMENT = /^(?:export\s+)?GBRAIN_DIRECT_DATABASE_URL\s*=\s*([^\r\n]*)$/;
const DIRECT_ENV_UNSET = /^unset\s+(?:-[a-zA-Z]+\s+)*.*\bGBRAIN_DIRECT_DATABASE_URL\b/;

export type StaticDirectMismatchKind = 'db_name' | 'supabase_ref' | 'port' | 'host';

interface ParsedPgRoute {
  host: string;
  port: string;
  database: string;
  supabaseRef: string | null;
}

function parsePgRoute(rawUrl: string): ParsedPgRoute | null {
  try {
    const parsed = new URL(rawUrl.replace(/^postgres(ql)?:\/\//, 'http://'));
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const user = decodeURIComponent(parsed.username || '');
    const refMatch = user.match(/^postgres\.([a-z0-9-]+)$/i);
    return {
      host,
      port: parsed.port || '5432',
      database: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')) || 'postgres',
      supabaseRef: refMatch ? refMatch[1]!.toLowerCase() : null,
    };
  } catch {
    return null;
  }
}

function parseEnvAssignmentValue(rawVal: string): string | null {
  const trimmed = rawVal.trim();
  if (!trimmed) return null;
  const dq = trimmed.match(/^"([^"]*)"(?:\s+#.*)?$/);
  if (dq) return dq[1]!.trim() || null;
  const sq = trimmed.match(/^'([^']*)'(?:\s+#.*)?$/);
  if (sq) return sq[1]!.trim() || null;
  const hash = trimmed.indexOf(' #');
  const val = (hash !== -1 ? trimmed.slice(0, hash) : trimmed).trim();
  return val || null;
}

/**
 * Safely extract the last effective literal postgres:// or postgresql://
 * GBRAIN_DIRECT_DATABASE_URL from ~/.gbrain/env or ~/.gbrain/.env without evaluating
 * shell commands or expansions.
 */
export function readDirectUrlFromEnvFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
    let result: string | null = null;
    for (const rawLine of splitDotenvLines(raw)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (DIRECT_ENV_UNSET.test(line)) {
        result = null;
        continue;
      }
      const m = line.match(DIRECT_ENV_ASSIGNMENT);
      if (!m) continue;
      const val = parseEnvAssignmentValue(m[1] ?? '');
      if (!val) {
        result = null;
        continue;
      }
      if (val.includes('$') || val.includes('`')) continue;
      if (/^postgres(ql)?:\/\//.test(val)) result = val;
    }
    return result;
  } catch { // silent-read-ok: optional operator env file may be missing or unreadable
    return null;
  }
}

function isDerivedSupabasePartner(aUrl: string, bUrl: string): boolean {
  const b = parsePgRoute(bUrl);
  if (!b) return false;
  for (const candidate of [deriveDirectUrl(aUrl), deriveSessionPoolerUrl(aUrl)]) {
    if (!candidate) continue;
    const parsed = parsePgRoute(candidate);
    if (
      parsed &&
      parsed.host === b.host &&
      parsed.port === b.port &&
      parsed.database === b.database &&
      (!parsed.supabaseRef || !b.supabaseRef || parsed.supabaseRef === b.supabaseRef)
    ) {
      return true;
    }
  }
  return false;
}

function isSupabasePoolerPair(main: ParsedPgRoute, direct: ParsedPgRoute): boolean {
  if (!main.host.endsWith('.pooler.supabase.com')) return false;
  return (main.port === '6543' && direct.port === '5432') || (main.port === '5432' && direct.port === '6543');
}

export function classifyStaticDirectUrlMismatch(mainUrl: string, directUrl: string): StaticDirectMismatchKind | null {
  if (mainUrl === directUrl) return null;
  const main = parsePgRoute(mainUrl);
  const direct = parsePgRoute(directUrl);
  if (!main || !direct) return null;
  // A pooler can publish a database under its own name (PgBouncer `brain = dbname=brain_prod`), so two names prove two
  // databases only on one server, or behind Supabase's pooler, which keeps the names (#13330).
  const loopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '::1';
  const sameServer = main.port === direct.port && (main.host === direct.host || (loopback(main.host) && loopback(direct.host)));
  const supabasePooler = [main, direct].some((route) => route.host.endsWith('.pooler.supabase.com'));
  if (main.database !== direct.database && (sameServer || supabasePooler)) return 'db_name';
  if (main.supabaseRef && direct.supabaseRef && main.supabaseRef !== direct.supabaseRef) return 'supabase_ref';
  if (main.host === direct.host) {
    if (main.port === direct.port || isSupabasePoolerPair(main, direct)) return null;
    return 'port';
  }
  if (loopback(main.host) && loopback(direct.host)) {
    return main.port === direct.port ? null : 'port';
  }
  if (isDerivedSupabasePartner(mainUrl, directUrl) || isDerivedSupabasePartner(directUrl, mainUrl)) return null;
  return 'host';
}

export function directUrlStaticallyMismatches(mainUrl: string, directUrl: string): boolean {
  return classifyStaticDirectUrlMismatch(mainUrl, directUrl) !== null;
}

export interface DirectUrlMismatchHint {
  source: string;
  mainTarget: string;
  directTarget: string;
  kind: StaticDirectMismatchKind;
}

export function findStaticDirectUrlMismatch(
  mainUrl: string,
  opts: { env?: NodeJS.ProcessEnv; gbrainDir?: string } = {},
): DirectUrlMismatchHint | null {
  const env = opts.env ?? process.env;
  if (env.GBRAIN_DISABLE_DIRECT_POOL === '1' || env.GBRAIN_DISABLE_DIRECT_POOL === 'true') {
    return null;
  }
  const candidates: Array<{ source: string; url: string | null }> = [
    { source: 'this environment', url: env.GBRAIN_DIRECT_DATABASE_URL?.trim() || null },
  ];
  if (opts.gbrainDir) {
    candidates.push(
      { source: join(opts.gbrainDir, 'env'), url: readDirectUrlFromEnvFile(join(opts.gbrainDir, 'env')) },
      { source: join(opts.gbrainDir, '.env'), url: readDirectUrlFromEnvFile(join(opts.gbrainDir, '.env')) },
    );
  }
  for (const c of candidates) {
    if (!c.url) continue;
    const kind = classifyStaticDirectUrlMismatch(mainUrl, c.url);
    if (kind) {
      return {
        source: c.source,
        mainTarget: redactPgUrl(mainUrl),
        directTarget: redactPgUrl(c.url),
        kind,
      };
    }
  }
  return null;
}
