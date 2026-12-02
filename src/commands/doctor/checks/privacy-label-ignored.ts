/**
 * privacy_label_ignored doctor check (GST-2462): live pages with no `visibility` whose `access` or
 * `confidentiality` value gbrain does not honor, counted by key and value. Pages restricted by `readable_by` or a
 * folder rule are excluded for remote-read exposure (and completely excluded on repo-less sources), while git-backed
 * sources still check restricted pages on those git-backed sources for labels that can reach git because member and
 * folder access do not govern git placement. A value whose plain meaning is private (plainlyPrivate: standalone, plain
 * ending, or compound private term, not negated) warns; any other value is information. With visibility.honor_aliases
 * off, remote reads honor no alias, so alias values count too (while canonical-git placement still keeps recognized
 * alias values out of git; ordinary non-canonical checkouts do not). The git sentence appears only when a source in
 * scope keeps a git checkout (a repo-less brain has none). Nothing is rewritten: the fix is the read-only listing of
 * the top warned value's pages (`gbrain list --where <key>=<value> --json`).
 *
 * Bounded for large brains: the initial scan goes through the GIN index on pages.frontmatter (the label keys' `?`
 * prefilter), stops after SCAN_CAP matching pages, and classifies up to CLASSIFY_ROWS distinct values. If that initial
 * sample is capped with no private-sounding value found yet, a keyset-batched candidate scan
 * (PLAINLY_PRIVATE_SQL_CANDIDATE_RE, a strict superset of plainlyPrivate) checks remaining pages in bounded batches
 * with a wall-clock deadline between batches (bounding PGLite too, which ignores statement_timeout) so large brains
 * with >100k non-private labelled pages resolve cleanly while returning bounded unknown on deadline or candidate
 * overflow.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import {
  displayLabelValue,
  ignoredPrivacyLabelSql,
  isCanonicalGitConfig,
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
import { lacksRawSql } from '../../../core/engine-capabilities.ts';
import { boundUnknownDetails } from '../bounded-unknown.ts';

export const VALUE_ROWS = 50;
/** Distinct values classified as private-sounding or not (details list only VALUE_ROWS); past this many stem-matching candidates, a clean answer is unknown. */
export const CLASSIFY_ROWS = 1000;
export const STATEMENT_MS = 15_000;
const CANDIDATE_BATCH_ROWS = 5_000;
const REPO_CHECK_FLOOR_MS = 2_000;
const MESSAGE_VALUES = 10;
/** `gbrain list --where` takes a string value of at most this many characters, and a comma splits it into a list. */
const WHERE_VALUE_CHARS = 256;

interface LabelRow { key: string; raw: string; is_string: boolean; pages: number; scanned: number; groups: number }
interface CandidateBatchRow { last_id: string | null; scanned: number; key: string | null; raw: string | null; is_string: boolean | null }
interface ScopeRepoMode {
  hasRepo: boolean;
  canonicalGit: boolean;
  nonCanonicalRepo: boolean;
  canonicalSourceIds: string[];
  /** Non-canonical repo source ids, or null on read failure (fail-safe: scan whole scope). */
  nonCanonicalSourceIds: string[] | null;
}

interface ParsedLabel {
  key: string;
  value: string;
  pages: number;
  plainly_private: boolean;
  recognized_alias: boolean;
  restricted_git_only?: boolean;
  listable?: string;
}

async function runScanQuery<R>(
  engine: BrainEngine,
  sql: string,
  params: unknown[],
  timeoutMs: number,
): Promise<R[]> {
  return engine.executeRaw<R>(sql, params, { timeoutMs });
}

function buildGroupScanSql(opts: {
  sourceIds?: string[];
  values: string;
  honorAliases: boolean;
  restrictedOnly?: boolean;
  limit: number;
  scanCap: number;
}): { sql: string; params: unknown[] } {
  const scopeWhere = opts.sourceIds ? 'AND p.source_id = ANY($1::text[])' : '';
  const params: unknown[] = opts.sourceIds ? [opts.sourceIds] : [];
  const predicate = `${privacyLabelKeySql('p')} AND ${ignoredPrivacyLabelSql('p', {
    honorAliases: opts.honorAliases,
    restrictedOnly: opts.restrictedOnly,
  })}`;
  const sql = `WITH hits AS (SELECT p.frontmatter FROM pages p
      WHERE p.deleted_at IS NULL ${scopeWhere}
        AND ${predicate}
      LIMIT ${opts.scanCap + 1})
   SELECT l.key, l.raw, l.is_string, count(*)::int AS pages, (SELECT count(*)::int FROM hits) AS scanned, (count(*) OVER ())::int AS groups
   FROM hits p CROSS JOIN LATERAL (VALUES ${opts.values}) AS l(key, raw, is_string)
   WHERE NULLIF(${edgeTrimSql('l.raw')}, '') IS NOT NULL
   GROUP BY l.key, l.raw, l.is_string
   ORDER BY pages DESC, l.key, l.raw
   LIMIT ${opts.limit}`;
  return { sql, params };
}

