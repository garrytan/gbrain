/** Takes with everything the database records about them, for the `gbrain migrate` tests (#13003). */
import type { BrainEngine } from '../../src/core/engine.ts';
import { withTrustBackfill, withTrustPromotion } from '../../src/core/persistence/context.ts';

export const TAKE_PAGE = 'people/alice-example';
export const SYNTH_PAGE = 'wiki/acme-example-outlook';

export interface SeededTakes { graded: number; held: number; high: number; factId: number }

export async function seedTakes(engine: BrainEngine): Promise<SeededTakes> {
  // A deleted page first, so page ids differ between the two brains and a copied page_id would be wrong.
  await engine.putPage('scratch/gone-example', { type: 'note', title: 'Gone', compiled_truth: 'gone', timeline: '', frontmatter: {} });
  await engine.executeRaw("DELETE FROM pages WHERE slug = 'scratch/gone-example'");
  const page = await engine.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: {} });
  const synth = await engine.putPage(SYNTH_PAGE, { type: 'note', title: 'Outlook', compiled_truth: 'Outlook note.', timeline: '', frontmatter: {} });
  await engine.addTakesBatch([
    { page_id: page.id, row_num: 1, claim: 'acme-example ships by June', kind: 'bet', holder: 'self', weight: 0.7, since_date: '2026-01-01', until_date: '2026-06-30', source: 'meeting' },
    { page_id: page.id, row_num: 2, claim: 'widget-co raises a round', kind: 'take', holder: 'world', weight: 0.4, source: 'fixture' },
    { page_id: page.id, row_num: 100001, claim: 'fund-a leads the round', kind: 'hunch', holder: 'self', weight: 0.3, superseded_by: 2, active: false },
  ]);
  await engine.resolveTake(page.id, 1, { quality: 'correct', value: 12.5, unit: 'usd', source: 'press', resolvedBy: 'alice-example' });
  const ids = new Map((await engine.executeRaw<{ id: number; row_num: number }>('SELECT id, row_num FROM takes')).map(r => [Number(r.row_num), Number(r.id)]));
  const graded = ids.get(1)!, held = ids.get(2)!, high = ids.get(100001)!;
  await engine.transaction(tx => withTrustBackfill(tx, () => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
    `UPDATE takes SET trust_tier = 'user_confirmed', write_origin = '{"channel":"cli"}'::jsonb, created_at = '2026-01-02T03:04:05Z' WHERE id = $1`, [graded]))));

  const fact = await engine.insertFact({ fact: 'acme-example shipped in May', source: 'cli:remember' }, { source_id: 'default' });
  await engine.executeRaw('UPDATE facts SET consolidated_at = now(), consolidated_into = $1 WHERE id = $2', [graded, fact.id]);
  await engine.executeRaw('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 1, 3)', [synth.id, page.id]);
  await engine.executeRaw("INSERT INTO drift_decisions (take_id, page_id, row_num, recommended_weight, reasoning) VALUES ($1, $2, 1, 0.9, 'evidence moved')", [graded, page.id]);
  const [column] = await engine.executeRaw<{ type: string }>("SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'takes'::regclass AND attname = 'embedding'");
  const size = Number(column!.type.match(/\((\d+)\)/)![1]);
  await engine.executeRaw(`UPDATE takes SET embedding = $2::text::${column!.type}, embedded_at = now(), embedding_model = 'test-model', embedded_text_hash = 'hash' WHERE id = $1`,
    [graded, `[${Array.from({ length: size }, (_, i) => (i % 8) / 8).join(',')}]`]);
  await engine.executeRaw("INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, 'sha-example', '2026-06-30', 'owner')", [graded]);
  await engine.executeRaw("INSERT INTO take_domain_assignments (take_id, domain, pack, source, confidence) VALUES ($1, 'startups', 'base', 'user', 0.8)", [graded]);
  await engine.executeRaw(`INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, wave_version, verdict, confidence, applied, cost_usd)
    VALUES ($1, 'p1', 'judge', 'sig', 'w1', 'correct', 0.9, true, 0.0123)`, [graded]);
  await engine.executeRaw(`INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, wave_version, proposal_run_id, status, claim_text, kind, holder, weight, model_id)
    VALUES ('default', $1, 'h1', 'p1', 'w1', 'run', 'rejected', 'acme-example hires a CFO', 'take', 'self', 0.5, 'm')`, [TAKE_PAGE]);
  await engine.executeRaw(`INSERT INTO take_nudge_log (source_id, take_id, nudge_pattern, channel, wave_version) VALUES ('default', $1, 'overconfident', 'cli', 'w1')`, [graded]);
  await engine.executeRaw(`INSERT INTO take_nudge_log (source_id, proposal_id, nudge_pattern, channel, wave_version) SELECT 'default', id, 'late', 'cli', 'w1' FROM take_proposals`);
  await engine.executeRaw("INSERT INTO take_purges (source_id, subject, claim_hash) VALUES ('default', 'people/bob-example', 'hash-example')");
  await engine.executeRaw(`INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict)
    VALUES ('takes', $1, 'default', 'c1', 'agent_written', 1, 'flag')`, [String(graded)]);
  await engine.executeRaw(`INSERT INTO trust_proposals (action, source_id, target_table, target_id, before_state, after_state, proposer, status)
    VALUES ('confirm', 'default', 'takes', $1, '{}'::jsonb, '{}'::jsonb, 'agent', 'pending')`, [held]);
  // Two timeline rows, the first of them gone, so their ids differ between the two brains as well.
  await engine.addTimelineEntry(SYNTH_PAGE, { date: '2026-02-01', source: 'meeting', summary: 'removed row', detail: '' }, { sourceId: 'default' });
  await engine.addTimelineEntry(SYNTH_PAGE, { date: '2026-02-02', source: 'meeting', summary: 'acme-example demo', detail: '' }, { sourceId: 'default' });
  await engine.executeRaw("DELETE FROM timeline_entries WHERE summary = 'removed row'");
  await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
    SELECT 'takes', $1, 'timeline_entries', id::text, 'default' FROM timeline_entries WHERE summary = 'acme-example demo'
    UNION ALL VALUES ('takes', $1, 'pages', $2, 'default'), ('facts', $3, 'takes', $1, 'default')`, [String(graded), String(synth.id), String(fact.id)]);
  // A weight `addTakesBatch` would round, so saving the held take a second time shows.
  await engine.executeRaw('UPDATE takes SET weight = 0.43 WHERE id = $1', [held]);
  await engine.markNeedsRederive('takes', [String(held)], 'default', null, 'input_purged', []);
  return { graded, held, high, factId: fact.id };
}

const TAKE_ROWS: Record<string, string> = {
  takes: "SELECT to_jsonb(t) - 'page_id' || jsonb_build_object('page', p.source_id || '/' || p.slug) AS row FROM takes t JOIN pages p ON p.id = t.page_id",
  synthesis_evidence: "SELECT jsonb_build_object('synth', s.slug, 'take', p.slug, 'row', e.take_row_num, 'n', e.citation_index, 'at', e.created_at) AS row FROM synthesis_evidence e JOIN pages s ON s.id = e.synthesis_page_id JOIN pages p ON p.id = e.take_page_id",
  drift_decisions: "SELECT to_jsonb(d) - 'page_id' || jsonb_build_object('page', p.slug) AS row FROM drift_decisions d JOIN pages p ON p.id = d.page_id",
  take_horizons: 'SELECT to_jsonb(t) AS row FROM take_horizons t',
  take_domain_assignments: 'SELECT to_jsonb(t) AS row FROM take_domain_assignments t',
  take_grade_cache: 'SELECT to_jsonb(t) AS row FROM take_grade_cache t',
  take_proposals: 'SELECT to_jsonb(t) AS row FROM take_proposals t',
  take_nudge_log: 'SELECT to_jsonb(t) AS row FROM take_nudge_log t',
  take_purges: 'SELECT to_jsonb(t) AS row FROM take_purges t',
  write_gate_receipts: "SELECT to_jsonb(t) - 'id' AS row FROM write_gate_receipts t WHERE target_table = 'takes'",
  trust_proposals: "SELECT to_jsonb(t) AS row FROM trust_proposals t WHERE target_table = 'takes'",
  derivation_inputs: `SELECT jsonb_build_object('derived', derived_table || ':' || derived_id, 'input', CASE input_table WHEN 'pages' THEN 'pages:' || p.slug WHEN 'timeline_entries' THEN 'timeline:' || te.summary ELSE input_table || ':' || input_id END, 'at', d.created_at) AS row
    FROM derivation_inputs d LEFT JOIN pages p ON d.input_table = 'pages' AND p.id::text = d.input_id LEFT JOIN timeline_entries te ON d.input_table = 'timeline_entries' AND te.id::text = d.input_id WHERE 'takes' IN (derived_table, input_table)`,
  holds: "SELECT jsonb_build_object('id', derived_id, 'reason', reason) AS row FROM needs_rederive WHERE derived_table = 'takes'",
  consolidated: 'SELECT jsonb_build_object(\'fact\', f.id, \'claim\', t.claim) AS row FROM facts f JOIN takes t ON t.id = f.consolidated_into',
};

/** Every take row and every row tied to one, with page ids replaced by slugs so two brains compare equal. */
export async function takeRows(engine: BrainEngine): Promise<Record<string, unknown[]>> {
  return engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('TimeZone', 'UTC', true)");
    const out: Record<string, unknown[]> = {};
    for (const [name, sql] of Object.entries(TAKE_ROWS)) {
      out[name] = (await tx.executeRaw<{ row: unknown }>(`SELECT row FROM (${sql}) q ORDER BY row::text`)).map(r => (typeof r.row === 'string' ? JSON.parse(r.row) : r.row));
    }
    return out;
  });
}
