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

interface ParsedPgRoute {
  host: string;
  port: string;
  database: string;
}

function parsePgRoute(rawUrl: string): ParsedPgRoute | null {
  try {
    const parsed = new URL(rawUrl.replace(/^postgres(ql)?:\/\//, 'http://'));
    return {
      host: parsed.hostname.toLowerCase(),
      port: parsed.port || '5432',
      database: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')) || 'postgres',
    };
  } catch {
    return null;
  }
}

/**
 * Safely extract a literal postgres:// or postgresql:// GBRAIN_DIRECT_DATABASE_URL from
 * ~/.gbrain/env or ~/.gbrain/.env without evaluating shell commands or expansions.
 */
export function readDirectUrlFromEnvFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
    for (const rawLine of splitDotenvLines(raw)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(DIRECT_ENV_ASSIGNMENT);
      if (!m) continue;
      let val = (m[1] ?? '').trim();
      const quoted =
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2);
      if (quoted) {
        val = val.slice(1, -1).trim();
      } else {
        const hash = val.indexOf(' #');
        if (hash !== -1) val = val.slice(0, hash).trim();
      }
      if (!val || val.includes('$') || val.includes('`')) continue;
      if (/^postgres(ql)?:\/\//.test(val)) return val;
    }
  } catch { // silent-read-ok: optional operator env file may be missing or unreadable
    return null;
  }
  return null;
}

function isDerivedSupabasePartner(mainUrl: string, directUrl: string): boolean {
  const direct = parsePgRoute(directUrl);
  if (!direct) return false;
  for (const candidate of [deriveDirectUrl(mainUrl), deriveSessionPoolerUrl(mainUrl)]) {
    if (!candidate) continue;
    const parsed = parsePgRoute(candidate);
    if (parsed && parsed.host === direct.host && parsed.database === direct.database) return true;
  }
  return false;
}

export function directUrlStaticallyMismatches(mainUrl: string, directUrl: string): boolean {
  if (mainUrl === directUrl) return false;
  const main = parsePgRoute(mainUrl);
  const direct = parsePgRoute(directUrl);
  if (!main || !direct) return false;
  if (main.database !== direct.database) return true;
  if (main.host === direct.host) return false;
  const isLoopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '::1';
  if (isLoopback(main.host) && isLoopback(direct.host)) return false;
  if (isDerivedSupabasePartner(mainUrl, directUrl)) return false;
  return true;
}

export interface DirectUrlMismatchHint {
  source: string;
  mainTarget: string;
  directTarget: string;
}

export function findStaticDirectUrlMismatch(
  mainUrl: string,
  opts: { env?: NodeJS.ProcessEnv; gbrainDir?: string } = {},
): DirectUrlMismatchHint | null {
  const env = opts.env ?? process.env;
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
    if (directUrlStaticallyMismatches(mainUrl, c.url)) {
      return {
        source: c.source,
        mainTarget: redactPgUrl(mainUrl),
        directTarget: redactPgUrl(c.url),
      };
    }
  }
  return null;
}
