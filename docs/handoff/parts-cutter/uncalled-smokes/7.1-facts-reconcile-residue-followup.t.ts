// smoke-format: verbatim
// Remaining first-present 7.1 semantic PGLite reconciliation and held-fact smoke bodies.
// smoke: countClaimConflictPairs
  countClaimConflictPairs: async () => {
    const source = 'smoke-71-conflict-count';
    await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try {
      const add = (value: number, from: string) => engine.insertFact({ fact: `smoke revenue ${value}`, entity_slug: 'smoke-71/entity', visibility: 'world', source: 'smoke', claim_metric: 'revenue', claim_value: value, claim_unit: 'usd', claim_period: 'annual', valid_from: new Date(from), embedding: null }, { source_id: source });
      await add(1, '2026-01-01T00:00:00Z'); await add(2, '2026-01-02T00:00:00Z');
      expect(Number((await engine.countClaimConflictPairs(source, []))!.n)).toBe(1);
      expect(Number((await engine.countClaimConflictPairs(source, ['smoke']))!.n)).toBe(0);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: countClaimConflictPairs
// smoke: expireFactsOfGonePages
  expireFactsOfGonePages: async () => {
    const source = 'smoke-71-gone-pages'; const slug = 'smoke-71/gone';
    await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try {
      const { ids } = await engine.insertFacts([{ fact: 'filed', entity_slug: null, visibility: 'private', source: 'smoke', row_num: 1, source_markdown_slug: slug, embedding: null }, { fact: 'about', entity_slug: slug, visibility: 'private', source: 'smoke', source_markdown_slug: 'other-holder', row_num: 2, embedding: null }], { source_id: source });
      await engine.expireFactsOfGonePages([source], [slug]);
      expect((await engine.executeRaw<{ id: number; expired: boolean; row_num: number | null }>(`SELECT id,expired_at IS NOT NULL AS expired,row_num FROM facts WHERE id=ANY($1::bigint[]) ORDER BY id`, [ids])).map(r => [r.expired, r.row_num])).toEqual([[true, null], [true, null]]);
    } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: expireFactsOfGonePages
// smoke: heldEntityPageDeleted
  heldEntityPageDeleted: async () => {
    const source = 'smoke-71-held-deleted'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('gone', { type: 'note', title: 'gone', compiled_truth: '' }, { sourceId: source }); await engine.softDeletePage('gone', { sourceId: source }); expect(await engine.heldEntityPageDeleted(source, 'gone')).toBe(true); expect(await engine.heldEntityPageDeleted(source, 'missing')).toBe(false); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: heldEntityPageDeleted
// smoke: heldMoveDue
  heldMoveDue: async () => {
    const source = 'smoke-71-held-due'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('memory/unattributed', { type: 'note', title: 'holding', compiled_truth: '' }, { sourceId: source }); await engine.insertFacts([{ fact: 'held', entity_slug: 'person', visibility: 'private', source: 'smoke', row_num: 1, source_markdown_slug: 'memory/unattributed', embedding: null }], { source_id: source }); expect(await engine.heldMoveDue(source)).toBe(false); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: heldMoveDue
// smoke: heldTargetPageLive
  heldTargetPageLive: async () => {
    const source = 'smoke-71-held-target'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('live', { type: 'note', title: 'live', compiled_truth: '' }, { sourceId: source }); expect(await engine.heldTargetPageLive(source, 'live')).toBe(true); await engine.softDeletePage('live', { sourceId: source }); expect(await engine.heldTargetPageLive(source, 'live')).toBe(false); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: heldTargetPageLive
// smoke: listAllUnarchivedSourceIds
  listAllUnarchivedSourceIds: async () => {
    const ids = ['smoke-71-unarchived-b', 'smoke-71-unarchived-a', 'smoke-71-archived'];
    try { for (const id of ids) await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [id]); await engine.executeRaw(`UPDATE sources SET archived=true WHERE id=$1`, [ids[2]]); expect((await engine.listAllUnarchivedSourceIds()).filter(r => r.id.startsWith('smoke-71-')).map(r => r.id)).toEqual(ids.slice(0, 2).reverse()); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=ANY($1::text[])`, [ids]); }
  },
// end smoke: listAllUnarchivedSourceIds
// smoke: listClaimConflictPairs
  listClaimConflictPairs: async () => {
    const source = 'smoke-71-conflict-list'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { for (const [n, d] of [[1, '2026-01-01'], [2, '2026-01-02']] as const) await engine.insertFact({ fact: `value ${n}`, entity_slug: 'entity', visibility: 'world', source: 'smoke', claim_metric: 'arr', claim_value: n, claim_unit: 'usd', claim_period: 'annual', valid_from: new Date(`${d}T00:00:00Z`), embedding: null }, { source_id: source }); const rows = await engine.listClaimConflictPairs(source, [], 1); expect(rows).toHaveLength(1); expect(Number(rows[0]!.new_value)).toBe(2); expect(await engine.listClaimConflictPairs(source, [], 0)).toEqual([]); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listClaimConflictPairs
// smoke: listFenceRowSupersession
  listFenceRowSupersession: async () => {
    const source = 'smoke-71-fence-supersession'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { const { ids } = await engine.insertFacts([1, 2].map(row_num => ({ fact: `row ${row_num}`, entity_slug: null, visibility: 'private' as const, source: 'smoke', row_num, source_markdown_slug: 'fence', embedding: null })), { source_id: source }); await engine.expireFact(ids[1]); expect((await engine.listFenceRowSupersession(source, 'fence')).map(r => [Number(r.row_num), r.expired_at !== null])).toEqual([[1, false], [2, true]]); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listFenceRowSupersession
// smoke: listHeldFactRows
  listHeldFactRows: async () => {
    const source = 'smoke-71-held-rows'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('a/memory/unattributed', { type: 'note', title: 'held', compiled_truth: '' }, { sourceId: source }); const { ids } = await engine.insertFacts([{ fact: 'held', entity_slug: 'a/entity', visibility: 'private', source: 'smoke', row_num: 2, source_markdown_slug: 'a/memory/unattributed', embedding: null }], { source_id: source }); const [row] = await engine.listHeldFactRows(source, '0'); expect([Number(row!.id), row!.from_slug, row!.entity_slug, row!.old]).toEqual([ids[0], 'a/memory/unattributed', 'a/entity', true]); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listHeldFactRows
// smoke: listHeldMoveRows
  listHeldMoveRows: async () => {
    const source = 'smoke-71-move-rows'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('memory/unattributed', { type: 'note', title: 'held', compiled_truth: '' }, { sourceId: source }); await engine.insertFacts([{ fact: 'held', entity_slug: 'z', visibility: 'private', source: 'smoke', row_num: 1, source_markdown_slug: 'memory/unattributed', embedding: null }], { source_id: source }); expect((await engine.listHeldMoveRows(source)).map(r => [r.from_slug, r.entity_slug, r.fact])).toEqual([['memory/unattributed', 'z', 'held']]); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listHeldMoveRows
// smoke: listHeldWideningFactIds
  listHeldWideningFactIds: async () => {
    const source = 'smoke-71-held-widening'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { const id = Number((await engine.insertFact({ fact: 'held widening', entity_slug: null, visibility: 'private', source: 'smoke', embedding: null }, { source_id: source })).id); await engine.executeRaw(`INSERT INTO trust_proposals(action,source_id,target_table,target_id,related_table,related_id,before_state,proposer,status) VALUES ('confirm',$1,'facts',$2,'facts',$2,'{"visibility":"private"}'::jsonb,'smoke','pending')`, [source, id]); expect((await engine.listHeldWideningFactIds(source, [id, id + 1])).map(r => Number(r.id))).toEqual([id]); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listHeldWideningFactIds
// smoke: listOntologyObservationSlugs
  listOntologyObservationSlugs: async () => {
    const source = 'smoke-71-ontology-observation'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { const { ids } = await engine.insertFacts([{ fact: 'root', entity_slug: 'root-entity', visibility: 'private', source: 'smoke', row_num: 1, source_markdown_slug: 'root', dimension: 'role', value: 'observer', embedding: null }, { fact: 'nested', entity_slug: 'nested-entity', visibility: 'private', source: 'smoke', row_num: 2, source_markdown_slug: 'nested/page', dimension: 'role', value: 'observer', embedding: null }], { source_id: source }); await engine.expireFact(ids[1]); expect(await engine.listOntologyObservationSlugs(source)).toEqual([{ slug: 'root' }]); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listOntologyObservationSlugs
// smoke: listStruckHeldRows
  listStruckHeldRows: async () => {
    const source = 'smoke-71-struck-held'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('memory/unattributed', { type: 'note', title: 'held', compiled_truth: '' }, { sourceId: source }); const { ids } = await engine.insertFacts([{ fact: 'struck', entity_slug: 'entity', visibility: 'private', source: 'smoke', row_num: 3, source_markdown_slug: 'memory/unattributed', embedding: null }], { source_id: source }); await engine.expireFact(ids[0]); expect(await engine.listStruckHeldRows(source)).toEqual([{ from_slug: 'memory/unattributed', entity_slug: 'entity', row_num: 3, fact: 'struck' }]); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: listStruckHeldRows
// smoke: listUnarchivedSourceRows
  listUnarchivedSourceRows: async () => {
    const ids = ['smoke-71-source-row-z', 'smoke-71-source-row-a']; try { for (const id of ids) await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [id]); expect((await engine.listUnarchivedSourceRows()).filter(r => r.id.startsWith('smoke-71-source-row')).map(r => r.id)).toEqual(ids.slice().reverse()); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=ANY($1::text[])`, [ids]); }
  },
// end smoke: listUnarchivedSourceRows
// smoke: lockReconcileRevision
  lockReconcileRevision: async () => {
    const source = 'smoke-71-reconcile-lock'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('page', { type: 'note', title: 'page', compiled_truth: '' }, { sourceId: source }); const [page] = await engine.executeRaw<{ revision: string }>(`SELECT knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND slug='page'`, [source]); expect(await engine.lockReconcileRevision(source, 'page', page!.revision)).toBe(true); expect(await engine.lockReconcileRevision(source, 'page', '00000000-0000-4000-8000-000000000000')).toBe(false); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: lockReconcileRevision
// smoke: readFenceRowNumHint
  readFenceRowNumHint: async () => {
    const source = 'smoke-71-row-hint'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.insertFacts([2, 7].map(row_num => ({ fact: `row ${row_num}`, entity_slug: null, visibility: 'private' as const, source: 'smoke', row_num, source_markdown_slug: 'fence', embedding: null })), { source_id: source }); expect(await engine.readFenceRowNumHint(source, 'fence')).toBe(7); expect(await engine.readFenceRowNumHint(source, 'missing')).toBe(0); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: readFenceRowNumHint
// smoke: readHeldAccessState
  readHeldAccessState: async () => {
    const source = 'smoke-71-access-state'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { const [plain] = await engine.readHeldAccessState(source, 'people/alice/'); expect(plain).toMatchObject({ unreadable: false, page_rule: false, restricted: false }); await engine.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING`, [source]); await engine.executeRaw(`INSERT INTO access_pending_coverage(source_id,prefix,reason) VALUES ($1,'people/alice/','pending')`, [source]); expect((await engine.readHeldAccessState(source, 'people/alice/'))[0]!.page_rule).toBe(true); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: readHeldAccessState
// smoke: readHeldConfigValue
  readHeldConfigValue: async () => {
    const key = 'smoke.71.held.config'; try { expect(await engine.readHeldConfigValue(key)).toBeNull(); await engine.setConfig(key, 'enabled'); expect(await engine.readHeldConfigValue(key)).toBe('enabled'); } finally { await engine.executeRaw(`DELETE FROM config WHERE key=$1`, [key]); }
  },
// end smoke: readHeldConfigValue
// smoke: readHeldPageLocation
  readHeldPageLocation: async () => {
    const source = 'smoke-71-page-location'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('page', { type: 'note', title: 'page', compiled_truth: '', source_path: 'notes/page.md', source_uri: 'file:///notes/page.md' }, { sourceId: source }); expect(await engine.readHeldPageLocation(source, 'page')).toEqual({ source_path: 'notes/page.md', source_uri: 'file:///notes/page.md' }); await engine.softDeletePage('page', { sourceId: source }); expect(await engine.readHeldPageLocation(source, 'page')).toBeNull(); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: readHeldPageLocation
// smoke: readHeldRowVisibility
  readHeldRowVisibility: async () => {
    const source = 'smoke-71-row-visibility'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('page', { type: 'note', title: 'page', compiled_truth: '' }, { sourceId: source }); expect(await engine.readHeldRowVisibility(source, 'page')).toEqual({ visible: true }); expect(await engine.readHeldRowVisibility(source, 'missing')).toBeNull(); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: readHeldRowVisibility
// smoke: readHeldVersionsEdited
  readHeldVersionsEdited: async () => {
    const id = '71000000-0000-4000-8000-000000000001'; try { expect(await engine.readHeldVersionsEdited(id)).toBe(0); await engine.executeRaw(`INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,authority,intent,intent_bytes,terminal_reservation,state,outcome) VALUES ('local_cli','smoke',$1::uuid,'put_page','default',gen_random_uuid(),'smoke/page','smoke','{}'::jsonb,'{}'::jsonb,2,0,'committed','{"held_versions_edited":{"segmented_versions_not_edited":4}}'::jsonb)`, [id]); expect(await engine.readHeldVersionsEdited(id)).toBe(4); } finally { await engine.executeRaw(`DELETE FROM persistence_requests WHERE request_id=$1::uuid`, [id]); }
  },
// end smoke: readHeldVersionsEdited
// smoke: selectFactsReconcileDrain
  selectFactsReconcileDrain: async () => {
    const source = 'smoke-71-reconcile-drain'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('plain', { type: 'note', title: 'plain', compiled_truth: '' }, { sourceId: source }); await engine.putPage('fenced', { type: 'note', title: 'fenced', compiled_truth: '<!--- gbrain:facts:begin -->' }, { sourceId: source }); expect(await engine.selectFactsReconcileDrain(source, 10)).toEqual(['fenced']); expect((await engine.executeRaw(`SELECT outcome FROM page_facts_reconcile r JOIN pages p ON p.id=r.page_id WHERE p.source_id=$1 AND p.slug='plain'`, [source]))[0]!.outcome).toBe('complete'); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: selectFactsReconcileDrain
// smoke: settleFactsReconcile
  settleFactsReconcile: async () => {
    const source = 'smoke-71-reconcile-settle'; await engine.executeRaw(`INSERT INTO sources(id,name) VALUES ($1,$1)`, [source]);
    try { await engine.putPage('page', { type: 'note', title: 'page', compiled_truth: '' }, { sourceId: source }); const [p] = await engine.executeRaw<{ revision: string }>(`SELECT knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND slug='page'`, [source]); await engine.settleFactsReconcile(source, 'page', 'complete', p!.revision); let [row] = await engine.executeRaw<{ outcome: string; reconciled_revision: string | null }>(`SELECT outcome,reconciled_revision::text FROM page_facts_reconcile r JOIN pages p ON p.id=r.page_id WHERE p.source_id=$1`, [source]); expect(row).toEqual({ outcome: 'complete', reconciled_revision: p!.revision }); await engine.settleFactsReconcile(source, 'page', 'deferred', p!.revision); [row] = await engine.executeRaw(`SELECT outcome,reconciled_revision::text FROM page_facts_reconcile r JOIN pages p ON p.id=r.page_id WHERE p.source_id=$1`, [source]); expect(row!.outcome).toBe('deferred'); expect(row!.reconciled_revision).toBe(p!.revision); } finally { await engine.executeRaw(`DELETE FROM sources WHERE id=$1`, [source]); }
  },
// end smoke: settleFactsReconcile
