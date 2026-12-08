/** Exact nightly refusal accounting. Listed losses never count as equal answers. */
import CONFORMANCE_CHECKS from '../engine-pregate-conformance-checks.json';

export interface ExpectedRefusal {
  engine: string; surface: string; case: string; code: string; member: string; capability: string; reason: string;
}
type Obj = Record<string, any>;
const object = (v: unknown): Obj | undefined => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Obj : undefined;
const identity = (r: Obj) => JSON.stringify([r.engine, r.surface, r.case]);
/** Report text for any parsed value; never calls a value's own toString, which a malformed report can break. */
const say = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v) ?? String(typeof v));

const ENGINES = ['pglite', 'postgres', 'rust'];
const SURFACES = ['init', 'import_smoke', 'cli', 'mcp'];
const ROW_KEYS = ['engine', 'surface', 'case', 'code', 'member', 'capability', 'reason'] as const;
const ARMS = ['keyword', 'vector', 'hybrid'];
const METRICS = ['p_at_5', 'r_at_5', 'mrr', 'ndcg_at_5'];

/** The conformance case that checks remote callers never see private facts. */
export const FENCE_CASE = /never leaks private facts to remote callers/i;
/** The one failure the trusted CLI is expected to give on the fence case: it sees the private fact. */
export const FENCE_SEEN_PRIVATE = /^card\.open_threads: must not contain "PRIVATE-SENTINEL"$/;
export const TRUSTED_CLI = 'CLI transport is trusted: ';
const isFenceDifference = (surface: string, name: string, v: Obj | undefined) => surface === 'cli' && v?.status === 'expected-difference'
  && FENCE_CASE.test(name) && typeof v.detail === 'string' && v.detail.startsWith(TRUSTED_CLI) && FENCE_SEEN_PRIVATE.test(v.detail.slice(TRUSTED_CLI.length));

/**
 * The code, member and capability of one whole capability refusal, or null. The detail must be exactly one error in
 * the engine's wording (src/core/rust-engine/errors.ts), so text around it can not lend a field, and it must say that
 * nothing ran: a partial or unknown outcome left writes behind, so it is never a listed gap.
 */
const REFUSAL = /^([a-z][a-z0-9_]*): This brain's engine does not support ([\w.]+) yet \(it needs the ([a-z_]+) capability\), so nothing ran\.$/;

/** Whether a refusal's text is exactly this listed row's refusal. */
export function isListedRefusal(row: ExpectedRefusal, detail: unknown): boolean {
  const m = typeof detail === 'string' ? REFUSAL.exec(detail) : null;
  return !!m && m[1] === row.code && m[2] === row.member && m[3] === row.capability;
}

/**
 * Why a retrieval result is not whole (every question of the run's sample answered and scored on every arm, with
 * finite metrics), or null. `questions` is the run's sample size, not the engine's own count.
 */
export function retrievalProblem(value: unknown, questions: unknown): string | null {
  const l = object(value);
  if (!l) return 'retrieval did not run';
  const count = (k: string) => (typeof l[k] === 'number' && Number.isInteger(l[k]) && l[k] > 0 ? l[k] as number : null);
  if (!(typeof questions === 'number' && Number.isInteger(questions) && questions > 0)) return 'the run names no sample size';
  if (l.questions !== questions) return `the engine ran ${say(l.questions)} of the run's ${questions} questions`;
  if (count('questions') === null || l.answered !== l.questions) return 'not every question ran';
  if ((count('scoreable') ?? 0) > l.questions) return 'more scoreable questions than questions';
  if (l.errors !== 0 || l.stopped_early || (Array.isArray(l.cleanup_errors) ? l.cleanup_errors.length : l.cleanup_errors)) return 'an error or an early stop';
  if (count('scoreable') === null || l.scored !== l.scoreable || l.all_arms !== l.scoreable) return 'not every scoreable question scored every arm';
  const degraded = object(l.degraded);
  if (!degraded || Object.values(degraded).some(n => n !== 0)) return 'a degraded arm';
  for (const arm of ARMS) {
    const a = object(object(l.arms)?.[arm]);
    if (!a || METRICS.some(k => typeof a[k] !== 'number' || !Number.isFinite(a[k]))) return `no finite ${arm} metrics`;
  }
  return null;
}

