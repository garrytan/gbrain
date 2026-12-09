/** Read-only: everything a purge of `target` would touch. Inside the purge transaction it runs under the source lock. */
export async function planFactPurge(engine: BrainEngine, target: PurgeTarget, allSubjects: boolean): Promise<PurgePlan> {
  // GBRA-574 A1: a fact on an unbacked name key (no live page) purges source-wide, and every purge of the claim reaches such rows.
  const unbacked = !allSubjects && !!target.entity_slug && !target.entity_slug.includes('/') && !(await engine.purgeSubjectPageLive(target.source_id, target.entity_slug));
  const subject = allSubjects || unbacked ? '*' : target.entity_slug ?? '*';
  const facts = await engine.planFactPurgeIds(target.source_id, target.visibility, target.fact_hash, subject);
  const factIds = facts.map(f => Number(f.id));
  const takes = await engine.planFactPurgeTakes({ sourceId: target.source_id, factIds, factHash: target.fact_hash, subject });
  const discovered = await discoverWithdrawalTargets(engine, target.source_id,
    [{ visibility: target.visibility, fact_hash: target.fact_hash, subject, claim: target.fact }]).catch(withdrawalDiscoveryFailure);
  const known = new Set(discovered.map(p => p.page_id));
  const extra = takes.map(t => t.page_id).filter(id => !known.has(id));
  const takePages = extra.length ? await engine.listPurgePagesById(target.source_id, extra) : [];
  const pages = [...discovered, ...takePages.map(p => ({ ...p, page_id: Number(p.page_id) }))].sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const [needle, escaped] = claimNeedles(target.fact);
  const versions = await engine.countPurgeVersionsCarryingClaim(target.source_id, needle, escaped, reasonNeedle(target.fact));
  const { stagings, held } = await stagingsHoldingClaim(engine, target.source_id, target.fact);
  // #6511 [R5]: a statement timeout of this unindexable substring search is deterministic on a large journal, not contention: the typed code, not a retry.
  const requests = await faultPoint('purge:carrying_lookup', { sourceId: target.source_id, operation: PURGE_OPERATION })
    .then(() => findRequestsCarrying(engine, target.source_id, target.fact, reasonNeedle(target.fact))).catch(error => {
    if ((error as { code?: unknown } | null)?.code !== '57014') throw error;
    throw opError('purge_lookup_timeout', 'This purge could not finish; nothing was purged. Do not assume the requested content was erased.',
      `The lookup of historical write requests carrying fact ${target.id} in source ${target.source_id} exceeded its statement budget while the purge was planned, so no plan was made and nothing was removed, tombstoned or redacted. `
      + 'Run the dry run again later (a smaller or compacted journal finishes it); if it times out again, report it with the persistence_request_indexes and persistence_request_growth entries of gbrain doctor --json.',
      { fix: readFix('Lists the request-table indexes and their state, read-only.', { argv: ['gbrain', 'repair', 'request-indexes', '--json'] }) });
  });
  const inputs: DerivationRef[] = [...factIds.map(id => ({ table: 'facts', id })), ...takes.map(t => ({ table: 'takes', id: t.id }))];
  const derived = await derivedRowsFrom(engine, inputs);
  const review = await engine.countPurgeReviewRows(target.source_id, factIds.map(String), factIds);
  const { createHash } = await import('node:crypto');
  const revision = createHash('sha256').update(JSON.stringify({ subject, factIds, takes: takes.map(t => t.id),
    pages: pages.map(p => [p.page_id, p.revision]), requests: requests.map(r => r.id), stagings })).digest('hex').slice(0, 16);
  return { subject, factIds, takes, pages, versions, requests, stagings, held, derived,
    reviewRows: review.decide_review_queue + review.decide_review_proposals + review.decide_proposals, review, revision };
}

/** The belief streams a fact purge batches: each purged fact's stream, the rewritten pages, and each derived row's stream. */
