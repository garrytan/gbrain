/**
 * The jobs installed skills declare for `gbrain propose` (`gbrain_jobs` in SKILL.md front matter or an adapter's
 * JSON entry), read back from each built catalog's index. Only catalogs whose receipt counts declared jobs are
 * opened; a deprecated skill declares nothing, and an `audience: owner` skill is left out for a caller outside the
 * owner's sessions. A names-only catalog (a cloned repository's skills) declares nothing: its author is not trusted to
 * claim one of the owner's jobs, so it is never opened here. Each entry is validated again as it is read, so a damaged index cannot
 * widen what parseSkillJobs accepts. Engine-free and offline; a catalog that cannot be read is skipped and its
 * refusal code returned in `errors`.
 */
import { listCatalogs, readReceipt } from './catalog-files.ts';
import { ResolverError } from './errors.ts';
import { parseSkillJobs, type SkillJobRequirement } from './frontmatter.ts';
import { IndexReader } from './index-format.ts';
import { catalogFile, resolverHome } from './paths.ts';

export interface DeclaredJob {
  id: string;
  name: string;
  catalog: string;
  signal: string;
  requires: SkillJobRequirement[];
  /** The skill's own one-line job. */
  job: string;
  /** The skill's own minutes per unit, an estimate. */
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
    const receipt = readReceipt(home, name);
    if (!receipt?.catalog.declared_jobs || receipt.catalog.hints === 'names_only') continue;
    let ix: IndexReader;
    try { ix = IndexReader.openMeta(catalogFile(home, name, 'index.bin')); } catch (e) { errors.push(e instanceof ResolverError ? e.code : 'skill_resolver_internal'); continue; }
    try {
      for (let d = 0; d < ix.n && jobs.length < DECLARED_JOBS_MAX; d++) {
        const m = ix.meta(d);
        if (!m.jobs || m.dep || (opts.audience === 'others' && m.aud)) continue;
        for (const j of parseSkillJobs(m.jobs).jobs) {
          if (jobs.length >= DECLARED_JOBS_MAX) break;
          jobs.push({ id: m.id, name: m.name, catalog: name, signal: j.signal, requires: j.requires, job: j.job,
            ...(j.est_minutes_per_unit !== undefined ? { est_minutes_per_unit: j.est_minutes_per_unit } : {}) });
        }
      }
    } catch (e) {
      errors.push(e instanceof ResolverError ? e.code : 'skill_resolver_internal');
    } finally { ix.close(); }
  }
  return { jobs, errors };
}
