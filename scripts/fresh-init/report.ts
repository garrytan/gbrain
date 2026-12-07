export interface ProbeRow {
  arm: string; surface: 'cli' | 'mcp' | 'setup'; verb: string;
  status: 'pass' | 'fail' | 'refused' | 'not_run'; code: string; output: string; ms: number;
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
