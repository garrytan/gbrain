/** Thin wrapper over @gskills/core/resolver readDeclaredJobs with gbrain default home. */
import { readDeclaredJobs as coreReadDeclaredJobs, type DeclaredJob } from '@gskills/core/resolver';
import { resolverHome } from './paths.ts';

export type { DeclaredJob };
export const DECLARED_JOBS_MAX = 1000;

export function readDeclaredJobs(opts: { home?: string; catalogs?: string[]; audience?: 'owner' | 'others'; env?: NodeJS.ProcessEnv } = {}): { jobs: DeclaredJob[]; errors: string[] } {
  let home: string;
  try {
    home = opts.home ?? resolverHome(opts.env);
  } catch {
    return { jobs: [], errors: ['skill_resolver_config_invalid'] };
  }
  return coreReadDeclaredJobs({ ...opts, home });
}
