/** Thin wrapper over @gskills/core/resolver error exports. */
import { ResolverError, type ResolverErrorCode } from '@gskills/core/resolver';
export { ResolverError, type ResolverErrorCode };

export const USAGE_CODES: ReadonlySet<ResolverErrorCode> = new Set([
  'skill_catalog_unknown',
  'skill_resolve_no_input',
  'skill_resolve_invalid_input',
]);

export interface ResolverFix {
  suggestion: string;
  argv?: string[];
}

export function shellQuote(a: string): string {
  return /^[A-Za-z0-9_\-./:=@,+]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}
