/**
 * privacy_label_ignored doctor check (GST-2462): live pages with no `visibility`, no `readable_by` and no folder rule
 * whose `access` or `confidentiality` value gbrain does not honor for remote reads (search/ignored-privacy-labels.ts),
 * counted by key and value. A value whose plain meaning is private (plainlyPrivate: standalone, plain ending, or
 * compound private term, not negated) warns; any other value is information. With visibility.honor_aliases off, remote
 * reads honor no alias, so the alias values count too (while git placement still keeps recognized alias values out of
 * git). The git sentence appears only when a source in scope keeps a git checkout (a repo-less brain has none). Nothing
 * is rewritten: the fix is the read-only listing of the top warned value's pages (`gbrain list --where <key>=<value> --json`).
 *
 * Bounded for large brains: the initial scan goes through the GIN index on pages.frontmatter (the label keys' `?`
 * prefilter), stops after SCAN_CAP matching pages, and classifies up to CLASSIFY_ROWS distinct values. If that initial
 * sample is capped with no private-sounding value found yet, a targeted SQL candidate scan (PLAINLY_PRIVATE_SQL_CANDIDATE_RE,
 * a strict superset of plainlyPrivate) resolves whether any page on the brain carries a plainly-private value so large
 * brains with >100k non-private labelled pages get a real pass/warn instead of permanent p0_unknown. All statements run
 * under STATEMENT_MS; an overrun or unreadable config reports health as unknown.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import {
  displayLabelValue,
  ignoredPrivacyLabelSql,
  isRecognizedPrivacyAlias,
  PLAINLY_PRIVATE_SQL_CANDIDATE_RE,
  plainlyPrivate,
  PRIVACY_LABEL_KEYS,
  privacyLabelKeySql,
  SCAN_CAP,
} from '../../../core/search/ignored-privacy-labels.ts';
import { readHonorAliases } from '../../../core/search/private-visibility.ts';
import { edgeTrimSql } from '../../../core/edge-whitespace.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import { boundUnknownDetails } from '../bounded-unknown.ts';

export const VALUE_ROWS = 50;
/** Distinct values classified as private-sounding or not (details list only VALUE_ROWS); past this many stem-matching candidates, a clean answer is unknown. */
export const CLASSIFY_ROWS = 1000;
export const STATEMENT_MS = 15_000;
const MESSAGE_VALUES = 10;
/** `gbrain list --where` takes a string value of at most this many characters, and a comma splits it into a list. */
const WHERE_VALUE_CHARS = 256;

interface LabelRow { key: string; raw: string; is_string: boolean; pages: number; scanned: number; groups: number }

async function runGroupScan(
  engine: BrainEngine,
  opts: {
    sourceIds?: string[];
    values: string;
    honorAliases: boolean;
    limit: number;
    timeoutMs: number;
    scanCap?: number;
    candidateRegex?: string;
  },
): Promise<LabelRow[]> {
  const scopeWhere = opts.sourceIds ? 'AND p.source_id = ANY($1::text[])' : '';
  const params: unknown[] = opts.sourceIds ? [opts.sourceIds] : [];
  const predicate = `${privacyLabelKeySql('p')} AND ${ignoredPrivacyLabelSql('p', { honorAliases: opts.honorAliases })}`;
  let sql: string;
  if (opts.candidateRegex !== undefined) {
    params.push(opts.candidateRegex);
    const reParam = `$${params.length}`;
    const keyCandidatePred = PRIVACY_LABEL_KEYS.map(key => `p.frontmatter->>'${key}' ~* ${reParam}`).join(' OR ');
    sql = `SELECT l.key, l.raw, l.is_string, count(*)::int AS pages, 0::int AS scanned, (count(*) OVER ())::int AS groups
       FROM pages p CROSS JOIN LATERAL (VALUES ${opts.values}) AS l(key, raw, is_string)
       WHERE p.deleted_at IS NULL ${scopeWhere}
         AND ${predicate}
         AND (${keyCandidatePred})
         AND NULLIF(${edgeTrimSql('l.raw')}, '') IS NOT NULL
         AND l.raw ~* ${reParam}
       GROUP BY l.key, l.raw, l.is_string
       ORDER BY pages DESC, l.key, l.raw
       LIMIT ${opts.limit}`;
  } else {
    sql = `WITH hits AS (SELECT p.frontmatter FROM pages p
        WHERE p.deleted_at IS NULL ${scopeWhere}
          AND ${predicate}
        LIMIT ${(opts.scanCap ?? SCAN_CAP) + 1})
     SELECT l.key, l.raw, l.is_string, count(*)::int AS pages, (SELECT count(*)::int FROM hits) AS scanned, (count(*) OVER ())::int AS groups
     FROM hits p CROSS JOIN LATERAL (VALUES ${opts.values}) AS l(key, raw, is_string)
     WHERE NULLIF(${edgeTrimSql('l.raw')}, '') IS NOT NULL
     GROUP BY l.key, l.raw, l.is_string
     ORDER BY pages DESC, l.key, l.raw
     LIMIT ${opts.limit}`;
  }
  return engine.executeRaw<LabelRow>(sql, params, { timeoutMs: opts.timeoutMs });
}