/**
 * Bounded keyset-batched candidate scan when the initial sample hits scanCap or classifyRows without a private match.
 * Checks wall-clock deadline between batches so PGLite (which ignores statement_timeout) is bounded too.
 */
async function scanCandidatesBounded(
  engine: BrainEngine,
  opts: {
    sourceIds?: string[];
    values: string;
    honorAliases: boolean;
    restrictedOnly?: boolean;
    classifyRows: number;
    batchRows: number;
    deadlineAt: number;
    toLabel: (r: { key: string; raw: string; is_string: boolean; pages: number }) => ParsedLabel;
  },
): Promise<{
  warned: ParsedLabel[];
  overflow: 'classify_cap' | 'deadline' | null;
  candidateGroups: number;
}> {
  const scopeWhere = opts.sourceIds ? 'AND p.source_id = ANY($1::text[])' : '';
  const baseParams: unknown[] = opts.sourceIds ? [opts.sourceIds] : [];
  const reParamIdx = baseParams.length + 1;
  const idParamIdx = baseParams.length + 2;
  const keyCandidatePred = PRIVACY_LABEL_KEYS.map(key => `p.frontmatter->>'${key}' ~* $${reParamIdx}`).join(' OR ');
  const predicate = `${privacyLabelKeySql('p')} AND ${ignoredPrivacyLabelSql('p', {
    honorAliases: opts.honorAliases,
    restrictedOnly: opts.restrictedOnly,
  })}`;
  // Bound each batch by an id-ordered window of EXAMINED rows first (not matched rows) so a large PGLite brain
  // with zero private stems still yields between batches and respects the wall-clock deadline.
  const sql = `WITH win AS MATERIALIZED (
      SELECT p.id, p.source_id, p.slug, p.type, p.frontmatter, p.folder_rule_ids, p.deleted_at
      FROM pages p
      WHERE p.id > $${idParamIdx}::bigint ${scopeWhere}
      ORDER BY p.id ASC
      LIMIT ${opts.batchRows}
    ),
    meta AS (
      SELECT MAX(id)::text AS last_id, COUNT(*)::int AS scanned FROM win
    ),
    matched AS (
      SELECT p.id, p.frontmatter
      FROM win p
      WHERE p.deleted_at IS NULL
        AND ${predicate}
        AND (${keyCandidatePred})
    )
    SELECT m.last_id, m.scanned, hit.key, hit.raw, hit.is_string
    FROM meta m
    LEFT JOIN (
      SELECT l.key, l.raw, l.is_string
      FROM matched p CROSS JOIN LATERAL (VALUES ${opts.values}) AS l(key, raw, is_string)
      WHERE NULLIF(${edgeTrimSql('l.raw')}, '') IS NOT NULL
        AND l.raw ~* $${reParamIdx}
    ) hit ON true`;

  const counts = new Map<string, { key: string; raw: string; is_string: boolean; pages: number }>();
  let lastId = '0';
  try {
    while (true) {
      const remaining = opts.deadlineAt - Date.now();
      if (remaining <= 0) {
        const parsed = [...counts.values()].map(opts.toLabel);
        const warned = parsed.filter(l => l.plainly_private);
        return { warned, overflow: warned.length ? null : 'deadline', candidateGroups: counts.size };
      }
      const rows = await runScanQuery<CandidateBatchRow>(
        engine,
        sql,
        [...baseParams, PLAINLY_PRIVATE_SQL_CANDIDATE_RE, lastId],
        Math.max(1, remaining),
      );
      const scanned = Number(rows[0]?.scanned ?? 0);
      const nextId = rows[0]?.last_id ?? null;
      if (!scanned || nextId === null) break;
      for (const r of rows) {
        if (r.key === null || r.raw === null || r.is_string === null) continue;
        const id = `${r.key}\u0000${r.raw}\u0000${r.is_string ? '1' : '0'}`;
        const hit = counts.get(id);
        if (hit) hit.pages++;
        else counts.set(id, { key: r.key, raw: r.raw, is_string: r.is_string, pages: 1 });
      }
      lastId = nextId;
      if (counts.size > opts.classifyRows) {
        const parsed = [...counts.values()].map(opts.toLabel);
        const warned = parsed.filter(l => l.plainly_private);
        if (warned.length) return { warned, overflow: null, candidateGroups: counts.size };
        return { warned: [], overflow: 'classify_cap', candidateGroups: counts.size };
      }
      if (scanned < opts.batchRows) break;
    }
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if ((err as { code?: string } | null)?.code !== '57014') throw err;
    const parsed = [...counts.values()].map(opts.toLabel);
    const warned = parsed.filter(l => l.plainly_private);
    return { warned, overflow: warned.length ? null : 'deadline', candidateGroups: counts.size };
  }
  const parsed = [...counts.values()]
    .sort((a, b) => b.pages - a.pages || a.key.localeCompare(b.key) || a.raw.localeCompare(b.raw))
    .map(opts.toLabel);
  const warned = parsed.filter(l => l.plainly_private);
  return { warned, overflow: null, candidateGroups: counts.size };
}

