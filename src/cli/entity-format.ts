/**
 * Human rendering of the `entity` verb (`gbrain entity <name>`); `--json`
 * returns the raw envelope instead. Kept out of cli/main.ts (module-size
 * ratchet), like remember-format.ts.
 */

import { markNoResults } from './no-results.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- renders the verb's JSON envelope */

/** #7177: `gbrain entity` found no page and no text mention: with GBRAIN_FAIL_ON_EMPTY=1, exit NO_RESULTS_EXIT_CODE (human and --json alike). */
export function markEntityMiss(opName: string, r: any, retrieval?: { degraded?: Array<{ stage?: string }> } | null): void {
  // A lookup whose read failed (`entity_lookup_failed`) is not a miss, so it never claims "nothing matched".
  if (retrieval?.degraded?.some(d => d?.stage === 'entity_lookup_failed')) return;
  if (opName === 'entity' && r && r.found === false && !r.text_mentions?.total) markNoResults('entity');
}

function formatEntityBatch(r: any): string {
  const hitSources = new Set(r.results.filter((x: any) => x?.found && x.source_id).map((x: any) => String(x.source_id)));
  const showSource = hitSources.size > 1 || [...hitSources].some(s => s !== 'default');
  const lines = r.results.map((x: any) => {
    if (x.found) {
      const slug = showSource && x.source_id ? `${x.source_id}:${x.slug}` : x.slug;
      const type = x.type ? ` [${x.type}]` : '';
      const variant = x.match
        ? ` (matched "${x.match.via}" as a name variant (${x.match.kind}); check the page before relying on it)`
        : '';
      return `${x.name} → ${slug}${type}${variant}`;
    }
    const ambig = x.ambiguous ? ' (ambiguous)' : '';
    const sug = x.suggestions?.length ? `; did you mean: ${x.suggestions.map((s: any) => s.slug).join(', ')}` : '';
    return `${x.name} → not found${ambig}${sug}`;
  });
  lines.push(`found: ${r.found} | missing: ${r.missing}`);
  return lines.join('\n') + '\n';
}

export function formatEntityResult(r: any): string {
  if (Array.isArray(r.results)) return formatEntityBatch(r);
  if (!r.found) {
    const tm = r.text_mentions;
    const lines = tm?.total
      ? [`No entity page. The name appears in the text of ${tm.total}${tm.capped ? '+' : ''} page(s) (unlinked text matches).`,
        ...tm.pages.map((p: any) => `  ${p.date ?? '          '}  ${p.slug} — ${p.title}`)]
      : ['No entity found.'];
    if (Array.isArray(r.suggestions) && r.suggestions.length) {
      lines.push(r.ambiguous ? 'Several entities match this name; pick one:' : 'Did you mean:');
      for (const s of r.suggestions) lines.push(`  ${s.slug} — ${s.title} [${s.create_safety}]`);
    }
    if (!tm?.total && tm?.unread) lines.push(`  text matches not checked (${tm.unread}); search the name with gbrain search`);
    if (r.coverage && r.coverage.state !== 'complete') lines.push(`  mention coverage: ${r.coverage.state}${r.coverage.pending_pages === undefined ? '' : `, ${r.coverage.pending_pages} page(s) pending`}`);
    lines.push(`  (${r.latency_ms}ms)`);
    return lines.join('\n') + '\n';
  }
  const c = r.card;
  const lines = [`${c.entity.title} (${c.entity.slug})${c.entity.type ? ` [${c.entity.type}]` : ''}  (${r.latency_ms}ms)`];
  if (c.match) lines.push(`  matched "${c.match.via}" as a name variant (${c.match.kind}); check the page before relying on it`);
  if (c.summary) lines.push(`  ${c.summary}`);
  if (c.aka?.length) lines.push(`  aka: ${c.aka.join(', ')}`);
  const lt = c.last_touched || {};
  const touched = lt.updated_at || lt.last_retrieved_at || lt.last_timeline_date;
  if (touched) lines.push(`  last touched: ${String(touched).slice(0, 10)}`);
  if (c.open_threads?.length) {
    lines.push('  open threads:');
    for (const t of c.open_threads) lines.push(`    [${t.kind}] ${t.attributed_to === 'assistant' ? '(assistant said) ' : ''}${t.text}${t.date ? ` (${String(t.date).slice(0, 10)})` : ''}`);
  }
  if (c.edges?.length) {
    lines.push('  edges:');
    for (const e of c.edges) lines.push(`    ${e.direction === 'out' ? '→' : '←'} ${e.type} ${e.slug}`);
  }
  lines.push(`  backlinks: ${c.backlink_count} | active facts: ${c.active_fact_count}`);
  if (c.referenced_by_count) lines.push(`  referenced by ${c.referenced_by_count} page(s)${Array.isArray(c.referenced_by) ? ':' : ''}`, ...(Array.isArray(c.referenced_by) ? c.referenced_by.map((g: any) => `    ${g.canonical_type} (${g.total}): ${g.rows.map((x: any) => x.slug).join(', ')}${g.next ? ', ...' : ''}`) : []));
  if (c.coverage && c.coverage.state !== 'complete') lines.push(`  mention coverage: ${c.coverage.state}${c.coverage.pending_pages === undefined ? '' : `, ${c.coverage.pending_pages} page(s) pending`}`);
  if (c.text_mentions?.total) {
    lines.push(`  the name appears in the text of ${c.text_mentions.total}${c.text_mentions.capped ? '+' : ''} other page(s) (unlinked text matches, newest first):`);
    for (const p of c.text_mentions.pages) lines.push(`    ${p.date ?? '          '}  ${p.slug} — ${p.title}`);
  }
  if (c.possible_duplicates?.length) {
    lines.push('  possible duplicate pages (title prefix; review, never merged automatically):');
    for (const d of c.possible_duplicates) lines.push(`    ${d.slug} — ${d.title}`);
  }
  if (Array.isArray(r.suggestions) && r.suggestions.length) {
    lines.push('  other matches:');
    for (const s of r.suggestions) lines.push(`    ${s.slug} — ${s.title}`);
  }
  return lines.join('\n') + '\n';
}
