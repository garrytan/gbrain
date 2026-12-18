/**
 * Strict positive whole-integer job ID parser shared by `jobs` subcommands
 * and `agent logs`. Kept as a dependency-free leaf module so `agent.ts` can
 * validate job IDs without pulling `jobs` flags into its CLI flag registry.
 */
const STRICT_JOB_ID_RE = /^[1-9]\d*$/;

export function parseJobId(raw: string | undefined): number | null {
  if (typeof raw !== 'string' || !STRICT_JOB_ID_RE.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
