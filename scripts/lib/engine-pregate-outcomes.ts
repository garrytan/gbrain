/** Exact nightly refusal accounting. Listed losses never count as equal answers. */
export interface ExpectedRefusal {
  engine: string; surface: string; case: string; code: string; member: string; capability: string; reason: string;
}
type Obj = Record<string, any>;
const object = (v: unknown): Obj | undefined => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Obj : undefined;
const identity = (r: ExpectedRefusal) => JSON.stringify([r.engine, r.surface, r.case]);

/** Every requested engine must run completely. A row must match its own terminal refusal and be observed once. */
export function assessEngines(engines: unknown, rows: readonly ExpectedRefusal[], requested: readonly string[]) {
  const problems: string[] = [];
  const expected: ExpectedRefusal[] = [];
  const observed = new Set<string>();
  const approvals = new Map<string, ExpectedRefusal>();
  for (const row of rows) {
    const key = identity(row);
    if (Object.values(row).some(v => typeof v !== 'string' || !v.trim()) || approvals.has(key)) problems.push(`invalid or duplicate expected refusal: ${key}`);
    approvals.set(key, row);
  }
  const reports = Array.isArray(engines) ? engines.map(object) : [];
  for (const engine of requested) {
    const matches = reports.filter(e => e?.engine === engine);
    if (matches.length !== 1) { problems.push(`${engine}: missing or duplicate engine`); continue; }
    const e = matches[0]!;
    const record = (surface: string, name: string, value: unknown) => {
      const v = object(value);
      if (v?.status === 'pass' || (surface === 'cli' && v?.status === 'expected-difference')) return;
      const key = JSON.stringify([engine, surface, name]);
      const row = approvals.get(key);
      const detail = typeof v?.detail === 'string' ? v.detail : '';
      const code = /^([a-z][a-z0-9_]*):/.exec(detail)?.[1];
      const member = /(?:does not support |^\w+: )([\w.]+)(?: yet| needs the)/.exec(detail)?.[1];
      const capability = /(?:needs the |requires )([a-z_]+) capability/.exec(detail)?.[1];
      if (row && v?.status === 'refuse' && code === row.code && member === row.member && (capability ?? '') === row.capability) {
        if (observed.has(key)) problems.push(`duplicate observed refusal: ${key}`);
        observed.add(key); expected.push(row);
      } else problems.push(`${engine} ${surface} ${name}: ${typeof v?.status === 'string' ? v.status : 'missing/invalid'} ${detail}`);
    };
    if (e.ran !== true || e.error) problems.push(`${engine}: did not complete: ${e.error ?? e.not_run_reason ?? 'not run'}`);
    record('init', 'init', e.init);
    // A refused init cannot produce later checks. Missing descendants are not invented as approvals.
    if (e.init?.status !== 'pass') continue;
    const smoke = object(e.import_smoke);
    for (const name of ['import', 'get', 'search', 'list']) record('import_smoke', name, smoke?.[name]);
    for (const surface of ['cli', 'mcp']) {
      const v = object(object(e.verbs)?.[surface]);
      if (!v || v.error || v.seeded !== true) problems.push(`${engine} ${surface}: suite/seed did not complete`);
      if (!Array.isArray(v?.cases) || !v.cases.length) problems.push(`${engine} ${surface}: no checks`);
      else for (const c of v.cases) record(surface, typeof c?.case === 'string' ? c.case : '<missing>', c);
    }
    const l = object(e.lme);
    if (!l || !(typeof l.questions === 'number' && l.questions > 0) || l.answered !== l.questions
      || l.errors !== 0 || l.stopped_early || l.cleanup_errors?.length || l.all_arms !== l.scoreable
      || !(typeof l.scoreable === 'number' && l.scoreable > 0) || l.scored !== l.scoreable
      || !object(l.degraded) || Object.values(l.degraded).some(n => n !== 0)
      || ['keyword', 'vector', 'hybrid'].some(a => !object(object(l.arms)?.[a]))) problems.push(`${engine}: retrieval incomplete or degraded`);
  }
  for (const [key, row] of approvals) if (requested.includes(row.engine) && !observed.has(key)) problems.push(`stale expected refusal: ${key}`);
  return { problems, expected };
}
