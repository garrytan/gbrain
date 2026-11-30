/**
 * The jobs installed skills declare for `gbrain propose` (`gbrain_jobs` in SKILL.md front matter or an adapter's
 * JSON entry), read back from each built catalog's index. Only catalogs whose receipt counts declared jobs are
 * opened; a deprecated skill declares nothing, and an `audience: owner` skill is left out for a caller outside the
 * owner's sessions. A names-only catalog (a cloned repository's skills) keeps the skill's name and signal and drops
 * the job line and minutes its author wrote. Each entry is validated again as it is read, so a damaged index cannot
 * widen what parseSkillJobs accepts. Engine-free and offline; a catalog that cannot be read is skipped and its
 * refusal code returned in `errors`.
 */
import { listCatalogs, readReceipt } from './catalog-files.ts';
import { ResolverError } from './errors.ts';
import { parseSkillJobs, type SkillJobRequirement } from './frontmatter.ts';
import { resolverHome } from './paths.ts';
import { openCatalogIndex } from './resolve.ts';

export interface DeclaredJob {
  id: string;
  name: string;
  catalog: string;
  signal: string;
  requires: SkillJobRequirement[];
  /** The skill's own one-line job; absent for a names-only catalog. */
  job?: string;
  /** The skill's own minutes per unit, an estimate; absent for a names-only catalog. */
  est_minutes_per_unit?: number;
}

/** The most declared jobs one read returns, across every catalog. */
export const DECLARED_JOBS_MAX = 1000;

export function readDeclaredJobs(opts: { home?: string; env?: NodeJS.ProcessEnv; catalogs?: string[]; audience?: 'owner' | 'others' } = {}): { jobs: DeclaredJob[]; errors: string[] } {
  const jobs: DeclaredJob[] = [];
  const errors: string[] = [];
  let home: string;
  try { home = opts.home ?? resolverHome(opts.env); } catch { return { jobs, errors: ['skill_resolver_config_invalid'] }; }
  for (const name of opts.catalogs ?? listCatalogs(home)) {
    if (!readReceipt(home, name)?.catalog.declared_jobs) continue;
    let c: ReturnType<typeof openCatalogIndex>;
    try { c = openCatalogIndex(home, name); } catch (e) { errors.push(e instanceof ResolverError ? e.code : 'skill_resolver_internal'); continue; }
    try {
      const namesOnly = c.receipt.catalog.hints === 'names_only';
      for (let d = 0; d < c.ix.n && jobs.length < DECLARED_JOBS_MAX; d++) {
        const m = c.ix.meta(d);
        if (!m.jobs || m.dep || (opts.audience === 'others' && m.aud)) continue;
        for (const j of parseSkillJobs(m.jobs).jobs) {
          if (jobs.length >= DECLARED_JOBS_MAX) break;
          jobs.push({ id: m.id, name: m.name, catalog: name, signal: j.signal, requires: j.requires,
            ...(namesOnly ? {} : { job: j.job, ...(j.est_minutes_per_unit !== undefined ? { est_minutes_per_unit: j.est_minutes_per_unit } : {}) }) });
        }
      }
    } catch (e) {
      errors.push(e instanceof ResolverError ? e.code : 'skill_resolver_internal');
    } finally { c.ix.close(); }
  }
  return { jobs, errors };
}
