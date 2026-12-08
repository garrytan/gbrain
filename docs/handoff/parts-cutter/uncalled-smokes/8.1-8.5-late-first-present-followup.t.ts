// smoke-format: verbatim
// First-present semantic PGLite smoke bodies for the 8.1, 8.4, and 8.5 typed engine surface.
// smoke: filterPagesAtRevision
  filterPagesAtRevision: async () => {
    // Keeps only a live page at its named knowledge revision; stale revisions, tombstones, and wrong sources do not match.
    const p = 'smoke/filterpagesatrevision/';
    const live = await engine.putPage(`${p}live`, { type: 'note', title: 'live', compiled_truth: 'live' });
    const gone = await engine.putPage(`${p}gone`, { type: 'note', title: 'gone', compiled_truth: 'gone' });
    await engine.softDeletePage(`${p}gone`);
    const rows = await engine.filterPagesAtRevision([
      { source_id: 'default', slug: `${p}live`, revision: String(live.knowledge_revision) },
      { source_id: 'default', slug: `${p}live`, revision: '00000000-0000-4000-8000-000000000000' },
      { source_id: 'default', slug: `${p}gone`, revision: String(gone.knowledge_revision) },
      { source_id: 'smoke-no-such-source', slug: `${p}live`, revision: String(live.knowledge_revision) },
    ]);
    expect(rows).toEqual([{ slug: `${p}live`, source_id: 'default' }]);
    expect(await engine.filterPagesAtRevision([])).toEqual([]);
  },
// end smoke: filterPagesAtRevision
// smoke: listPendingGenerationMembers
  listPendingGenerationMembers: async () => {
    // Lists only pending members of live generations for the requested kind/source, ordered by owner then the active item before its retired sibling.
    const kind = 'smoke_pending_generation_members';
    const key = (ownerKey: string) => ({ sourceId: 'default', kind, ownerKey });
    const activate = async (ownerKey: string, items: Array<{ item_key: string; action: string; pending: boolean }>) => engine.transaction(tx => tx.activateGenerationRows(
      key(ownerKey), null,
      { generation: 1, runId: null, operationId: `smoke-pending-${ownerKey}`, inputPin: 'smoke', inputSize: items.length, completeness: '{}', setHash: ownerKey, restoreOf: null, activationId: null, locator: null },
      items.map(item => ({ ...item, identity_hash: `identity-${item.item_key}`, preimage: null, preimage_bytes: null })),
    ));
    await activate('owner-b', [{ item_key: 'notes/b', action: 'published', pending: true }]);
    await activate('owner-a', [
      { item_key: 'notes/retired', action: 'retired', pending: true },
      { item_key: 'notes/live', action: 'published', pending: true },
      { item_key: 'notes/settled', action: 'published', pending: false },
    ]);
    await engine.transaction(tx => tx.activateGenerationRows(
      { sourceId: 'default', kind: `${kind}-not-live`, ownerKey: 'owner' }, null,
      { generation: 1, runId: null, operationId: 'smoke-pending-not-live', inputPin: 'smoke', inputSize: 1, completeness: '{}', setHash: 'not-live', restoreOf: null, activationId: null, locator: null },
      [{ item_key: 'notes/not-live', action: 'published', identity_hash: 'identity-not-live', preimage: null, preimage_bytes: null, pending: true }],
    ));
    const rows = await engine.listPendingGenerationMembers(['default'], kind);
    expect(rows.map(row => [row.owner_key, row.slug, row.item_action, row.identity])).toEqual([
      ['owner-a', 'notes/live', 'published', 'identity-notes/live'],
      ['owner-a', 'notes/retired', 'retired', 'identity-notes/retired'],
      ['owner-b', 'notes/b', 'published', 'identity-notes/b'],
    ]);
    expect(await engine.listPendingGenerationMembers(['default'], `${kind}-missing`)).toEqual([]);
    expect(await engine.listPendingGenerationMembers(['smoke-no-such-source'], null)).toEqual([]);
  },
