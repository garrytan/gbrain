/**
 * Opt-in per-status demotion priors (`search.status_priors`).
 *
 * Empty by default so unconfigured brains keep bit-identical ranking and
 * cache keys. Configured as comma-separated `status:factor` pairs with
 * `0 < factor < 1` (for example `retired:0.5,retracted:0.3`).
 *
 * Note: applies inside `applyRankPriors` on hybrid search (including
 * `detail: "high"`); `search.mcp_keyword_only` bypasses hybrid rank priors.
 */

export const STATUS_PRIORS_KEY = 'search.status_priors';

const STATUS_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const STRICT_NUMBER_RE = /^(?:0(?:\.\d+)?|\.\d+|1(?:\.0+)?)$/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseEntry(rawEntry: string): { status: string; factor: number } | { error: string } {
  const idx = rawEntry.lastIndexOf(':');
  if (idx <= 0) {
    return { error: `invalid entry "${rawEntry}" (expected status:factor, e.g. retired:0.5)` };
  }
  const status = rawEntry.slice(0, idx).trim().toLowerCase();
  const factorRaw = rawEntry.slice(idx + 1).trim();
  if (!STATUS_NAME_RE.test(status)) {
    return { error: `invalid status name "${rawEntry.slice(0, idx).trim()}" (use letters, digits, ., _, -)` };
  }
  if (!STRICT_NUMBER_RE.test(factorRaw)) {
    return { error: `invalid factor "${factorRaw}" for status "${status}" (must be a number in (0, 1))` };
  }
  const factor = Number(factorRaw);
  if (!Number.isFinite(factor) || factor <= 0 || factor >= 1) {
    return { error: `invalid factor "${factorRaw}" for status "${status}" (must be strictly between 0 and 1)` };
  }
  return { status, factor };
}

/**
 * Validate a `search.status_priors` value at config-set time.
 * Allows empty string or `none` (clears/no-op); refuses malformed entries.
 */
export function statusPriorsConfigError(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;
  for (const part of trimmed.split(',')) {
    const entry = part.trim();
    if (!entry) return 'search.status_priors has an empty comma-separated entry (expected status:factor pairs like retired:0.5,retracted:0.3)';
    const parsed = parseEntry(entry);
    if ('error' in parsed) return `search.status_priors: ${parsed.error}`;
  }
  return null;
}

/**
 * Parse a `search.status_priors` string into a normalized lowercase map.
 * Malformed entries are skipped so a hand-edited DB row cannot break retrieval.
 */
export function parseStatusPriors(raw: string | undefined | null): Record<string, number> {
  if (!raw) return {};
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return {};
  const out: Record<string, number> = {};
  for (const part of trimmed.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const parsed = parseEntry(entry);
    if ('error' in parsed) continue;
    out[parsed.status] = parsed.factor;
  }
  return out;
}

/** Normalize a per-call override or raw config string into a lowercase map, or undefined when empty. */
export function resolveStatusPriors(
  perCall: Readonly<Record<string, number>> | undefined,
  configRaw: string | undefined | null,
): Record<string, number> | undefined {
  if (perCall !== undefined) {
    const entries = Object.entries(perCall);
    if (entries.length === 0) return undefined;
    const out: Record<string, number> = {};
    for (const [rawKey, factor] of entries) {
      const key = rawKey.trim().toLowerCase();
      if (!STATUS_NAME_RE.test(key) || typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0 || factor >= 1) continue;
      out[key] = factor;
    }
    if (Object.keys(out).length > 0) return out;
  }
  const parsed = parseStatusPriors(configRaw);
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/** True when `query` explicitly names `status` as a standalone token (lifts demotion for that status). */
export function queryMentionsStatus(query: string, status: string): boolean {
  const key = status.trim().toLowerCase();
  if (!key) return false;
  return new RegExp(`(?:^|[^a-z0-9._-])${escapeRegExp(key)}(?:$|\\.(?![a-z0-9])|[^a-z0-9._-])`, 'i').test(query);
}

/** Lookup a normalized frontmatter status in `priors`; returns `1` when unconfigured or unmatched. */
export function matchStatusPrior(
  status: string | undefined,
  priors: Readonly<Record<string, number>> | undefined,
): number {
  if (!status || !priors) return 1;
  const key = status.trim().toLowerCase();
  if (!key) return 1;
  const factor = priors[key];
  return typeof factor === 'number' && Number.isFinite(factor) && factor > 0 && factor < 1 ? factor : 1;
}

/**
 * Canonical cache-key serialization of active status priors.
 * Returns `""` when empty so default installs keep existing `knobsHash` keys.
 */
export function normalizeStatusPriorsKey(
  priors: Readonly<Record<string, number>> | undefined,
): string {
  if (!priors) return '';
  const normalized = resolveStatusPriors(priors, undefined);
  if (!normalized) return '';
  return Object.entries(normalized)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}:${String(v)}`)
    .join(',');
}