function mergeLabels(lists: ParsedLabel[][]): ParsedLabel[] {
  const byKeyValue = new Map<string, ParsedLabel>();
  for (const list of lists) {
    for (const item of list) {
      const k = `${item.key}\u0000${item.value}`;
      const prev = byKeyValue.get(k);
      if (prev) {
        prev.pages += item.pages;
        if (item.plainly_private) prev.plainly_private = true;
        prev.recognized_alias = prev.recognized_alias && item.recognized_alias;
        if (!prev.listable && item.listable) prev.listable = item.listable;
      } else {
        byKeyValue.set(k, { ...item });
      }
    }
  }
  return [...byKeyValue.values()].sort(
    (a, b) => Number(b.plainly_private) - Number(a.plainly_private) || b.pages - a.pages || a.key.localeCompare(b.key) || a.value.localeCompare(b.value),
  );
}

/**
 * Per-source git checkout classification for the doctor scope: splits repo-backed sources into canonical-git and
 * non-canonical ids in one SQL query (no 50-source cap, handles object or JSON-string `sources.config`) so restricted
 * git scans never spill onto repo-less sources or mix canonical and non-canonical alias rules. Uses its own floor
 * timeout so a slow main scan never erases a found warning.
 */
async function scopeRepoMode(engine: BrainEngine, sourceIds: string[] | undefined, timeoutMs: number): Promise<ScopeRepoMode> {
  try {
    const boundMs = Math.max(REPO_CHECK_FLOOR_MS, timeoutMs);
    // Match getSourceStrictness / WORKTREE_BINDING_SQL exactly: only a top-level JSON object's canonical='git' is
    // enforced as canonical-git by the writer. Double-encoded string configs fail safe as non-canonical repo.
    const rows = await engine.executeRaw<{ id: string; local_path: string | null; canonical_git: boolean; config: unknown }>(
      `SELECT id, local_path, (COALESCE(config->>'canonical', '') = 'git') AS canonical_git, config FROM sources${sourceIds ? ' WHERE id = ANY($1::text[])' : ''}`,
      sourceIds ? [sourceIds] : [],
      { timeoutMs: boundMs },
    );
    const canonicalSourceIds: string[] = [];
    const nonCanonicalSourceIds: string[] = [];
    let hasDefault = false;
    let defaultIsCanonical = false;
    for (const row of rows) {
      const canonical = row.canonical_git === true;
      let encodedGit = false;
      if (!canonical && typeof row.config === 'string') {
        try { encodedGit = isCanonicalGitConfig(JSON.parse(row.config)); } catch { encodedGit = false; }
      }
      if (row.id === 'default') {
        hasDefault = true;
        defaultIsCanonical = canonical;
      }
      if (canonical) {
        canonicalSourceIds.push(row.id);
      } else if ((row.local_path ?? '') !== '' || encodedGit) {
        nonCanonicalSourceIds.push(row.id);
      }
    }
    if (hasDefault && !defaultIsCanonical && !nonCanonicalSourceIds.includes('default')) {
      const repoPath = await engine.getConfig('sync.repo_path', { timeoutMs: boundMs });
      if ((repoPath ?? '') !== '') nonCanonicalSourceIds.push('default');
    }
    const canonicalGit = canonicalSourceIds.length > 0;
    const nonCanonicalRepo = nonCanonicalSourceIds.length > 0;
    return {
      hasRepo: canonicalGit || nonCanonicalRepo,
      canonicalGit,
      nonCanonicalRepo,
      canonicalSourceIds,
      nonCanonicalSourceIds,
    };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return {
      hasRepo: true,
      canonicalGit: false,
      nonCanonicalRepo: true,
      canonicalSourceIds: [],
      nonCanonicalSourceIds: sourceIds ? [...sourceIds] : null,
    };
  }
}