// end smoke: listPendingGenerationMembers
// smoke: hasFactWithdrawalForSubject
  hasFactWithdrawalForSubject: async () => {
    // Is true for any withdrawal under the requested source and subject, regardless of its visibility or claim; the same subject in another source is not evidence.
    const subject = 'smoke/hasfactwithdrawalforsubject/person';
    await engine.insertFactWithdrawal('default', 'private', 'first smoke claim', subject, new Date('2026-01-02T03:04:05Z'));
    await engine.insertFactWithdrawal('default', 'world', 'second smoke claim', subject, new Date('2026-01-03T03:04:05Z'));
    await engine.insertFactWithdrawal('default', 'world', 'other smoke claim', `${subject}-other`, new Date('2026-01-04T03:04:05Z'));
    expect(await engine.hasFactWithdrawalForSubject('default', subject)).toBe(true);
    expect(await engine.hasFactWithdrawalForSubject('default', `${subject}-missing`)).toBe(false);
    expect(await engine.hasFactWithdrawalForSubject('smoke-no-such-source', subject)).toBe(false);
  },
// end smoke: hasFactWithdrawalForSubject
// smoke: readTakeTrustRef
  readTakeTrustRef: async () => {
    // Reads a take's source, claim, default tier and active state, while a superseded take is inactive and an unknown id is absent.
    const page = await engine.putPage('smoke/readtaketrustref/page', { type: 'note', title: 'Trust ref', compiled_truth: 'body' });
    const pageId = Number(page.id);
    await engine.addTakesBatch([
      { page_id: pageId, row_num: 1, claim: 'smoke current claim', kind: 'take', holder: 'world', weight: 0.5 },
      { page_id: pageId, row_num: 2, claim: 'smoke superseded claim', kind: 'take', holder: 'world', weight: 0.5 },
    ]);
    const current = (await engine.findTakeId(pageId, 1))!;
    const old = (await engine.findTakeId(pageId, 2))!;
    await engine.supersedeTake(pageId, 2, { claim: 'smoke replacement claim', kind: 'take', holder: 'world', weight: 0.5 });
    expect(await engine.readTakeTrustRef(current)).toMatchObject({ id: current, source_id: 'default', claim: 'smoke current claim', trust_tier: 'unknown', write_origin: null, active: true, quarantined: false, needs_rederive: false });
    expect(await engine.readTakeTrustRef(old)).toMatchObject({ id: old, claim: 'smoke superseded claim', active: false, quarantined: false });
    expect(await engine.readTakeTrustRef(old + 30_000_000)).toBeNull();
  },
// end smoke: readTakeTrustRef
// smoke: writeOpCheckpointDoc
  writeOpCheckpointDoc: async () => {
    // Writes one JSON checkpoint document by its operation/fingerprint and replaces rather than merges it, leaving another key untouched.
    const op = 'smoke-writeOpCheckpointDoc';
    const fingerprint = 'fingerprint-a';
    const other = 'fingerprint-b';
    expect(await engine.readOpCheckpointDoc(op, fingerprint)).toBeNull();
    await engine.writeOpCheckpointDoc(op, fingerprint, { pages: { a: { attempts: 1 } }, tags: ['first'] });
    expect(await engine.readOpCheckpointDoc(op, fingerprint)).toEqual({ pages: { a: { attempts: 1 } }, tags: ['first'] });
    await engine.writeOpCheckpointDoc(op, other, { separate: true });
    await engine.writeOpCheckpointDoc(op, fingerprint, { pages: { b: { attempts: 2 } }, done: true });
    expect(await engine.readOpCheckpointDoc(op, fingerprint)).toEqual({ pages: { b: { attempts: 2 } }, done: true });
    expect(await engine.readOpCheckpointDoc(op, other)).toEqual({ separate: true });
  },
// end smoke: writeOpCheckpointDoc
