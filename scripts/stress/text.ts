/** What the planner, the runner and the report share, without the planner's imports: the report runs on a checkout of a few files. */

export const STRESS_DOCS = 'docs/TESTING.md#stress-gate';
export const READY_DOCS = 'scripts/stress/README.md#ready-check';
export const RACE_HUNT_DOCS = 'docs/TESTING.md#race-hunt';
export const DEFAULT_ITERATIONS = 10;

/** Database URLs and tokens never reach a printed line. */
export function redact(text: string): string {
  return text
    .replace(/\b(postgres(?:ql)?:\/\/[^:/@\s]+):[^@\s]*@/gi, '$1:***@')
    .replace(/\b(PGPASSWORD|[A-Z_]*(?:TOKEN|API_KEY|SECRET))=\S+/g, '$1=***');
}

export interface ReproduceInput {
  file: string; iterations: number; firstIteration: number; seed: number;
  postgres: boolean; randomize?: boolean;
}

/** The exact local command that replays a stress context. Never carries a credential. */
export function reproduceLine(r: ReproduceInput): string {
  const parts = ['bun run test:stress', r.file, '--iterations', String(r.iterations)];
  if (r.firstIteration !== 1) parts.push('--first-iteration', String(r.firstIteration));
  parts.push('--seed', String(r.seed));
  if (r.postgres) parts.push('--postgres');
  if (r.randomize) parts.push('--randomize');
  return redact(parts.join(' '));
}