/** Every requested engine must run completely. A row must match its own terminal refusal and be observed once. */
export function assessEngines(engines: unknown, rows: readonly unknown[], requested: readonly string[], questions: unknown) {
  const problems: string[] = [];
  const expected: ExpectedRefusal[] = [];
  const observed = new Set<string>();
  const approvals = new Map<string, ExpectedRefusal>();
  if (requested.length === 0) problems.push('no engine was requested');
  for (const value of rows) {
    const row = object(value);
    const key = row ? identity(row) : say(value);
    const valid = row && ROW_KEYS.every(k => typeof row[k] === 'string' && row[k].trim()) && ENGINES.includes(row.engine) && SURFACES.includes(row.surface);
    if (!valid || approvals.has(key)) { problems.push(`invalid or duplicate expected refusal: ${key}`); continue; }
    approvals.set(key, row as ExpectedRefusal);
  }
  const reports = Array.isArray(engines) ? engines.map(object) : [];
  for (const engine of requested) {
    const matches = reports.filter(e => e?.engine === engine);
    if (matches.length !== 1) { problems.push(`${engine}: missing or duplicate engine`); continue; }
    const e = matches[0]!;
    const record = (surface: string, name: string, value: unknown) => {
      const v = object(value);
      if (v?.status === 'pass' || isFenceDifference(surface, name, v)) return;
      const key = JSON.stringify([engine, surface, name]);
      const row = approvals.get(key);
      const detail = typeof v?.detail === 'string' ? v.detail : '';
      if (row && v?.status === 'refuse' && isListedRefusal(row, detail)) {
        if (observed.has(key)) problems.push(`duplicate observed refusal: ${key}`);
        observed.add(key); expected.push(row);
      } else problems.push(`${engine} ${surface} ${name}: ${typeof v?.status === 'string' ? v.status : 'missing/invalid'} ${detail}`);
    };
    if (e.ran !== true || e.error) problems.push(`${engine}: did not complete: ${say(e.error ?? e.not_run_reason ?? 'not run')}`);
    record('init', 'init', e.init);
    // A refused init cannot produce later checks. Missing descendants are not invented as approvals.
    if (e.init?.status !== 'pass') continue;
    const smoke = object(e.import_smoke);
    for (const name of ['import', 'get', 'search', 'list']) record('import_smoke', name, smoke?.[name]);
    for (const surface of ['cli', 'mcp']) {
      const v = object(object(e.verbs)?.[surface]);
      if (!v || v.error || v.seeded !== true) problems.push(`${engine} ${surface}: suite/seed did not complete`);
      const cases = Array.isArray(v?.cases) ? v.cases.map(object) : [];
      // Each of the 32 checks exactly once: a missing, repeated or unknown check is not a passing suite.
      const names = cases.map(c => (typeof c?.case === 'string' ? c.case : '<missing>'));
      const missing = CONFORMANCE_CHECKS.filter(name => !names.includes(name));
      if (missing.length) problems.push(`${engine} ${surface}: missing ${missing.length} of ${CONFORMANCE_CHECKS.length} checks: ${missing.join('; ')}`);
      for (const [i, name] of names.entries()) {
        if (names.indexOf(name) !== i) problems.push(`${engine} ${surface}: duplicate check ${name}`);
        else if (!CONFORMANCE_CHECKS.includes(name)) problems.push(`${engine} ${surface}: unknown check ${name}`);
        else record(surface, name, cases[i]);
      }
    }
    const gap = retrievalProblem(e.lme, questions);
    if (gap) problems.push(`${engine}: retrieval incomplete or degraded (${gap})`);
  }
  for (const [key, row] of approvals) if (requested.includes(row.engine) && !observed.has(key)) problems.push(`stale expected refusal: ${key}`);
  return { problems, expected };
}