/** Whether any source in scope keeps pages in a git checkout; a repo-less brain gets no git sentence at any source count. */
async function scopeHasRepo(engine: BrainEngine, sourceIds: string[] | undefined, timeoutMs: number): Promise<boolean> {
  const [row] = await engine.executeRaw<{ has_repo: boolean; has_default: boolean }>(
    `SELECT
       COALESCE(bool_or(COALESCE(local_path, '') <> '' OR config->>'canonical' = 'git'), false) AS has_repo,
       COALESCE(bool_or(id = 'default'), false) AS has_default
     FROM sources${sourceIds ? ' WHERE id = ANY($1::text[])' : ''}`,
    sourceIds ? [sourceIds] : [],
    { timeoutMs },
  );
  if (row?.has_repo) return true;
  if (!row?.has_default) return false;
  const repoPath = await engine.getConfig('sync.repo_path', { timeoutMs });
  return (repoPath ?? '') !== '';
}

export async function privacyLabelIgnoredCheck(
  engine: BrainEngine,
  sourceIds?: string[],
  opts?: { scanCap?: number; classifyRows?: number },
): Promise<Check> {
  const name = 'privacy_label_ignored';
  const scanCap = opts?.scanCap ?? SCAN_CAP;
  const classifyRows = opts?.classifyRows ?? CLASSIFY_ROWS;
  const startedAt = Date.now();
  const remainingMs = () => Math.max(1, STATEMENT_MS - (Date.now() - startedAt));
  try {
    const honorAliases = await readHonorAliases(engine, { timeoutMs: remainingMs() });
    const values = PRIVACY_LABEL_KEYS.map(key => `('${key}', p.frontmatter->>'${key}', jsonb_typeof(p.frontmatter->'${key}') = 'string')`).join(', ');
    const rows = await runGroupScan(engine, {
      sourceIds,
      values,
      honorAliases,
      limit: classifyRows,
      scanCap,
      timeoutMs: remainingMs(),
    });
    const scanned = Math.min(rows[0]?.scanned ?? 0, scanCap);
    const capped = (rows[0]?.scanned ?? 0) > scanCap;
    const toLabel = (r: { key: string; raw: string; is_string: boolean; pages: number }) => ({
      key: r.key,
      value: r.raw.trim(),
      pages: r.pages,
      plainly_private: plainlyPrivate(r.raw),
      recognized_alias: r.is_string && isRecognizedPrivacyAlias(r.key, r.raw),
      ...(r.is_string && r.raw.length <= WHERE_VALUE_CHARS && !r.raw.includes(',') ? { listable: r.raw } : {}),
    });
    const labels = rows.map(toLabel);
    let warned = labels.filter(l => l.plainly_private);
    let candidateOverflow = false;
    let candidateGroups = 0;

    if (!warned.length && (capped || (rows[0]?.groups ?? 0) > classifyRows)) {
      const candRows = await runGroupScan(engine, {
        sourceIds,
        values,
        honorAliases,
        limit: classifyRows + 1,
        candidateRegex: PLAINLY_PRIVATE_SQL_CANDIDATE_RE,
        timeoutMs: remainingMs(),
      });
      candidateGroups = candRows[0]?.groups ?? candRows.length;
      const candidates = candRows.slice(0, classifyRows).map(toLabel);
      warned = candidates.filter(l => l.plainly_private);
      if (warned.length) {
        const seen = new Set(warned.map(w => `${w.key}\u0000${w.value}`));
        const merged = [...warned, ...labels.filter(l => !seen.has(`${l.key}\u0000${l.value}`))];
        labels.length = 0;
        labels.push(...merged);
      } else if (candRows.length > classifyRows) {
        candidateOverflow = true;
      }
    }

    const details = {
      pages: scanned,
      values: labels.slice(0, VALUE_ROWS).map(({ listable: _l, recognized_alias: _r, ...rest }) => rest),
      value_count: Math.max(rows[0]?.groups ?? 0, labels.length),
      values_truncated: Math.max(rows[0]?.groups ?? 0, labels.length) > VALUE_ROWS,
      count: capped ? 'lower_bound' : 'exact',
      truncated: capped,
      scan_cap: scanCap,
      honor_aliases: honorAliases,
    };
    if (!labels.length) {
      return { name, status: 'ok', details, message: 'No page relies on an access or confidentiality value gbrain does not recognize.' };
    }
    const git = await scopeHasRepo(engine, sourceIds, remainingMs());
    Object.assign(details, { git });
    const shown = labels.slice(0, MESSAGE_VALUES).map(l => `${l.key}: ${displayLabelValue(l.value)} (${l.pages})`).join(', ');
    const more = details.value_count > MESSAGE_VALUES ? ` and ${details.value_count - MESSAGE_VALUES} more value(s)` : '';
    const hasAlias = !honorAliases && labels.some(l => l.recognized_alias);
    const hasUnrecognized = honorAliases || labels.some(l => !l.recognized_alias);
    const gitSentence = !git
      ? ''
      : honorAliases
        ? ' and the label does not keep them out of git'
        : hasAlias && !hasUnrecognized
          ? ' (recognized alias values still stay out of git)'
          : hasAlias && hasUnrecognized
            ? '; unrecognized values do not keep them out of git (recognized alias values still stay out of git)'
            : ' and unrecognized values do not keep them out of git';
    const lead = honorAliases
      ? `${scanned}${capped ? '+' : ''} page(s) carry an access or confidentiality value gbrain does not recognize and no visibility: ${shown}${more}. `
        + `gbrain ignores these values, so remote callers read these pages like unlabelled ones${gitSentence}. `
      : `${scanned}${capped ? '+' : ''} page(s) carry an access or confidentiality value gbrain does not honor for remote reads and no visibility: ${shown}${more}. `
        + 'visibility.honor_aliases is off, so gbrain reads no access or confidentiality value as private for remote callers, not even private, restricted, confidential or secret. '
        + `Remote callers read these pages like unlabelled ones${gitSentence}. `;
    const message = `${lead}To keep a page private, add visibility: private to its frontmatter (gbrain rewrites no label itself).`;

    if (!warned.length && candidateOverflow) {
      return {
        name,
        status: 'warn',
        fix_unavailable_reason: 'operator_judgement',
        details: { ...details, ...boundUnknownDetails('classify_cap') },
        message: `${message} Only the ${classifyRows} most frequent of ${candidateGroups} candidate values matching private terms were classified, so whether any other value reads as private is unknown.`,
      };
    }
    if (!warned.length) {
      return { name, status: 'ok', severity: 'info', readiness_state: 'ok', details, message: `${message} None of these values reads as private, so this is information.` };
    }
    const target = warned.find(l => l.listable !== undefined);
    const listing = target ? agentFix(['gbrain', 'list', '--where', `${target.key}=${target.listable}`, '--json'],
      `Lists the pages labelled ${target.key}: ${displayLabelValue(target.value)} (read-only); for each page that should stay private, ask the user before adding visibility: private (a page sync holds waits until its hold clears; nothing is rewritten or deleted).`, name) : undefined;
    return {
      name,
      status: 'warn',
      details,
      message: `${message} ${warned.length} of these value(s) read as private in plain words (${warned.slice(0, MESSAGE_VALUES).map(l => `${l.key}: ${displayLabelValue(l.value)}`).join(', ')}).`,
      ...(listing ? { fix: listing } : { fix_unavailable_reason: 'operator_judgement' as const }),
    };
  } catch (error) {
    rethrowCapabilityRefusal(error);
    const timedOut = (error as { code?: string } | null)?.code === '57014';
    return {
      name,
      status: 'warn',
      fix_unavailable_reason: 'check_errored',
      message: timedOut ? `Ignored privacy labels could not be counted within ${STATEMENT_MS} ms. Health is unknown.`
        : `Ignored privacy labels could not be counted: ${error instanceof Error ? error.message : String(error)}. Health is unknown.`,
      details: { count: 'unknown', truncated: true, health: 'unknown' },
    };
  }
}