/** Sources read to decide whether the git sentence applies; past this many, it applies. */
const REPO_SOURCES = 50;

/**
 * scopeRepoMode through typed source reads (the engine without raw SQL): the same classification, a top-level JSON
 * object config with canonical='git' is canonical git, a local path, a double-encoded git config or the default
 * source's sync.repo_path is a non-canonical repo. Past REPO_SOURCES sources it fails safe as a non-canonical repo.
 */
async function typedScopeRepoMode(engine: BrainEngine, sourceIds?: string[]): Promise<Pick<ScopeRepoMode, 'hasRepo' | 'canonicalGit' | 'nonCanonicalRepo'>> {
  const rows = (await engine.listSourceRecords()).filter(({ id }) => !sourceIds || sourceIds.includes(id));
  if (rows.length > REPO_SOURCES) return { hasRepo: true, canonicalGit: false, nonCanonicalRepo: true };
  let canonicalGit = false;
  let nonCanonicalRepo = false;
  for (const row of rows) {
    const canonical = isCanonicalGitConfig(row.config);
    let encodedGit = false;
    if (!canonical && typeof row.config === 'string') {
      try { encodedGit = isCanonicalGitConfig(JSON.parse(row.config)); } catch { encodedGit = false; }
    }
    if (canonical) canonicalGit = true;
    else if ((row.local_path ?? '') !== '' || encodedGit) nonCanonicalRepo = true;
    else if (row.id === 'default' && ((await engine.getConfig('sync.repo_path')) ?? '') !== '') nonCanonicalRepo = true;
  }
  return { hasRepo: canonicalGit || nonCanonicalRepo, canonicalGit, nonCanonicalRepo };
}

/**
 * The engine without raw SQL (the Rust engine) answers the label counts through its typed member and the git sentence
 * through typed source reads. It has no restricted-page scan, keyset candidate scan or per-source repo classification:
 * those read SQL a store cannot run (the Rust read does not yet skip readable_by or folder-rule pages either).
 */
async function typedPrivacyLabelIgnoredCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  const name = 'privacy_label_ignored';
  try {
    const honorAliases = await readHonorAliases(engine);
    const rows = await engine.readIgnoredPrivacyLabelCounts({ ...(sourceIds ? { sourceIds } : {}), honorAliases, limit: CLASSIFY_ROWS, timeoutMs: STATEMENT_MS });
    const scanned = Math.min(rows[0]?.scanned ?? 0, SCAN_CAP);
    const capped = (rows[0]?.scanned ?? 0) > SCAN_CAP;
    const labels = rows.map(r => ({ key: r.key, value: r.raw.trim(), pages: r.pages, plainly_private: plainlyPrivate(r.raw),
      recognized_alias: r.is_string && isRecognizedPrivacyAlias(r.key, r.raw),
      ...(r.is_string && r.raw.length <= WHERE_VALUE_CHARS && !r.raw.includes(',') ? { listable: r.raw } : {}) }));
    const details = { pages: scanned, values: labels.slice(0, VALUE_ROWS).map(({ listable: _l, recognized_alias: _r, ...rest }) => rest), value_count: rows[0]?.groups ?? 0,
      values_truncated: (rows[0]?.groups ?? 0) > VALUE_ROWS, count: capped ? 'lower_bound' : 'exact', truncated: capped, scan_cap: SCAN_CAP, honor_aliases: honorAliases };
    if (!labels.length) {
      return { name, status: 'ok', details, message: 'No page relies on an access or confidentiality value gbrain does not recognize.' };
    }
    const repo = await typedScopeRepoMode(engine, sourceIds);
    Object.assign(details, { git: repo.hasRepo, canonical_git: repo.canonicalGit });
    const warned = labels.filter(l => l.plainly_private);
    const shown = labels.slice(0, MESSAGE_VALUES).map(l => `${l.key}: ${displayLabelValue(l.value)} (${l.pages})`).join(', ');
    const more = details.value_count > MESSAGE_VALUES ? ` and ${details.value_count - MESSAGE_VALUES} more value(s)` : '';
    // The same sentences as the raw-SQL path (privacyLabelIgnoredCheck), without its restricted-page arm.
    const hasAlias = !honorAliases && labels.some(l => l.recognized_alias);
    const hasUnrecognized = honorAliases || labels.some(l => !l.recognized_alias);
    const canonicalOnly = repo.canonicalGit && !repo.nonCanonicalRepo;
    const gitSentence = !repo.hasRepo ? ''
      : honorAliases ? ' and the label does not keep them out of git'
        : canonicalOnly && hasAlias && !hasUnrecognized ? ' (recognized alias values still stay out of git on canonical-git sources)'
          : canonicalOnly && hasAlias && hasUnrecognized ? '; unrecognized values do not keep them out of git (recognized alias values still stay out of git on canonical-git sources)'
            : ' and the label does not keep them out of git';
    const lead = honorAliases
      ? `${scanned}${capped ? '+' : ''} page(s) carry an access or confidentiality value gbrain does not recognize and no visibility: ${shown}${more}. `
        + `gbrain ignores these values, so remote callers read these pages like unlabelled ones${gitSentence}. `
      : `${scanned}${capped ? '+' : ''} page(s) carry an access or confidentiality value gbrain does not honor for remote reads and no visibility: ${shown}${more}. `
        + 'visibility.honor_aliases is off, so gbrain reads no access or confidentiality value as private for remote callers, not even private, restricted, confidential or secret. '
        + `Remote callers read these pages like unlabelled ones${gitSentence}. `;
    const message = `${lead}To keep a page private, add visibility: private to its frontmatter (gbrain rewrites no label itself).`;
    // Past the rows the engine classified (CLASSIFY_ROWS on PGLite and Postgres, fewer on the Rust engine), a clean answer is unknown.
    if (!warned.length && (capped || details.value_count > rows.length)) {
      return { name, status: 'warn', fix_unavailable_reason: 'operator_judgement', details: { ...details, ...boundUnknownDetails(capped ? 'scan_cap' : 'classify_cap') },
        message: `${message} ${capped ? `Only the first ${SCAN_CAP} labelled pages were scanned` : `Only the ${rows.length} most frequent of ${details.value_count} values were classified`}, so whether any other value reads as private is unknown.` };
    }
    if (!warned.length) {
      return { name, status: 'ok', severity: 'info', readiness_state: 'ok', details, message: `${message} None of these values reads as private, so this is information.` };
    }
    const target = warned.find(l => l.listable !== undefined);
    const listing = target ? agentFix(['gbrain', 'list', '--where', `${target.key}=${target.listable}`, '--json'],
      `Lists the pages labelled ${target.key}: ${displayLabelValue(target.value)} (read-only); for each page that should stay private, ask the user before adding visibility: private (a page sync holds waits until its hold clears; nothing is rewritten or deleted).`, name) : undefined;
    return { name, status: 'warn', details, message: `${message} ${warned.length} of these value(s) read as private in plain words (${warned.slice(0, MESSAGE_VALUES).map(l => `${l.key}: ${displayLabelValue(l.value)}`).join(', ')}).`,
      ...(listing ? { fix: listing } : { fix_unavailable_reason: 'operator_judgement' as const }) };
  } catch (error) {
    rethrowCapabilityRefusal(error);
    const timedOut = (error as { code?: string } | null)?.code === '57014';
    return { name, status: 'warn', fix_unavailable_reason: 'check_errored',
      message: timedOut ? `Ignored privacy labels could not be counted within ${STATEMENT_MS} ms. Health is unknown.`
        : `Ignored privacy labels could not be counted: ${error instanceof Error ? error.message : String(error)}. Health is unknown.`,
      details: { count: 'unknown', truncated: true, health: 'unknown' } };
  }
}

