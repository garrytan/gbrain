import { renameSync, rmSync, writeFileSync } from 'node:fs';
export interface ProbeRow {
  arm: string; surface: 'cli' | 'mcp' | 'setup'; verb: string;
  status: 'pass' | 'fail' | 'refused' | 'not_run'; code: string; output: string; ms: number;
  /** CLI diagnostics kept as evidence; known answers and comparisons read `output` (stdout) only. */
  stderr?: string;
  comparison?: string;
}
export function classify(exit: number, output: string): Pick<ProbeRow, 'status' | 'code'> {
  function typed(value: unknown): string | undefined {
    if (typeof value === 'string') { try { return typed(JSON.parse(value)); } catch { return undefined; } }
    if (!value || typeof value !== 'object') return undefined;
    const obj = value as Record<string, unknown>;
    if (typeof obj.code === 'string') return obj.code;
    if (typeof obj.error === 'string') return obj.error;
    return Object.values(obj).map(typed).find(Boolean);
  }
  let code: string | undefined;
  try { code = typed(JSON.parse(output)); } catch {
    // CLI diagnostics can append usage or notices after the JSON envelope.
    for (const line of output.split('\n')) { try { code = typed(JSON.parse(line)); if (code) break; } catch { /* Plain diagnostic line. */ } }
  }
  const refused = code && /capability|unsupported|refus|not_supported|unknown_flag/.test(code);
  if (refused && code) return { status: 'refused', code };
  return { status: exit === 0 && !/"isError"\s*:\s*true/.test(output) ? 'pass' : 'fail', code: code ?? String(exit) };
}
export function importCommitted(receipt: Record<string, any>, expected: number): boolean {
  return receipt.state === 'committed' && receipt.terminal === true && receipt.counts?.total === expected &&
    receipt.counts?.committed === expected && receipt.counts?.failed === 0 &&
    Array.isArray(receipt.pages) && receipt.pages.length === expected && receipt.pages.every((p: { state: string }) => p.state === 'committed') &&
    !['queued', 'pending', 'running'].includes(receipt.links?.state);
}
/** Replace a checkpoint by rename so an interrupted write never leaves a truncated report. */
export function writeFileAtomic(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  try { writeFileSync(temp, text); renameSync(temp, path); } catch (error) { rmSync(temp, { force: true }); throw error; }
}
function jsonDocument(stdout: string): Record<string, unknown> | undefined {
  for (const text of [stdout, ...stdout.split('\n').reverse()]) {
    try { const doc = JSON.parse(text); if (doc && typeof doc === 'object' && !Array.isArray(doc)) return doc; } catch { /* Not a JSON document. */ }
  }
  return undefined;
}
/** A successful init must report the engine the arm asked for. */
export function initEngineProblem(arm: string, stdout: string): string | undefined {
  const engine = jsonDocument(stdout)?.engine;
  return engine === arm ? undefined : `engine_mismatch_${typeof engine === 'string' ? engine : 'unreported'}`;
}
/** A successful CLI import must account for all seven fixture pages. */
export function importCountProblem(stdout: string, expected: number): string | undefined {
  const body = jsonDocument(stdout);
  const valid = body?.imported === expected && body.total_files === expected && body.errors === 0 && body.skipped === 0;
  return valid ? undefined : `import_count_${body ? body.imported : -1}_of_${expected}`;
}
/** The receipt id a remember result names: accepted writes carry it in `write_request`. */
export function writeRequestId(body: Record<string, any>): string | undefined {
  const id = body.write_request?.request_id;
  return typeof id === 'string' ? id : undefined;
}

const FINISHED_WRITE_STATES = ['committed', 'conflict', 'failed', 'cancelled'];

/** The receipt id of an admitted write still in flight. Frozen memory verbs report it as
 * `error: 'unavailable'` with `write_error: 'write_pending'` (src/core/persistence/types.ts
 * admittedPendingReceipt); a finished receipt or a refusal without one is not pending. */
export function pendingWriteRequestId(body: Record<string, any>): string | undefined {
  const flagged = [body.error, body.code, body.write_error].includes('write_pending');
  const state = body.write_request?.state;
  return flagged && !FINISHED_WRITE_STATES.includes(state) ? writeRequestId(body) : undefined;
}
const VOLATILE = new Set(['created_at', 'updated_at', 'recorded_at', 'elapsed_ms', 'duration_ms', 'latency_ms']);
export function hasSavedFact(output: string): boolean {
  try {
    const root = JSON.parse(output);
    const bodies = root.content ? root.content.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => { try { return JSON.parse(c.text.split('\n')[0]); } catch { return {}; } }) : [root];
    return bodies.some((body: { facts?: Array<Record<string, unknown>> }) => body.facts?.some(f => typeof f.fact === 'string' && f.fact.includes('Alice Example prefers green tea') && f.entity_slug === 'people/alice-example' && (f.source === 'fresh-init diagnostic' || f.provenance === 'fresh-init diagnostic')));
  } catch { return false; }
}
function normalise(value: unknown, ids = new Map<string, string>()): unknown {
  if (Array.isArray(value)) return value.map(v => normalise(v, ids));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([key, v]) => {
      if (VOLATILE.has(key) || key === 'duration_s') return [key, '<volatile>'];
      if (['revision', 'request_id', 'write_request_id', 'batch_request_id', 'client_request_id'].includes(key) && typeof v === 'string') {
        if (!ids.has(v)) ids.set(v, `<id:${ids.size}>`);
        return [key, ids.get(v)];
      }
      return [key, normalise(v, ids)];
    }));
  // MCP content can contain JSON as a text block. Keep all content blocks and structuredContent.
  if (typeof value === 'string') { try { return normalise(JSON.parse(value), ids); } catch { return value; } }
  return value;
}
export function compareRows(rows: ProbeRow[]): void {
  for (const row of rows) {
    if (row.surface === 'setup') { row.comparison = 'engine_specific_setup'; continue; }
    const ref = rows.find(r => r.arm === 'pglite' && r.surface === row.surface && r.verb === row.verb);
    if (!ref || ref.status !== 'pass') { row.comparison = 'reference_failed'; continue; }
    if (row.status !== 'pass') { row.comparison = 'not_comparable'; continue; }
    const same = JSON.stringify(normalise(ref.output)) === JSON.stringify(normalise(row.output));
    row.comparison = same ? 'equal' : 'different';
    if (!same) row.status = 'fail';
  }
}
export function renderReport(rows: ProbeRow[], ms: number): string {
  const safe = (s: string) => s.replace(/[|\r\n]/g, ' ');
  return `## Fresh-init diagnostic\n\nReport only. No gate or threshold changes. Runtime: ${(ms / 1000).toFixed(2)} seconds.\n\n` +
    '| Arm | Surface | Verb | Outcome | Comparison | Seconds |\n|---|---|---|---|---|---|\n' +
    rows.map(r => `| ${safe(r.arm)} | ${r.surface} | ${safe(r.verb)} | ${r.status === 'not_run' ? (r.code === 'init_refused' ? 'not run (init refused)' : 'not run (init failed)') : r.status === 'pass' ? 'pass' : `${r.status}(${safe(r.code)})`} | ${r.comparison ?? 'not compared'} | ${(r.ms / 1000).toFixed(2)} |`).join('\n') + '\n';
}
