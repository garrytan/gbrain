import { digest } from './digest.ts';

export const RECONCILE_SAFETY_KEYS = ['quarantine', 'content_flag', 'embed_skip'];

const withoutStamp = (value: unknown) => value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'assessed_at')) : value;

/** Whether `stored` has each assessment `file` states; the time of the assessment does not count. */
export function sameSafetyAssessments(file: Record<string, unknown>, stored: Record<string, unknown>): boolean {
  return RECONCILE_SAFETY_KEYS.every(key => !Object.hasOwn(file, key) || Object.hasOwn(stored, key) && digest(withoutStamp(file[key])) === digest(withoutStamp(stored[key])));
}

export function stabilizeSafetyAssessments(frontmatter: Record<string, unknown>, previous: Record<string, unknown>, assessmentAt?: string): void {
  for (const key of RECONCILE_SAFETY_KEYS) {
    const marker = frontmatter[key];
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) continue;
    const prior = previous[key];
    if (prior && digest(withoutStamp(marker)) === digest(withoutStamp(prior))) frontmatter[key] = prior;
    else if (assessmentAt) frontmatter[key] = { ...marker, assessed_at: assessmentAt };
  }
}

/** The gate's own assessments (re-derived from the bytes on every import) are database state, never a reason to rewrite or refuse a canonical file. */
export function withoutSafetyAssessments(frontmatter: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...frontmatter };
  for (const key of RECONCILE_SAFETY_KEYS) delete rest[key];
  return rest;
}