export async function privacyLabelIgnoredCheck(
  engine: BrainEngine,
  sourceIds?: string[],
  opts?: { scanCap?: number; classifyRows?: number; candidateBatchRows?: number; statementMs?: number },
): Promise<Check> {
  const name = 'privacy_label_ignored';
  if (lacksRawSql(engine)) return typedPrivacyLabelIgnoredCheck(engine, sourceIds);
  const scanCap = opts?.scanCap ?? SCAN_CAP;
  const classifyRows = opts?.classifyRows ?? CLASSIFY_ROWS;
  const candidateBatchRows = opts?.candidateBatchRows ?? CANDIDATE_BATCH_ROWS;
  const budgetMs = opts?.statementMs ?? STATEMENT_MS;
  const startedAt = Date.now();
  const deadlineAt = startedAt + budgetMs;
  const remainingMs = () => Math.max(1, deadlineAt - Date.now());
  try {
    const honorAliases = await readHonorAliases(engine, { timeoutMs: remainingMs() });
    const values = PRIVACY_LABEL_KEYS.map(key => `('${key}', p.frontmatter->>'${key}', jsonb_typeof(p.frontmatter->'${key}') = 'string')`).join(', ');
    const toLabel = (r: { key: string; raw: string; is_string: boolean; pages: number }, restrictedGitOnly = false): ParsedLabel => ({
      key: r.key,
      value: r.raw.trim(),
      pages: r.pages,
      plainly_private: plainlyPrivate(r.raw),
      recognized_alias: r.is_string && isRecognizedPrivacyAlias(r.key, r.raw),
      ...(restrictedGitOnly ? { restricted_git_only: true } : {}),
      ...(r.is_string && r.raw.length <= WHERE_VALUE_CHARS && !r.raw.includes(',') ? { listable: r.raw } : {}),
    });

    const mainQuery = buildGroupScanSql({ sourceIds, values, honorAliases, limit: classifyRows, scanCap });
    const rows = await runScanQuery<LabelRow>(engine, mainQuery.sql, mainQuery.params, remainingMs());
    const scanned = Math.min(rows[0]?.scanned ?? 0, scanCap);
    const capped = (rows[0]?.scanned ?? 0) > scanCap;
    const labels = rows.map(r => toLabel(r));
    let warned = labels.filter(l => l.plainly_private);
    let candidateOverflow: 'classify_cap' | 'deadline' | null = null;
    let candidateGroups = 0;

    if (!warned.length && (capped || (rows[0]?.groups ?? 0) > classifyRows)) {
      const cand = await scanCandidatesBounded(engine, {
        sourceIds,
        values,
        honorAliases,
        classifyRows,
        batchRows: candidateBatchRows,
        deadlineAt,
        toLabel: r => toLabel(r),
      });
      candidateGroups = cand.candidateGroups;
      candidateOverflow = cand.overflow;
      if (cand.warned.length) {
        warned = cand.warned;
        const seen = new Set(warned.map(w => `${w.key}\u0000${w.value}`));
        const merged = [...warned, ...labels.filter(l => !seen.has(`${l.key}\u0000${l.value}`))];
        labels.length = 0;
        labels.push(...merged);
      }
    }

    const repo = await scopeRepoMode(engine, sourceIds, remainingMs());

    // On git-backed sources ONLY (never repo-less sources in a mixed brain), readable_by and folder rules govern MCP
    // reads only and do not keep pages out of git. Canonical-git sources check unrecognized labels (honorAliases=true
    // because isPrivacyDerivationPrivate keeps recognized aliases out of git); non-canonical checkouts use the brain's
    // honorAliases. Budget exhaustion here preserves any main-scan warning instead of turning it into check_errored.
    let restrictedScanned = 0;
    let restrictedCapped = false;
    const restrictedBuckets: ParsedLabel[][] = [];
    const restrictedWarned: ParsedLabel[] = [];
    const restrictedArms: Array<{ ids: string[] | undefined; armHonorAliases: boolean }> = [];
    if (repo.canonicalSourceIds.length > 0) {
      restrictedArms.push({ ids: repo.canonicalSourceIds, armHonorAliases: true });
    }
    if (repo.nonCanonicalSourceIds === null) {
      restrictedArms.push({ ids: sourceIds, armHonorAliases: honorAliases });
    } else if (repo.nonCanonicalSourceIds.length > 0) {
      restrictedArms.push({ ids: repo.nonCanonicalSourceIds, armHonorAliases: honorAliases });
    }

    try {
      for (const arm of restrictedArms) {
        if (Date.now() >= deadlineAt) {
          if (!warned.length && !restrictedWarned.length && !candidateOverflow) candidateOverflow = 'deadline';
          break;
        }
        const rQuery = buildGroupScanSql({
          sourceIds: arm.ids,
          values,
          honorAliases: arm.armHonorAliases,
          restrictedOnly: true,
          limit: classifyRows,
          scanCap,
        });
        const rRows = await runScanQuery<LabelRow>(engine, rQuery.sql, rQuery.params, remainingMs());
        const armScanned = Math.min(rRows[0]?.scanned ?? 0, scanCap);
        const armCapped = (rRows[0]?.scanned ?? 0) > scanCap;
        restrictedScanned += armScanned;
        restrictedCapped = restrictedCapped || armCapped;
        const armLabels = rRows.map(r => toLabel(r, true));
        restrictedBuckets.push(armLabels);
        const armWarned = armLabels.filter(l => l.plainly_private);
        if (armWarned.length) {
          restrictedWarned.push(...armWarned);
        } else if (armCapped || (rRows[0]?.groups ?? 0) > classifyRows) {
          const rCand = await scanCandidatesBounded(engine, {
            sourceIds: arm.ids,
            values,
            honorAliases: arm.armHonorAliases,
            restrictedOnly: true,
            classifyRows,
            batchRows: candidateBatchRows,
            deadlineAt,
            toLabel: r => toLabel(r, true),
          });
          if (rCand.warned.length) {
            restrictedWarned.push(...rCand.warned);
            restrictedBuckets.push(rCand.warned);
          } else if (rCand.overflow && !candidateOverflow) {
            candidateOverflow = rCand.overflow;
            candidateGroups = Math.max(candidateGroups, rCand.candidateGroups);
          }
        }
      }
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if ((err as { code?: string } | null)?.code !== '57014') throw err;
      if (!warned.length && !restrictedWarned.length && !candidateOverflow) candidateOverflow = 'deadline';
    }

    const restrictedLabels = mergeLabels(restrictedBuckets);
    const allLabels = mergeLabels([labels, restrictedLabels]);
    const allWarned = mergeLabels([warned, restrictedWarned]).filter(l => l.plainly_private);
    const totalScanned = scanned + restrictedScanned;
    const anyCapped = capped || restrictedCapped;
    const totalGroups = Math.max(rows[0]?.groups ?? 0, allLabels.length);

    const details = {
      pages: totalScanned,
      values: allLabels.slice(0, VALUE_ROWS).map(({ listable: _l, recognized_alias: _r, restricted_git_only: _g, ...rest }) => rest),
      value_count: totalGroups,
      values_truncated: totalGroups > VALUE_ROWS,
      count: anyCapped ? 'lower_bound' : 'exact',
      truncated: anyCapped,
      scan_cap: scanCap,
      honor_aliases: honorAliases,
      ...(restrictedScanned > 0 ? { restricted_git_pages: restrictedScanned } : {}),
    };
    if (!allLabels.length) {
      if (candidateOverflow) {
        const overflowMsg = candidateOverflow === 'classify_cap'
          ? `Only the ${classifyRows} most frequent of ${candidateGroups} candidate values matching private terms were classified, so whether any labelled page reads as private is unknown.`
          : `The privacy-label scan reached its ${budgetMs} ms budget before finishing all labelled pages, so whether any remaining page relies on an ignored privacy label is unknown.`;
        return {
          name,
          status: 'warn',
          fix_unavailable_reason: 'operator_judgement',
          details: { ...details, count: 'lower_bound', truncated: true, git: repo.hasRepo, canonical_git: repo.canonicalGit, ...boundUnknownDetails(candidateOverflow) },
          message: overflowMsg,
        };
      }
      return { name, status: 'ok', details, message: 'No page relies on an access or confidentiality value gbrain does not recognize.' };
    }
    Object.assign(details, { git: repo.hasRepo, canonical_git: repo.canonicalGit });

    const shown = allLabels.slice(0, MESSAGE_VALUES).map(l => `${l.key}: ${displayLabelValue(l.value)} (${l.pages})`).join(', ');
    const more = details.value_count > MESSAGE_VALUES ? ` and ${details.value_count - MESSAGE_VALUES} more value(s)` : '';
    const hasAlias = !honorAliases && labels.some(l => l.recognized_alias);
    const hasUnrecognized = honorAliases || labels.some(l => !l.recognized_alias) || restrictedLabels.length > 0;
    const canonicalOnly = repo.canonicalGit && !repo.nonCanonicalRepo;

    let lead: string;
    if (!labels.length && restrictedLabels.length > 0) {
      lead = `${restrictedScanned}${restrictedCapped ? '+' : ''} page(s) carry an ignored access or confidentiality value alongside readable_by or a folder rule and no visibility: ${shown}${more}. `
        + 'readable_by or a folder rule limits remote callers, but member and folder access do not govern git placement, so the label does not keep them out of git. ';
    } else {
      const gitSentence = !repo.hasRepo
        ? ''
        : honorAliases
          ? ' and the label does not keep them out of git'
          : canonicalOnly && hasAlias && !hasUnrecognized
            ? ' (recognized alias values still stay out of git on canonical-git sources)'
            : canonicalOnly && hasAlias && hasUnrecognized
              ? '; unrecognized values do not keep them out of git (recognized alias values still stay out of git on canonical-git sources)'
              : ' and the label does not keep them out of git';
      const restrictedNote = restrictedScanned > 0
        ? ` ${restrictedScanned}${restrictedCapped ? '+' : ''} additional page(s) have readable_by or a folder rule (limiting remote callers only, not git placement).`
        : '';
      lead = honorAliases
        ? `${scanned}${capped ? '+' : ''} page(s) carry an access or confidentiality value gbrain does not recognize and no visibility: ${shown}${more}. `
          + `gbrain ignores these values, so remote callers read these pages like unlabelled ones${gitSentence}.${restrictedNote} `
        : `${scanned}${capped ? '+' : ''} page(s) carry an access or confidentiality value gbrain does not honor for remote reads and no visibility: ${shown}${more}. `
          + 'visibility.honor_aliases is off, so gbrain reads no access or confidentiality value as private for remote callers, not even private, restricted, confidential or secret. '
          + `Remote callers read these pages like unlabelled ones${gitSentence}.${restrictedNote} `;
    }
    const message = `${lead}To keep a page private, add visibility: private to its frontmatter (gbrain rewrites no label itself).`;

    if (!allWarned.length && candidateOverflow) {
      const overflowMsg = candidateOverflow === 'classify_cap'
        ? `Only the ${classifyRows} most frequent of ${candidateGroups} candidate values matching private terms were classified, so whether any other value reads as private is unknown.`
        : `The candidate scan reached its ${budgetMs} ms budget before finishing all labelled pages, so whether any remaining page carries a private-sounding label is unknown.`;
      return {
        name,
        status: 'warn',
        fix_unavailable_reason: 'operator_judgement',
        details: { ...details, count: 'lower_bound', truncated: true, ...boundUnknownDetails(candidateOverflow) },
        message: `${message} ${overflowMsg}`,
      };
    }
    if (!allWarned.length) {
      return { name, status: 'ok', severity: 'info', readiness_state: 'ok', details, message: `${message} None of these values reads as private, so this is information.` };
    }
    const target = allWarned.find(l => l.listable !== undefined);
    const listing = target ? agentFix(['gbrain', 'list', '--where', `${target.key}=${target.listable}`, '--json'],
      `Lists the pages labelled ${target.key}: ${displayLabelValue(target.value)} (read-only); for each page that should stay private, ask the user before adding visibility: private (a page sync holds waits until its hold clears; nothing is rewritten or deleted).`, name) : undefined;
    return {
      name,
      status: 'warn',
      details,
      message: `${message} ${allWarned.length} of these value(s) read as private in plain words (${allWarned.slice(0, MESSAGE_VALUES).map(l => `${l.key}: ${displayLabelValue(l.value)}`).join(', ')}).`,
      ...(listing ? { fix: listing } : { fix_unavailable_reason: 'operator_judgement' as const }),
    };
  } catch (error) {
    rethrowCapabilityRefusal(error);
    const timedOut = (error as { code?: string } | null)?.code === '57014';
    return {
      name,
      status: 'warn',
      fix_unavailable_reason: 'check_errored',
      message: timedOut ? `Ignored privacy labels could not be counted within ${budgetMs} ms. Health is unknown.`
        : `Ignored privacy labels could not be counted: ${error instanceof Error ? error.message : String(error)}. Health is unknown.`,
      details: { count: 'unknown', truncated: true, health: 'unknown' },
    };
  }
}
