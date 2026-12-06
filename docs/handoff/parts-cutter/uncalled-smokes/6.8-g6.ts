// Seeded-PGLite smokes for 87 UNCALLED members on cut 6.8 (group g6 of 6), written on vorflux/part6-6.1-6.8 and
// checked there with all 539 smokes forward and in reverse order plus tsc (commit 5a2f77049b).

// smoke: deleteUnreferencedSecretEntry
  deleteUnreferencedSecretEntry: async () => {
    // Deletes an entry only while no occurrence references it; an unknown id or a referenced entry stays and answers false.
    const src = 'smoke-p6-g6-src-del';
    const mac = 'a'.repeat(64);
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.insertSecretEntry({ id: 'ss_a6a600000001', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '1'.repeat(16), keyHost: 'h', valueMac: mac }, 'value')).toBe('ss_a6a600000001');
      await engine.insertSecretOccurrence({ entryId: 'ss_a6a600000001', sourceId: src, pageId: null, slug: null, field: 'compiled_truth', origin: 'capture', commit: null, path: null, line: null, preFieldSha256: null, createdBy: 'smoke' });
      expect(await engine.deleteUnreferencedSecretEntry('ss_a6a600000001')).toBe(false);
      expect(await engine.secretEntryExists('ss_a6a600000001')).toBe(true);
      await engine.executeRaw('DELETE FROM secret_store_occurrence WHERE entry_id = $1', ['ss_a6a600000001']);
      expect(await engine.deleteUnreferencedSecretEntry('ss_a6a600000001')).toBe(true);
      expect(await engine.secretEntryExists('ss_a6a600000001')).toBe(false);
      expect(await engine.deleteUnreferencedSecretEntry('ss_a6a600000001')).toBe(false);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: deleteUnreferencedSecretEntry

// smoke: findSecretEntryByMac
  findSecretEntryByMac: async () => {
    // Finds the entry id holding a (source, value MAC); another source or an unknown MAC answers null.
    const [a, b] = ['smoke-p6-g6-src-mac-a', 'smoke-p6-g6-src-mac-b'];
    const mac = 'b'.repeat(64);
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [a, b]);
    try {
      expect(await engine.findSecretEntryByMac(a, mac)).toBeNull();
      await engine.insertSecretEntry({ id: 'ss_a6a600000002', sourceId: a, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '1'.repeat(16), keyHost: 'h', valueMac: mac }, 'value');
      expect(await engine.findSecretEntryByMac(a, mac)).toBe('ss_a6a600000002');
      expect(await engine.findSecretEntryByMac(b, mac)).toBeNull();
      expect(await engine.findSecretEntryByMac(a, 'c'.repeat(64))).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [a, b]);
    }
  },
// end smoke: findSecretEntryByMac

// smoke: insertBackupSecretEntry
  insertBackupSecretEntry: async () => {
    // Writes a backed-up entry (status and timestamps as given) once; a held id or a source this brain lacks writes nothing.
    const src = 'smoke-p6-g6-src-bk';
    const row = { id: 'ss_a6a600000003', source_id: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', key_id: '2'.repeat(16), key_host: 'h', value_mac: 'd'.repeat(64), status: 'allowed' as const, created_at: '2026-01-02T03:04:05.678Z', updated_at: '2026-02-03T04:05:06.789Z' };
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.insertBackupSecretEntry({ ...row, id: 'ss_a6a600000004', source_id: 'smoke-p6-g6-src-bk-missing' })).toBe(false);
      expect(await engine.secretEntryExists('ss_a6a600000004')).toBe(false);
      expect(await engine.insertBackupSecretEntry(row)).toBe(true);
      expect(await engine.insertBackupSecretEntry(row)).toBe(false);
      const [stored] = await engine.executeRaw<{ status: string; created: string; updated: string }>(
        `SELECT status, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated FROM secret_store WHERE id = $1`, [row.id]);
      expect(stored).toEqual({ status: 'allowed', created: row.created_at, updated: row.updated_at });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: insertBackupSecretEntry

// smoke: insertBackupSecretOccurrence
  insertBackupSecretOccurrence: async () => {
    // Writes a backed-up occurrence once (an identical row is not written twice); a page place whose page does not hold the slug is refused.
    const src = 'smoke-p6-g6-src-bko';
    const slug = 'smoke-p6-g6/bko-page';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Bko', compiled_truth: 'body.' }, { sourceId: src });
      await engine.insertBackupSecretEntry({ id: 'ss_a6a600000005', source_id: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', key_id: '3'.repeat(16), key_host: 'h', value_mac: 'e'.repeat(64), status: 'active', created_at: '2026-01-02T03:04:05.678Z', updated_at: '2026-01-02T03:04:05.678Z' });
      const occ = { entry_id: 'ss_a6a600000005', source_id: src, page_id: page.id, slug, field: 'compiled_truth', origin: 'capture' as const, commit_sha: null, path: null, line: null, pre_field_sha256: null, created_by: 'smoke', created_at: '2026-01-02T03:04:05.678Z' };
      expect(await engine.insertBackupSecretOccurrence(occ, page.id)).toBe(true);
      expect(await engine.insertBackupSecretOccurrence(occ, page.id)).toBe(false);
      expect(await engine.insertBackupSecretOccurrence({ ...occ, slug: 'smoke-p6-g6/other-slug', field: 'title' }, page.id)).toBe(false);
      const rows = await engine.listSecretOccurrences('ss_a6a600000005');
      expect(rows).toHaveLength(1);
      expect(rows[0].page_id).toBe(page.id);
      expect(rows[0].slug).toBe(slug);
      // A commit place needs no page.
      expect(await engine.insertBackupSecretOccurrence({ ...occ, page_id: null, slug: null, field: 'body', commit_sha: 'abc123', path: 'x.md', line: 3 }, null)).toBe(true);
      expect(await engine.listSecretOccurrences('ss_a6a600000005')).toHaveLength(2);
    } finally {
      await engine.executeRaw('DELETE FROM secret_store_occurrence WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: insertBackupSecretOccurrence

// smoke: insertSecretEntry
  insertSecretEntry: async () => {
    // Answers the id when it wrote; 'value' skips a (source, value) another id holds, and an id clash writes nothing.
    const src = 'smoke-p6-g6-src-ins';
    const base = { sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '4'.repeat(16), keyHost: 'h' };
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000006', valueMac: 'f'.repeat(64) }, 'value')).toBe('ss_a6a600000006');
      // Same value under another id: skipped.
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000007', valueMac: 'f'.repeat(64) }, 'value')).toBeNull();
      expect(await engine.secretEntryExists('ss_a6a600000007')).toBe(false);
      // Same value, 'any': the conflict on any key skips it too.
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000007', valueMac: 'f'.repeat(64) }, 'any')).toBeNull();
      // A different value under a fresh id lands; a clash on the id alone writes nothing under 'any'.
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000007', valueMac: '0'.repeat(64) }, 'any')).toBe('ss_a6a600000007');
      expect(await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000007', valueMac: '9'.repeat(64) }, 'any')).toBeNull();
      const entry = await engine.readSecretEntry('ss_a6a600000006');
      expect(entry).toMatchObject({ id: 'ss_a6a600000006', source_id: src, rule: 'smoke_rule', status: 'active', key_id: '4'.repeat(16) });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: insertSecretEntry

// smoke: insertSecretOccurrence
  insertSecretOccurrence: async () => {
    // Records one place of an entry; a read lists it back with the columns as given, and an unknown entry is refused by the key.
    const src = 'smoke-p6-g6-src-occ';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.insertSecretEntry({ id: 'ss_a6a600000008', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '5'.repeat(16), keyHost: 'h', valueMac: '1'.repeat(64) }, 'value');
      const o = { entryId: 'ss_a6a600000008', sourceId: src, pageId: null, slug: 'smoke-p6-g6/occ', field: 'timeline', origin: 'transcript' as const, commit: 'deadbeef', path: 'a/b.md', line: 7, preFieldSha256: '2'.repeat(64), createdBy: 'smoke' };
      expect(await engine.insertSecretOccurrence(o)).toBeUndefined();
      const rows = await engine.listSecretOccurrences('ss_a6a600000008');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ page_id: null, source_id: src, slug: 'smoke-p6-g6/occ', field: 'timeline', origin: 'transcript', commit_sha: 'deadbeef', path: 'a/b.md', line: 7 });
      await expect(engine.insertSecretOccurrence({ ...o, entryId: 'ss_a6a6ffffffff' })).rejects.toThrow();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: insertSecretOccurrence

// smoke: listAllowedSecretMacs
  listAllowedSecretMacs: async () => {
    // Lists only the restored (allowed) values: of one source, or of every source in key order; active entries are left out.
    const [a, b] = ['smoke-p6-g6-src-al-a', 'smoke-p6-g6-src-al-b'];
    const base = { rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyHost: 'h' };
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [a, b]);
    try {
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a600000009', sourceId: a, keyId: '6'.repeat(16), valueMac: '3'.repeat(64) }, 'value');
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a60000000a', sourceId: a, keyId: '6'.repeat(16), valueMac: '4'.repeat(64) }, 'value');
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a60000000b', sourceId: b, keyId: '7'.repeat(16), valueMac: '5'.repeat(64) }, 'value');
      expect(await engine.listAllowedSecretMacs(a)).toEqual([]);
      await engine.markSecretEntryAllowed('ss_a6a600000009');
      await engine.markSecretEntryAllowed('ss_a6a60000000b');
      expect(await engine.listAllowedSecretMacs(a)).toEqual([{ key_id: '6'.repeat(16), value_mac: '3'.repeat(64) }]);
      expect(await engine.listAllowedSecretMacs('smoke-p6-g6-src-al-none')).toEqual([]);
      const all = await engine.listAllowedSecretMacs(null);
      const mine = all.filter((m) => [a, b].length && ['3'.repeat(64), '4'.repeat(64), '5'.repeat(64)].includes(m.value_mac));
      expect(mine).toEqual([{ key_id: '6'.repeat(16), value_mac: '3'.repeat(64) }, { key_id: '7'.repeat(16), value_mac: '5'.repeat(64) }]);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [a, b]);
    }
  },
// end smoke: listAllowedSecretMacs

// smoke: listSecretEntrySummaries
  listSecretEntrySummaries: async () => {
    // Entries with their occurrence count and distinct slugs (never a value), filtered by source and slug, honoring the limit.
    const src = 'smoke-p6-g6-src-sum';
    const base = { sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '8'.repeat(16), keyHost: 'h' };
    const occ = (entryId: string, slug: string | null, field: string) => ({ entryId, sourceId: src, pageId: null, slug, field, origin: 'capture' as const, commit: null, path: null, line: null, preFieldSha256: null, createdBy: 'smoke' });
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.listSecretEntrySummaries({ sourceId: src, slug: null, limit: 10 })).toEqual([]);
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a60000000c', valueMac: '6'.repeat(64) }, 'value');
      await engine.insertSecretEntry({ ...base, id: 'ss_a6a60000000d', valueMac: '7'.repeat(64) }, 'value');
      await engine.insertSecretOccurrence(occ('ss_a6a60000000c', 'smoke-p6-g6/s1', 'title'));
      await engine.insertSecretOccurrence(occ('ss_a6a60000000c', 'smoke-p6-g6/s1', 'compiled_truth'));
      await engine.insertSecretOccurrence(occ('ss_a6a60000000c', 'smoke-p6-g6/s2', 'title'));
      const all = await engine.listSecretEntrySummaries({ sourceId: src, slug: null, limit: 10 });
      expect(all.map((r) => r.id).sort()).toEqual(['ss_a6a60000000c', 'ss_a6a60000000d']);
      const first = all.find((r) => r.id === 'ss_a6a60000000c')!;
      expect(first).toMatchObject({ source_id: src, rule: 'smoke_rule', status: 'active', occurrences: 3, slugs: ['smoke-p6-g6/s1', 'smoke-p6-g6/s2'] });
      expect(all.find((r) => r.id === 'ss_a6a60000000d')).toMatchObject({ occurrences: 0, slugs: [] });
      expect(Object.keys(first)).not.toContain('ciphertext');
      const bySlug = await engine.listSecretEntrySummaries({ sourceId: src, slug: 'smoke-p6-g6/s2', limit: 10 });
      expect(bySlug.map((r) => r.id)).toEqual(['ss_a6a60000000c']);
      expect(await engine.listSecretEntrySummaries({ sourceId: src, slug: null, limit: 1 })).toHaveLength(1);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listSecretEntrySummaries

// smoke: listSecretHoldingPages
  listSecretHoldingPages: async () => {
    // Lists the source's pages at the slugs with whether their stores hold the entry's marker; unknown slugs and other sources are left out.
    const src = 'smoke-p6-g6-src-hold';
    const id = 'ss_a6a60000000e';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const withMarker = await engine.putPage('smoke-p6-g6/holds', { type: 'note', title: 'Holds', compiled_truth: `token <REDACTED:smoke_rule:${id}> here` }, { sourceId: src });
      const clean = await engine.putPage('smoke-p6-g6/clean', { type: 'note', title: 'Clean', compiled_truth: 'nothing secret.' }, { sourceId: src });
      const rows = await engine.listSecretHoldingPages(src, ['smoke-p6-g6/holds', 'smoke-p6-g6/clean', 'smoke-p6-g6/absent'], id);
      expect(rows.map((r) => r.slug).sort()).toEqual(['smoke-p6-g6/clean', 'smoke-p6-g6/holds']);
      expect(rows.find((r) => r.slug === 'smoke-p6-g6/holds')).toEqual({ id: withMarker.id, slug: 'smoke-p6-g6/holds', segmented: false, holds: true });
      expect(rows.find((r) => r.slug === 'smoke-p6-g6/clean')).toEqual({ id: clean.id, slug: 'smoke-p6-g6/clean', segmented: false, holds: false });
      // A different entry id does not match the marker.
      const other = await engine.listSecretHoldingPages(src, ['smoke-p6-g6/holds'], 'ss_a6a6ffffffff');
      expect(other.map((r) => r.holds)).toEqual([false]);
      expect(await engine.listSecretHoldingPages('smoke-p6-g6-src-hold-none', ['smoke-p6-g6/holds'], id)).toEqual([]);
      expect(await engine.listSecretHoldingPages(src, [], id)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listSecretHoldingPages

// smoke: listSecretOccurrences
  listSecretOccurrences: async () => {
    // Lists one entry's recorded places in recording order; an entry with none (or an unknown id) lists nothing.
    const src = 'smoke-p6-g6-src-lo';
    const occ = (field: string, line: number) => ({ entryId: 'ss_a6a60000000f', sourceId: src, pageId: null, slug: 'smoke-p6-g6/lo', field, origin: 'archive' as const, commit: null, path: null, line, preFieldSha256: null, createdBy: 'smoke' });
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.insertSecretEntry({ id: 'ss_a6a60000000f', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: '9'.repeat(16), keyHost: 'h', valueMac: '8'.repeat(64) }, 'value');
      expect(await engine.listSecretOccurrences('ss_a6a60000000f')).toEqual([]);
      await engine.insertSecretOccurrence(occ('zeta', 1));
      await engine.insertSecretOccurrence(occ('alpha', 2));
      const rows = await engine.listSecretOccurrences('ss_a6a60000000f');
      expect(rows.map((r) => [r.field, r.line])).toEqual([['zeta', 1], ['alpha', 2]]);
      expect(rows[0].origin).toBe('archive');
      expect(typeof rows[0].created_at).toBe('string');
      expect(await engine.listSecretOccurrences('ss_a6a6ffffffff')).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listSecretOccurrences

// smoke: markSecretEntryAllowed
  markSecretEntryAllowed: async () => {
    // Flips an active entry to allowed (and re-dates updated_at); an unknown id changes nothing.
    const src = 'smoke-p6-g6-src-mk';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.insertSecretEntry({ id: 'ss_a6a600000010', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: 'a'.repeat(16), keyHost: 'h', valueMac: '9'.repeat(64) }, 'value');
      expect((await engine.readSecretEntry('ss_a6a600000010'))!.status).toBe('active');
      expect(await engine.markSecretEntryAllowed('ss_a6a600000010')).toBeUndefined();
      expect((await engine.readSecretEntry('ss_a6a600000010'))!.status).toBe('allowed');
      expect(await engine.markSecretEntryAllowed('ss_a6a6ffffffff')).toBeUndefined();
      expect(await engine.secretEntryExists('ss_a6a6ffffffff')).toBe(false);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: markSecretEntryAllowed

// smoke: readBackupEntryHold
  readBackupEntryHold: async () => {
    // true when the row under the id holds this (source, value MAC), false when it holds another, null when no row has the id.
    const src = 'smoke-p6-g6-src-rbh';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.insertSecretEntry({ id: 'ss_a6a600000011', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: 'b'.repeat(16), keyHost: 'h', valueMac: 'a1'.repeat(32) }, 'value');
      expect(await engine.readBackupEntryHold('ss_a6a600000011', src, 'a1'.repeat(32))).toBe(true);
      expect(await engine.readBackupEntryHold('ss_a6a600000011', src, 'a2'.repeat(32))).toBe(false);
      expect(await engine.readBackupEntryHold('ss_a6a600000011', 'smoke-p6-g6-src-rbh-other', 'a1'.repeat(32))).toBe(false);
      expect(await engine.readBackupEntryHold('ss_a6a6ffffffff', src, 'a1'.repeat(32))).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readBackupEntryHold

// smoke: readRestorePageHit
  readRestorePageHit: async () => {
    // Answers the live page's revision and whether the marker is still in its stores; no live page at the slug (absent or deleted) is null.
    const src = 'smoke-p6-g6-src-rph';
    const slug = 'smoke-p6-g6/rph';
    const marker = '<REDACTED:smoke_rule:ss_a6a600000012>';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Rph', compiled_truth: `has ${marker} inside` }, { sourceId: src });
      const hit = await engine.readRestorePageHit(src, slug, marker);
      expect(hit!.hit).toBe(true);
      expect(typeof hit!.revision).toBe('string');
      expect(hit!.revision).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect((await engine.readRestorePageHit(src, slug, '<REDACTED:smoke_rule:ss_a6a6ffffffff>'))!.hit).toBe(false);
      expect(await engine.readRestorePageHit(src, 'smoke-p6-g6/rph-absent', marker)).toBeNull();
      expect(await engine.readRestorePageHit('smoke-p6-g6-src-rph-none', slug, marker)).toBeNull();
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2', [src, slug]);
      expect(await engine.readRestorePageHit(src, slug, marker)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readRestorePageHit

// smoke: readSecretEntry
  readSecretEntry: async () => {
    // Reads the entry row as stored (ciphertext, MAC, status, timestamp text); an unknown id is null.
    const src = 'smoke-p6-g6-src-rse';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.readSecretEntry('ss_a6a600000013')).toBeNull();
      await engine.insertSecretEntry({ id: 'ss_a6a600000013', sourceId: src, rule: 'smoke_rule', ciphertext: 'ct', nonce: 'nn', tag: 'tg', keyId: 'c'.repeat(16), keyHost: 'host-x', valueMac: 'b1'.repeat(32) }, 'value');
      const row = (await engine.readSecretEntry('ss_a6a600000013'))!;
      expect(row).toMatchObject({ id: 'ss_a6a600000013', source_id: src, rule: 'smoke_rule', ciphertext: 'ct', nonce: 'nn', tag: 'tg', key_id: 'c'.repeat(16), key_host: 'host-x', value_mac: 'b1'.repeat(32), status: 'active' });
      expect(typeof row.created_at).toBe('string');
      expect(Number.isNaN(Date.parse(row.created_at))).toBe(false);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readSecretEntry

// smoke: secretEntryExists
  secretEntryExists: async () => {
    // true once an entry row has the id, false for an unknown id, and false again after it is deleted.
    const src = 'smoke-p6-g6-src-see';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.secretEntryExists('ss_a6a600000014')).toBe(false);
      await engine.insertSecretEntry({ id: 'ss_a6a600000014', sourceId: src, rule: 'smoke_rule', ciphertext: 'c', nonce: 'n', tag: 't', keyId: 'd'.repeat(16), keyHost: 'h', valueMac: 'c1'.repeat(32) }, 'any');
      expect(await engine.secretEntryExists('ss_a6a600000014')).toBe(true);
      await engine.executeRaw('DELETE FROM secret_store WHERE id = $1', ['ss_a6a600000014']);
      expect(await engine.secretEntryExists('ss_a6a600000014')).toBe(false);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: secretEntryExists

// smoke: carryConceptIncomingLinks
  carryConceptIncomingLinks: async () => {
    // Carries the listed incoming links onto the live page at the slug (answers its id and how many it inserted; a repeat inserts none); no live page there is null.
    const src = 'smoke-p6-g6-src-carry';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: src });
      const from = await mk('smoke-p6-g6/carry-from');
      const old = await mk('smoke-p6-g6/carry-old');
      const fresh = await mk('smoke-p6-g6/carry-fresh');
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, origin_page_id, origin_field) VALUES ($1, $2, 'mentions', 'ctx', $2, 'compiled_truth')`, [from.id, old.id]);
      const incoming = await engine.listConceptIncomingLinks(old.id);
      expect(incoming).toHaveLength(1);
      const out = await engine.carryConceptIncomingLinks(src, 'smoke-p6-g6/carry-fresh', incoming, old.id);
      expect(out).toEqual({ id: fresh.id, carried: 1 });
      const carried = await engine.executeRaw<{ from_page_id: number; origin_page_id: number | null; link_type: string; context: string }>(
        'SELECT from_page_id, origin_page_id, link_type, context FROM links WHERE to_page_id = $1', [fresh.id]);
      // The origin that named the old row now names the fresh row.
      expect(carried).toEqual([{ from_page_id: from.id, origin_page_id: fresh.id, link_type: 'mentions', context: 'ctx' }]);
      expect(await engine.carryConceptIncomingLinks(src, 'smoke-p6-g6/carry-fresh', incoming, old.id)).toEqual({ id: fresh.id, carried: 0 });
      expect(await engine.carryConceptIncomingLinks(src, 'smoke-p6-g6/carry-absent', incoming, old.id)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: carryConceptIncomingLinks

// smoke: isConceptStillHeld
  isConceptStillHeld: async () => {
    // A held concept tombstone is still held at its own delete instant only; another instant, a live page or an owed purge is not.
    const src = 'smoke-p6-g6-src-ish';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    let owed: string | null = null;
    try {
      const page = await engine.putPage('smoke-p6-g6/ish', { type: 'concept', title: 'Ish', compiled_truth: 'c.', frontmatter: { synthesized_by: 'synthesize_concepts-v1' } }, { sourceId: src });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [page.id]);
      await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at) SELECT 'pages', id::text, source_id, 'smoke', deleted_at FROM pages WHERE id = $1`, [page.id]);
      const held = (await engine.readHeldConcept(page.id))!;
      expect(await engine.isConceptStillHeld(page.id, held.deleted_us)).toBe(true);
      expect(await engine.isConceptStillHeld(page.id, String(BigInt(held.deleted_us) + 1n))).toBe(false);
      expect(await engine.isConceptStillHeld(999_999_999, held.deleted_us)).toBe(false);
      owed = String(page.id);
      await engine.writeOpCheckpointRecords('owed-page-purge', [{ fingerprint: owed, record: { owed: true } }]);
      expect(await engine.isConceptStillHeld(page.id, held.deleted_us)).toBe(false);
    } finally {
      if (owed) await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'owed-page-purge' AND fingerprint = $1`, [owed]);
      await engine.executeRaw(`DELETE FROM needs_rederive WHERE source_id = $1`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: isConceptStillHeld

// smoke: listConceptIncomingLinks
  listConceptIncomingLinks: async () => {
    // Lists links into the page from other live pages as row objects; self links, deleted sources and concept provenance are left out.
    const src = 'smoke-p6-g6-src-cil';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: src });
      const target = await mk('smoke-p6-g6/cil-target');
      const live = await mk('smoke-p6-g6/cil-live');
      const gone = await mk('smoke-p6-g6/cil-gone');
      const prov = await mk('smoke-p6-g6/cil-prov');
      expect(await engine.listConceptIncomingLinks(target.id)).toEqual([]);
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $4, 'mentions', 'live'), ($2, $4, 'mentions', 'gone'), ($3, $4, 'mentions', 'prov'), ($4, $4, 'mentions', 'self')`, [live.id, gone.id, prov.id, target.id]);
      await engine.executeRaw(`UPDATE links SET link_source = 'concept-provenance' WHERE from_page_id = $1 AND to_page_id = $2`, [prov.id, target.id]);
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [gone.id]);
      const rows = (await engine.listConceptIncomingLinks(target.id)) as Array<{ from_page_id: number; to_page_id: number; context: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ from_page_id: live.id, to_page_id: target.id, context: 'live' });
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listConceptIncomingLinks

// smoke: listLiveConceptMemberRevisions
  listLiveConceptMemberRevisions: async () => {
    // Lists the live pages among the slugs with their revision text (a repeated slug once); deleted or absent slugs and empty input list nothing.
    const src = 'smoke-p6-g6-src-llm';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.putPage('smoke-p6-g6/llm-a', { type: 'note', title: 'A', compiled_truth: 'a.' }, { sourceId: src });
      await engine.putPage('smoke-p6-g6/llm-dead', { type: 'note', title: 'D', compiled_truth: 'd.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g6/llm-dead'`, [src]);
      const rows = await engine.listLiveConceptMemberRevisions(src, ['smoke-p6-g6/llm-a', 'smoke-p6-g6/llm-a', 'smoke-p6-g6/llm-dead', 'smoke-p6-g6/llm-none']);
      expect(rows).toHaveLength(1);
      expect(rows[0].slug).toBe('smoke-p6-g6/llm-a');
      expect(rows[0].revision).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect(await engine.listLiveConceptMemberRevisions('smoke-p6-g6-src-llm-none', ['smoke-p6-g6/llm-a'])).toEqual([]);
      expect(await engine.listLiveConceptMemberRevisions(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listLiveConceptMemberRevisions

// smoke: lockHeldConcept
  lockHeldConcept: async () => {
    // Locks the tombstone only while it is held at the given delete instant under the same source and slug; anything else answers false.
    const src = 'smoke-p6-g6-src-lhc';
    const slug = 'smoke-p6-g6/lhc';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const live = await engine.putPage(slug, { type: 'concept', title: 'Lhc', compiled_truth: 'c.', frontmatter: { synthesized_by: 'synthesize_concepts-v1' } }, { sourceId: src });
      expect(await engine.lockHeldConcept(live.id, src, slug, '1')).toBe(false); // not a tombstone
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [live.id]);
      await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at) SELECT 'pages', id::text, source_id, 'smoke', deleted_at FROM pages WHERE id = $1`, [live.id]);
      const held = (await engine.readHeldConcept(live.id))!;
      expect(await engine.lockHeldConcept(live.id, src, slug, held.deleted_us)).toBe(true);
      expect(await engine.lockHeldConcept(live.id, src, slug, String(BigInt(held.deleted_us) - 1n))).toBe(false);
      expect(await engine.lockHeldConcept(live.id, src, 'smoke-p6-g6/lhc-other', held.deleted_us)).toBe(false);
      expect(await engine.lockHeldConcept(live.id, 'smoke-p6-g6-src-lhc-other', slug, held.deleted_us)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM needs_rederive WHERE source_id = $1`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: lockHeldConcept

// smoke: lockLiveConceptMembers
  lockLiveConceptMembers: async () => {
    // Counts the members that are live at the revision given; a wrong revision, a deleted page or no members count 0.
    const src = 'smoke-p6-g6-src-llcm';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.putPage('smoke-p6-g6/llcm-a', { type: 'note', title: 'A', compiled_truth: 'a.' }, { sourceId: src });
      await engine.putPage('smoke-p6-g6/llcm-b', { type: 'note', title: 'B', compiled_truth: 'b.' }, { sourceId: src });
      const revs = await engine.listLiveConceptMemberRevisions(src, ['smoke-p6-g6/llcm-a', 'smoke-p6-g6/llcm-b']);
      expect(revs).toHaveLength(2);
      expect(await engine.lockLiveConceptMembers(src, revs)).toBe(2);
      expect(await engine.lockLiveConceptMembers(src, [{ slug: revs[0].slug, revision: '00000000-0000-4000-8000-000000000000' }, revs[1]])).toBe(1);
      expect(await engine.lockLiveConceptMembers(src, [])).toBe(0);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g6/llcm-a'`, [src]);
      expect(await engine.lockLiveConceptMembers(src, revs)).toBe(1);
      expect(await engine.lockLiveConceptMembers('smoke-p6-g6-src-llcm-none', revs)).toBe(0);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: lockLiveConceptMembers

// smoke: readHeldConcept
  readHeldConcept: async () => {
    // A synthesized concept tombstone with an open needs_rederive mark reads its delete instant (microsecond text); a live page, a missing id or a lapsed mark read null.
    const src = 'smoke-p6-g6-src-rhc';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.readHeldConcept(999_999_999)).toBeNull();
      const page = await engine.putPage('smoke-p6-g6/rhc', { type: 'concept', title: 'Rhc', compiled_truth: 'c.', frontmatter: { synthesized_by: 'synthesize_concepts-v1' } }, { sourceId: src });
      expect(await engine.readHeldConcept(page.id)).toBeNull(); // live
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [page.id]);
      expect(await engine.readHeldConcept(page.id)).toBeNull(); // no rederive mark
      await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason, marked_at) SELECT 'pages', id::text, source_id, 'smoke', deleted_at FROM pages WHERE id = $1`, [page.id]);
      const held = await engine.readHeldConcept(page.id);
      expect(held!.deleted_us).toMatch(/^\d{14,}$/);
      const [check] = await engine.executeRaw<{ us: string }>('SELECT floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS us FROM pages WHERE id = $1', [page.id]);
      expect(held!.deleted_us).toBe(check.us);
      await engine.executeRaw(`UPDATE needs_rederive SET marked_at = marked_at - interval '1 second' WHERE source_id = $1`, [src]);
      expect(await engine.readHeldConcept(page.id)).toBeNull(); // the mark no longer sits at the delete
    } finally {
      await engine.executeRaw(`DELETE FROM needs_rederive WHERE source_id = $1`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readHeldConcept

// smoke: readTombstoneWindow
  readTombstoneWindow: async () => {
    // A tombstone's recovery window ends at its delete plus the hours (UTC, to the second) and says whether that passed; a live or missing page is null.
    const src = 'smoke-p6-g6-src-rtw';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/rtw', { type: 'note', title: 'Rtw', compiled_truth: 'c.' }, { sourceId: src });
      expect(await engine.readTombstoneWindow(page.id, 24)).toBeNull();
      await engine.executeRaw(`UPDATE pages SET deleted_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [page.id]);
      expect(await engine.readTombstoneWindow(page.id, 24)).toEqual({ until: '2020-01-02T00:00:00Z', past: true });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [page.id]);
      const open = (await engine.readTombstoneWindow(page.id, 100_000))!;
      expect(open.past).toBe(false);
      expect(open.until).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      expect(await engine.readTombstoneWindow(999_999_999, 24)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readTombstoneWindow

// smoke: countDefaultSourceFiles
  countDefaultSourceFiles: async () => {
    // Counts the default source's live pages and, of those, the ones backed by a source path; a deleted page leaves both counts.
    const slug = 'smoke-p6-g6/cdsf';
    const before = await engine.countDefaultSourceFiles();
    expect(before.live).toBeGreaterThanOrEqual(3); // the seeded pages
    expect(before.file_backed).toBeLessThanOrEqual(before.live);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Cdsf', compiled_truth: 'c.' });
      expect(await engine.countDefaultSourceFiles()).toEqual({ live: before.live + 1, file_backed: before.file_backed });
      await engine.executeRaw(`UPDATE pages SET source_path = 'smoke-p6-g6/cdsf.md' WHERE source_id = 'default' AND slug = $1`, [slug]);
      expect(await engine.countDefaultSourceFiles()).toEqual({ live: before.live + 1, file_backed: before.file_backed + 1 });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = $1`, [slug]);
      expect(await engine.countDefaultSourceFiles()).toEqual(before);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
    }
  },
// end smoke: countDefaultSourceFiles

// smoke: hasGuestSource
  hasGuestSource: async () => {
    // false while no source is a guest; true once a source's config marks it a guest, and false again when that source is gone.
    const src = 'smoke-p6-g6-src-guest';
    expect(await engine.hasGuestSource()).toBe(false);
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"guest": true}'::jsonb)`, [src]);
      expect(await engine.hasGuestSource()).toBe(true);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
    expect(await engine.hasGuestSource()).toBe(false);
  },
// end smoke: hasGuestSource

// smoke: listActiveSourceIds
  listActiveSourceIds: async () => {
    // Lists the ids of the sources that are not archived, in byte order; an archived source drops out.
    const [a, b] = ['smoke-p6-g6-src-act-a', 'smoke-p6-g6-src-act-b'];
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [a, b]);
      const ids = (await engine.listActiveSourceIds()).map((r) => r.id);
      expect(ids).toContain('default');
      expect(ids).toContain(a);
      expect(ids).toContain(b);
      expect(ids.indexOf(a)).toBeLessThan(ids.indexOf(b));
      expect(ids).toEqual([...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
      await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [a]);
      const after = (await engine.listActiveSourceIds()).map((r) => r.id);
      expect(after).not.toContain(a);
      expect(after).toContain(b);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [a, b]);
    }
  },
// end smoke: listActiveSourceIds

// smoke: listCheckoutRoots
  listCheckoutRoots: async () => {
    // Lists live sources' roots with their ids, plus the roots this host's worktree bindings hold (no id); an archived source's root and another host's binding are left out.
    const [live, dead] = ['smoke-p6-g6-src-root-live', 'smoke-p6-g6-src-root-dead'];
    const hostId = '00000000-0000-4000-8000-0000000006a1';
    const worktreeId = '00000000-0000-4000-8000-0000000006a2';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, '/smoke-p6-g6/live'), ($2, $2, '/smoke-p6-g6/dead')`, [live, dead]);
      await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [dead]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id) VALUES ($1)', [worktreeId]);
      await engine.executeRaw(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path) VALUES ($1, $2, '/smoke-p6-g6/host', '/smoke-p6-g6/coord')`, [worktreeId, hostId]);
      const mine = (rows: Array<{ root: string; source_id: string | null }>) => rows.filter((r) => r.root.startsWith('/smoke-p6-g6/')).sort((x, y) => (x.root < y.root ? -1 : 1));
      expect(mine(await engine.listCheckoutRoots(hostId))).toEqual([{ root: '/smoke-p6-g6/host', source_id: null }, { root: '/smoke-p6-g6/live', source_id: live }]);
      // Another host (or none) holds no worktree root.
      expect(mine(await engine.listCheckoutRoots(null))).toEqual([{ root: '/smoke-p6-g6/live', source_id: live }]);
    } finally {
      await engine.executeRaw('DELETE FROM persistence_host_bindings WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [live, dead]);
    }
  },
// end smoke: listCheckoutRoots

// smoke: listGuestSourceRows
  listGuestSourceRows: async () => {
    // Lists the sources whose config says guest or that have a guest_sources row (with its writers and ceiling), by id; ordinary sources are left out.
    const [marked, rowed, plain] = ['smoke-p6-g6-src-gr-a', 'smoke-p6-g6-src-gr-b', 'smoke-p6-g6-src-gr-c'];
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"guest": true}'::jsonb), ($2, $2, '{}'::jsonb), ($3, $3, '{}'::jsonb)`, [marked, rowed, plain]);
      await engine.executeRaw(`INSERT INTO guest_sources (source_id, writers, trust_ceiling) VALUES ($1, ARRAY['alice','bob'], 'external_untrusted')`, [rowed]);
      const rows = (await engine.listGuestSourceRows()).filter((r) => r.id.startsWith('smoke-p6-g6-src-gr-'));
      expect(rows.map((r) => r.id)).toEqual([marked, rowed]);
      expect(rows[0]).toMatchObject({ id: marked, local_path: null, writers: null, ceiling: null });
      expect(rows[1]).toMatchObject({ id: rowed, writers: ['alice', 'bob'], ceiling: 'external_untrusted' });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2, $3)', [marked, rowed, plain]);
    }
  },
// end smoke: listGuestSourceRows

// smoke: listPendingRoster
  listPendingRoster: async () => {
    // Lists live sources that have a path or a worktree binding (with the root this host reads), by id; sourceIds confines it and an archived source is left out.
    const [pathy, bound, dead, bare] = ['smoke-p6-g6-src-pr-a', 'smoke-p6-g6-src-pr-b', 'smoke-p6-g6-src-pr-c', 'smoke-p6-g6-src-pr-d'];
    const hostId = '00000000-0000-4000-8000-0000000006b1';
    const worktreeId = '00000000-0000-4000-8000-0000000006b2';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, '/smoke-p6-g6/pr-a'), ($2, $2, NULL), ($3, $3, '/smoke-p6-g6/pr-c'), ($4, $4, NULL)`, [pathy, bound, dead, bare]);
      await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [dead]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id) VALUES ($1)', [worktreeId]);
      await engine.executeRaw(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path) VALUES ($1, $2, '/smoke-p6-g6/pr-b-host', '/smoke-p6-g6/coord')`, [worktreeId, hostId]);
      await engine.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id) SELECT id, incarnation, $2 FROM sources WHERE id = $1`, [bound, worktreeId]);
      const ids = [pathy, bound, dead, bare];
      const rows = await engine.listPendingRoster(ids, hostId);
      expect(rows.map((r) => [r.id, r.managed, r.root])).toEqual([[pathy, false, '/smoke-p6-g6/pr-a'], [bound, true, '/smoke-p6-g6/pr-b-host']]);
      // Another host reads the bound source at no root.
      const other = await engine.listPendingRoster([bound], null);
      expect(other.map((r) => [r.id, r.managed, r.root])).toEqual([[bound, true, null]]);
      // null reads every live source: the unconfined list holds both of mine.
      const all = (await engine.listPendingRoster(null, hostId)).map((r) => r.id);
      expect(all).toContain(pathy);
      expect(all).toContain(bound);
      expect(all).not.toContain(dead);
      expect(await engine.listPendingRoster([], hostId)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM persistence_source_bindings WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_host_bindings WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2, $3, $4)', [pathy, bound, dead, bare]);
    }
  },
// end smoke: listPendingRoster

// smoke: listStoredTimelineRows
  listStoredTimelineRows: async () => {
    // Lists a page's stored timeline rows (date as YYYY-MM-DD, summary, detail, source) scoped to the source and slug; a page without rows or an unknown slug lists none.
    const src = 'smoke-p6-g6-src-tl';
    const slug = 'smoke-p6-g6/tl';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      await engine.putPage(slug, { type: 'note', title: 'Tl', compiled_truth: 'c.' }, { sourceId: src });
      expect(await engine.listStoredTimelineRows(src, slug)).toEqual([]);
      expect(await engine.addTimelineEntry(slug, { date: '2024-03-05', source: 'smoke', summary: 'Did a thing', detail: 'with detail' }, { sourceId: src })).toBe(true);
      const rows = await engine.listStoredTimelineRows(src, slug);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ date: '2024-03-05', source: 'smoke', summary: 'Did a thing', detail: 'with detail' });
      expect(typeof rows[0].id).toBe('number');
      expect(await engine.listStoredTimelineRows(src, 'smoke-p6-g6/tl-absent')).toEqual([]);
      expect(await engine.listStoredTimelineRows('default', slug)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listStoredTimelineRows

// smoke: readRetainedSources
  readRetainedSources: async () => {
    // Answers the sources among the ids that a worktree binding ties to a request holding recovery work, in byte order; empty input and unbound sources answer [].
    const [held, quiet] = ['smoke-p6-g6-src-ret-a', 'smoke-p6-g6-src-ret-b'];
    const worktreeId = '00000000-0000-4000-8000-0000000006c1';
    expect(await engine.readRetainedSources([])).toEqual([]);
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [held, quiet]);
      expect(await engine.readRetainedSources([held, quiet])).toEqual([]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id) VALUES ($1)', [worktreeId]);
      await engine.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id) SELECT id, incarnation, $2 FROM sources WHERE id = $1`, [held, worktreeId]);
      expect(await engine.readRetainedSources([held, quiet])).toEqual([]); // bound, but no recovery request yet
      await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, recovery)
        SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g6/ret', $2, 'd', '{}'::jsonb, 0, 0, '{"k":1}'::jsonb FROM sources WHERE id = $1`, [held, worktreeId]);
      expect(await engine.readRetainedSources([quiet, held])).toEqual([held]);
      expect(await engine.readRetainedSources([quiet])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM persistence_requests WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_source_bindings WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [held, quiet]);
    }
  },
// end smoke: readRetainedSources

// smoke: detachFenceFactRows
  detachFenceFactRows: async () => {
    // Clears the fence row number of exactly the named facts (they keep existing); empty input detaches nothing.
    const src = 'smoke-p6-g6-src-det';
    const slug = 'smoke-p6-g6/det';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 det one', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 det two', source: 'smoke-p6-g6', row_num: 2, source_markdown_slug: slug },
      ], { source_id: src });
      expect(await engine.detachFenceFactRows([])).toBeUndefined();
      expect((await engine.listOccupiedFenceRowNums(src, slug)).sort()).toEqual([1, 2]);
      expect(await engine.detachFenceFactRows([ids[0]])).toBeUndefined();
      expect(await engine.listOccupiedFenceRowNums(src, slug)).toEqual([2]);
      const rows = await engine.executeRaw<{ id: string; row_num: number | null }>('SELECT id, row_num FROM facts WHERE source_id = $1 ORDER BY id', [src]);
      expect(rows.map((r) => [Number(r.id), r.row_num])).toEqual([[ids[0], null], [ids[1], 2]]);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: detachFenceFactRows

// smoke: listFactsAboveWriter
  listFactsAboveWriter: async () => {
    // Lists the page's live positioned facts ranked above the transaction's declared writer tier; nothing is above an undeclared writer, and expired or detached rows never count.
    const src = 'smoke-p6-g6-src-faw';
    const slug = 'smoke-p6-g6/faw';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 faw one', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 faw two', source: 'smoke-p6-g6', row_num: 2, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 faw three', source: 'smoke-p6-g6', row_num: 3, source_markdown_slug: slug },
      ], { source_id: src });
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [ids[1]]);
      await engine.detachFenceFactRows([ids[2]]);
      expect(await engine.listFactsAboveWriter(src, slug)).toEqual([]); // stored `unknown` is not above an undeclared (`unknown`) writer
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        expect(await tx.listFactsAboveWriter(src, slug)).toEqual([{ id: ids[0], trust_tier: 'unknown' }]);
        expect(await tx.listFactsAboveWriter(src, 'smoke-p6-g6/faw-other')).toEqual([]);
      });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listFactsAboveWriter

// smoke: listFenceFactRows
  listFenceFactRows: async () => {
    // Under a lower declared writer, lists the page's live fence rows the incoming fence does not restate as they are (above: true); an undeclared writer holds none, and a restated row is left out.
    const src = 'smoke-p6-g6-src-ffr';
    const slug = 'smoke-p6-g6/ffr';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 ffr one', source: 'smoke-p6-g6', visibility: 'private', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ffr two', source: 'smoke-p6-g6', visibility: 'private', row_num: 2, source_markdown_slug: slug },
      ], { source_id: src });
      const incoming = JSON.stringify([{ row_num: 1, fact: 'smoke-p6-g6 ffr one', visibility: 'private' }]);
      const target = { sourceId: src, slug, incoming };
      expect(await engine.listFenceFactRows(target)).toEqual([]);
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        // Row 1 is restated unchanged; row 2 is not stated and sits above the writer.
        const rows = await tx.listFenceFactRows(target);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id: ids[1], row_num: 2, fact: 'smoke-p6-g6 ffr two', visibility: 'private', trust_tier: 'unknown', above: true, opened: false });
        const none = await tx.listFenceFactRows({ ...target, incoming: JSON.stringify([]) });
        expect(none.map((r) => r.row_num)).toEqual([1, 2]);
        expect(await tx.listFenceFactRows({ ...target, slug: 'smoke-p6-g6/ffr-other' })).toEqual([]);
      });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listFenceFactRows

// smoke: listGuardedTakeRows
  listGuardedTakeRows: async () => {
    // Under a lower declared writer, lists the takes a batch would remove, replace or deactivate, by page and row; an empty batch or an undeclared writer reads none.
    const slug = 'smoke-p6-g6/gtr';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Gtr', compiled_truth: 'c.' });
      await engine.addTakesBatch([1, 2, 3].map((n) => ({ page_id: page.id, row_num: n, claim: `smoke-p6-g6 gtr ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
      const takes = await engine.listTakes({ page_id: page.id });
      const idOf = (row: number) => takes.find((t) => t.row_num === row)!.id;
      const q = {
        incoming: [
          { page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 gtr changed', kind: 'take', holder: 'world', active: true },
          { page_id: page.id, row_num: 3, claim: 'smoke-p6-g6 gtr 3', kind: 'take', holder: 'world', active: false },
        ],
        gone: [{ page_id: page.id, row_num: 2 }],
      };
      expect(await engine.listGuardedTakeRows({ incoming: [], gone: [] })).toEqual([]);
      expect(await engine.listGuardedTakeRows(q)).toEqual([]);
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        expect(await tx.listGuardedTakeRows(q)).toEqual([
          { id: idOf(1), page_id: page.id, row_num: 1, trust_tier: 'unknown', change: 'replaced' },
          { id: idOf(2), page_id: page.id, row_num: 2, trust_tier: 'unknown', change: 'removed' },
          { id: idOf(3), page_id: page.id, row_num: 3, trust_tier: 'unknown', change: 'deactivated' },
        ]);
        // A row the batch restates unchanged is not listed.
        expect(await tx.listGuardedTakeRows({ incoming: [{ page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 gtr 1', kind: 'take', holder: 'world', active: true }], gone: [] })).toEqual([]);
      });
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', ['default', slug]);
    }
  },
// end smoke: listGuardedTakeRows

// smoke: listHeldRows
  listHeldRows: async () => {
    // Lists the page's take or timeline rows ranked above the named writer (id order, with the stored tier); an equal or higher writer, other ids, no ids and an unknown table list nothing or refuse.
    const slug = 'smoke-p6-g6/hr';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Hr', compiled_truth: 'c.' });
      await engine.addTakesBatch([1, 2].map((n) => ({ page_id: page.id, row_num: n, claim: `smoke-p6-g6 hr ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
      const ids = (await engine.listTakes({ page_id: page.id })).map((t) => t.id).sort((a, b) => a - b);
      const q = { table: 'takes' as const, pageId: page.id, ids };
      expect(await engine.listHeldRows({ ...q, writer: 'external_untrusted' })).toEqual(ids.map((id) => ({ id, trust_tier: 'unknown' })));
      expect(await engine.listHeldRows({ ...q, writer: 'unknown' })).toEqual([]);
      expect(await engine.listHeldRows({ ...q, writer: 'user_confirmed' })).toEqual([]);
      expect(await engine.listHeldRows({ ...q })).toEqual([]); // the undeclared writer is `unknown`
      expect(await engine.listHeldRows({ ...q, ids: [ids[0]], writer: 'external_untrusted' })).toEqual([{ id: ids[0], trust_tier: 'unknown' }]);
      expect(await engine.listHeldRows({ ...q, pageId: page.id + 999_999, writer: 'external_untrusted' })).toEqual([]);
      expect(await engine.listHeldRows({ ...q, ids: [], writer: 'external_untrusted' })).toEqual([]);
      await engine.addTimelineEntry(slug, { date: '2024-01-02', source: 'smoke', summary: 'hr entry' });
      const [entry] = await engine.executeRaw<{ id: string }>('SELECT id FROM timeline_entries WHERE page_id = $1', [page.id]);
      expect(await engine.listHeldRows({ table: 'timeline_entries', pageId: page.id, ids: [Number(entry.id)], writer: 'external_untrusted' })).toEqual([{ id: Number(entry.id), trust_tier: 'unknown' }]);
      await expect(engine.listHeldRows({ table: 'pages' as unknown as 'takes', pageId: page.id, ids })).rejects.toThrow(/unknown table/);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', ['default', slug]);
    }
  },
// end smoke: listHeldRows

// smoke: listOccupiedFenceRowNums
  listOccupiedFenceRowNums: async () => {
    // Lists the row numbers of the page's live positioned facts; expired, detached and other-page rows do not hold a number.
    const src = 'smoke-p6-g6-src-ofr';
    const slug = 'smoke-p6-g6/ofr';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      expect(await engine.listOccupiedFenceRowNums(src, slug)).toEqual([]);
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 ofr one', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ofr two', source: 'smoke-p6-g6', row_num: 2, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ofr three', source: 'smoke-p6-g6', row_num: 3, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ofr four', source: 'smoke-p6-g6', row_num: 4, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 ofr other', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: 'smoke-p6-g6/ofr-other' },
      ], { source_id: src });
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [ids[1]]);
      await engine.detachFenceFactRows([ids[2]]);
      expect((await engine.listOccupiedFenceRowNums(src, slug)).sort()).toEqual([1, 4]);
      expect(await engine.listOccupiedFenceRowNums('smoke-p6-g6-src-ofr-none', slug)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listOccupiedFenceRowNums

// smoke: listTrustedPrivateCopies
  listTrustedPrivateCopies: async () => {
    // For a world restatement, finds the page's narrower copy ranked above the writer (the declared tier); an undeclared writer finds none, and a live world fact stating the claim hides the copy.
    const src = 'smoke-p6-g6-src-tpc';
    const slug = 'smoke-p6-g6/tpc';
    const restated = [{ row_num: 7, fact: 'smoke-p6-g6 tpc claim', entity: null }];
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 tpc claim', source: 'smoke-p6-g6', visibility: 'private', row_num: 1, source_markdown_slug: slug },
      ], { source_id: src });
      expect(await engine.listTrustedPrivateCopies(src, slug, restated)).toEqual([]);
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        expect(await tx.listTrustedPrivateCopies(src, slug, restated)).toEqual([{ row_num: 7, id: ids[0], visibility: 'private', trust_tier: 'unknown' }]);
        expect(await tx.listTrustedPrivateCopies(src, slug, [])).toEqual([]);
        expect(await tx.listTrustedPrivateCopies(src, slug, [{ row_num: 7, fact: 'smoke-p6-g6 tpc other', entity: null }])).toEqual([]);
      });
      // A live world fact of the page that states the claim means nothing is left to widen.
      await engine.insertFacts([{ fact: 'smoke-p6-g6 tpc claim', source: 'smoke-p6-g6', visibility: 'world', row_num: 2, source_markdown_slug: slug }], { source_id: src });
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.write_trust_tier', 'external_untrusted', true)`);
        expect(await tx.listTrustedPrivateCopies(src, slug, restated)).toEqual([]);
      });
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listTrustedPrivateCopies

// smoke: moveGuardedFenceRows
  moveGuardedFenceRows: async () => {
    // Moves each named fact to its new row number and visibility in one statement; other facts stay and an empty batch moves nothing.
    const src = 'smoke-p6-g6-src-mov';
    const slug = 'smoke-p6-g6/mov';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 mov one', source: 'smoke-p6-g6', visibility: 'private', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 mov two', source: 'smoke-p6-g6', visibility: 'private', row_num: 2, source_markdown_slug: slug },
      ], { source_id: src });
      expect(await engine.moveGuardedFenceRows([])).toBeUndefined();
      expect((await engine.listOccupiedFenceRowNums(src, slug)).sort()).toEqual([1, 2]);
      await engine.moveGuardedFenceRows([{ id: ids[0], row_num: 9, visibility: 'world' }]);
      const rows = await engine.executeRaw<{ id: string; row_num: number; visibility: string }>('SELECT id, row_num, visibility FROM facts WHERE source_id = $1 ORDER BY id', [src]);
      expect(rows.map((r) => [Number(r.id), r.row_num, r.visibility])).toEqual([[ids[0], 9, 'world'], [ids[1], 2, 'private']]);
      expect(await engine.readLiveFenceFactAt(src, slug, 9)).toMatchObject({ id: ids[0] });
      expect(await engine.readLiveFenceFactAt(src, slug, 1)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: moveGuardedFenceRows

// smoke: readLiveFenceFactAt
  readLiveFenceFactAt: async () => {
    // Answers the id and stored tier of the page's live fact at a row number; an empty position, an expired row or another page is null.
    const src = 'smoke-p6-g6-src-rlf';
    const slug = 'smoke-p6-g6/rlf';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g6 rlf one', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug },
        { fact: 'smoke-p6-g6 rlf two', source: 'smoke-p6-g6', row_num: 2, source_markdown_slug: slug },
      ], { source_id: src });
      expect(await engine.readLiveFenceFactAt(src, slug, 1)).toEqual({ id: ids[0], trust_tier: 'unknown' });
      expect(await engine.readLiveFenceFactAt(src, slug, 3)).toBeNull();
      expect(await engine.readLiveFenceFactAt(src, 'smoke-p6-g6/rlf-other', 1)).toBeNull();
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [ids[1]]);
      expect(await engine.readLiveFenceFactAt(src, slug, 2)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readLiveFenceFactAt

// smoke: readTierProjectionPage
  readTierProjectionPage: async () => {
    // Names the page whose chunks render a row (a take's page, a fact's markdown page, the page itself); a fact with no markdown page, a missing row or an unknown table is null or refused.
    const src = 'smoke-p6-g6-src-rtp';
    const slug = 'smoke-p6-g6/rtp';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const { ids } = await engine.insertFacts([{ fact: 'smoke-p6-g6 rtp fence', source: 'smoke-p6-g6', row_num: 1, source_markdown_slug: slug }], { source_id: src });
      const loose = await engine.insertFact({ fact: 'smoke-p6-g6 rtp loose', source: 'smoke-p6-g6' }, { source_id: src });
      expect(await engine.readTierProjectionPage('facts', ids[0])).toEqual({ source_id: src, slug });
      expect(await engine.readTierProjectionPage('facts', loose.id)).toBeNull();
      expect(await engine.readTierProjectionPage('facts', 999_999_999)).toBeNull();
      // Read-only on the seeded rows: a take of fund-a and fund-a itself.
      expect(await engine.readTierProjectionPage('takes', fundATakeId)).toEqual({ source_id: 'default', slug: 'wiki/vc/fund-a' });
      expect(await engine.readTierProjectionPage('pages', fundAPageId)).toEqual({ source_id: 'default', slug: 'wiki/vc/fund-a' });
      await expect(engine.readTierProjectionPage('links' as unknown as 'facts', 1)).rejects.toThrow(/unknown table/);
    } finally {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readTierProjectionPage

// smoke: restorePageTrust
  restorePageTrust: async () => {
    // Writes the page's trust tier and write origin back (a null origin clears it); raising the tier without the owner's promotion is refused by the trigger and leaves the page as it was.
    const src = 'smoke-p6-g6-src-rpt';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/rpt', { type: 'note', title: 'Rpt', compiled_truth: 'c.' }, { sourceId: src });
      const read = () => engine.executeRaw<{ trust_tier: string; write_origin: unknown }>('SELECT trust_tier, write_origin FROM pages WHERE id = $1', [page.id]);
      expect((await read())[0].trust_tier).toBe('unknown');
      expect(await engine.restorePageTrust({ pageId: page.id, trustTier: 'external_untrusted', writeOrigin: '{"smoke":"g6"}' })).toBeUndefined();
      expect(await read()).toEqual([{ trust_tier: 'external_untrusted', write_origin: { smoke: 'g6' } }]);
      await engine.restorePageTrust({ pageId: page.id, trustTier: 'external_untrusted', writeOrigin: null });
      expect((await read())[0].write_origin).toBeNull();
      await expect(engine.restorePageTrust({ pageId: page.id, trustTier: 'user_confirmed', writeOrigin: null })).rejects.toThrow(/trust_raise_refused/);
      expect((await read())[0].trust_tier).toBe('external_untrusted');
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: restorePageTrust

// smoke: listBeliefCarrierEvents
  listBeliefCarrierEvents: async () => {
    // Lists the source's fact, take and link events after the cursor that carry a context or resolution source, in id order; page events and empty carriers are left out.
    const src = 'smoke-p6-g6-bel-car';
    const ev = async (o: { key: string; kind?: string; subject?: string; lifetime?: string | null; value?: unknown; hash?: string | null; prior?: string | null; fp?: string | null; purged?: boolean }) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash, purged)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, $7::text::jsonb, $8, $9, $10) RETURNING id`,
        [`${src}:${o.key}`, src, o.lifetime ?? null, o.kind ?? 'fact', o.subject ?? o.key, o.fp ?? null, o.value === undefined ? null : JSON.stringify(o.value), o.hash ?? null, o.prior ?? null, o.purged ?? false]))[0].id);
    try {
      const f = await ev({ key: 'f', kind: 'fact', value: { context: 'ctx one' } });
      const t = await ev({ key: 't', kind: 'take', value: { resolved_source: 'src two' } });
      const l = await ev({ key: 'l', kind: 'link', value: { context: 'ctx three' } });
      await ev({ key: 'p', kind: 'page', value: { context: 'ignored page' } });
      await ev({ key: 'e', kind: 'fact', value: { context: '' } });
      await ev({ key: 'n', kind: 'fact', value: null });
      const rows = await engine.listBeliefCarrierEvents(src, 0);
      expect(rows.map((r) => Number(r.id))).toEqual([f, t, l]);
      expect(rows[0]).toMatchObject({ subject_kind: 'fact', subject_key: 'f', context: 'ctx one', resolved_source: null });
      expect(rows[1]).toMatchObject({ subject_kind: 'take', context: null, resolved_source: 'src two' });
      expect((await engine.listBeliefCarrierEvents(src, f)).map((r) => Number(r.id))).toEqual([t, l]);
      expect(await engine.listBeliefCarrierEvents(src, l)).toEqual([]);
      expect(await engine.listBeliefCarrierEvents('smoke-p6-g6-bel-car-none', 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: listBeliefCarrierEvents

// smoke: listBeliefQuotingRows
  listBeliefQuotingRows: async () => {
    // Lists the source's live rows after the cursor whose carrying field is non-empty (a fact's context, a take's resolution source, a link's context), in id order; expired or empty rows and other sources are left out.
    const src = 'smoke-p6-g6-src-quo';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: src });
      const page = await mk('smoke-p6-g6/quo');
      const other = await mk('smoke-p6-g6/quo-other');
      // facts: an unexpired fact with a context counts; an expired one and one without a context do not.
      const live = await engine.insertFact({ fact: 'smoke-p6-g6 quo live', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/quo', context: 'quoted context' }, { source_id: src });
      const dead = await engine.insertFact({ fact: 'smoke-p6-g6 quo dead', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/quo', context: 'old context' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g6 quo bare', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/quo' }, { source_id: src });
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [dead.id]);
      const facts = await engine.listBeliefQuotingRows('facts', src, 0);
      expect(facts.map((r) => [Number(r.id), r.slug, r.text])).toEqual([[live.id, 'smoke-p6-g6/quo', 'quoted context']]);
      expect(await engine.listBeliefQuotingRows('facts', src, live.id)).toEqual([]);
      // takes: only a take with a resolution source.
      await engine.addTakesBatch([1, 2].map((n) => ({ page_id: page.id, row_num: n, claim: `smoke-p6-g6 quo ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
      await engine.executeRaw(`UPDATE takes SET resolved_source = 'resolved by smoke' WHERE page_id = $1 AND row_num = 1`, [page.id]);
      const takes = await engine.listBeliefQuotingRows('takes', src, 0);
      expect(takes.map((r) => [r.slug, r.text])).toEqual([['smoke-p6-g6/quo', 'resolved by smoke']]);
      // links: only a link with a context, named by its from page.
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $2, 'mentions', 'link context'), ($2, $1, 'mentions', '')`, [page.id, other.id]);
      const links = await engine.listBeliefQuotingRows('links', src, 0);
      expect(links.map((r) => [r.slug, r.text])).toEqual([['smoke-p6-g6/quo', 'link context']]);
      expect(await engine.listBeliefQuotingRows('links', 'smoke-p6-g6-src-quo-none', 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listBeliefQuotingRows

// smoke: listDerivedStreamSlugs
  listDerivedStreamSlugs: async () => {
    // Maps fact, take and page ids of the source to their stream refs and slugs; ids of another source or no ids list nothing.
    const src = 'smoke-p6-g6-src-dss';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/dss', { type: 'note', title: 'Dss', compiled_truth: 'body.' }, { sourceId: src });
      const fact = await engine.insertFact({ fact: 'smoke-p6-g6 dss fact', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/dss-entity' }, { source_id: src });
      await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 dss take', kind: 'take', holder: 'world', weight: 0.5 }]);
      const take = (await engine.listTakes({ page_id: page.id }))[0];
      const rows = await engine.listDerivedStreamSlugs(src, [fact.id], [take.id], [page.id]);
      expect([...rows].sort((a, b) => (a.ref < b.ref ? -1 : 1))).toEqual([
        { ref: `facts:${fact.id}`, slug: 'smoke-p6-g6/dss-entity' },
        { ref: `pages:${page.id}`, slug: 'smoke-p6-g6/dss' },
        { ref: `takes:${take.id}`, slug: 'smoke-p6-g6/dss' },
      ]);
      expect(await engine.listDerivedStreamSlugs('smoke-p6-g6-src-dss-none', [fact.id], [take.id], [page.id])).toEqual([]);
      expect(await engine.listDerivedStreamSlugs(src, [], [], [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listDerivedStreamSlugs

// smoke: listKnownBeliefSubjectKeys
  listKnownBeliefSubjectKeys: async () => {
    // Answers the subject keys among the given ones that have an event in the source, each once; other sources' events and no keys answer none.
    const src = 'smoke-p6-g6-bel-key';
    const ev = async (o: { key: string; kind?: string; subject?: string; lifetime?: string | null; value?: unknown; hash?: string | null; prior?: string | null; fp?: string | null; purged?: boolean }) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash, purged)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, $7::text::jsonb, $8, $9, $10) RETURNING id`,
        [`${src}:${o.key}`, src, o.lifetime ?? null, o.kind ?? 'fact', o.subject ?? o.key, o.fp ?? null, o.value === undefined ? null : JSON.stringify(o.value), o.hash ?? null, o.prior ?? null, o.purged ?? false]))[0].id);
    try {
      await ev({ key: 'a1', subject: 'subject-a' });
      await ev({ key: 'a2', subject: 'subject-a' });
      await ev({ key: 'b1', subject: 'subject-b' });
      expect((await engine.listKnownBeliefSubjectKeys(src, ['subject-a', 'subject-b', 'subject-none'])).sort()).toEqual(['subject-a', 'subject-b']);
      expect(await engine.listKnownBeliefSubjectKeys(src, ['subject-a'])).toEqual(['subject-a']);
      expect(await engine.listKnownBeliefSubjectKeys('smoke-p6-g6-bel-key-none', ['subject-a'])).toEqual([]);
      expect(await engine.listKnownBeliefSubjectKeys(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: listKnownBeliefSubjectKeys

// smoke: listLifetimeClaimEvents
  listLifetimeClaimEvents: async () => {
    // Lists fact and take events of the given lifetimes after the cursor in id order, with the recorded claim (fact, else claim) and fingerprint; page events and other lifetimes are left out.
    const src = 'smoke-p6-g6-bel-life';
    const ev = async (o: { key: string; kind?: string; subject?: string; lifetime?: string | null; value?: unknown; hash?: string | null; prior?: string | null; fp?: string | null; purged?: boolean }) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash, purged)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, $7::text::jsonb, $8, $9, $10) RETURNING id`,
        [`${src}:${o.key}`, src, o.lifetime ?? null, o.kind ?? 'fact', o.subject ?? o.key, o.fp ?? null, o.value === undefined ? null : JSON.stringify(o.value), o.hash ?? null, o.prior ?? null, o.purged ?? false]))[0].id);
    try {
      const [l1, l2] = ['00000000-0000-4000-8000-0000000006e1', '00000000-0000-4000-8000-0000000006e2'];
      const f = await ev({ key: 'f', kind: 'fact', lifetime: l1, value: { fact: 'claim from fact' }, fp: 'fp-f' });
      const t = await ev({ key: 't', kind: 'take', lifetime: l1, value: { claim: 'claim from take' }, fp: 'fp-t' });
      await ev({ key: 'p', kind: 'page', lifetime: l1, value: { fact: 'page event' } });
      await ev({ key: 'o', kind: 'fact', lifetime: l2, value: { fact: 'other lifetime' } });
      const bare = await ev({ key: 'b', kind: 'fact', lifetime: l1, value: null });
      const rows = await engine.listLifetimeClaimEvents(src, [l1], 0);
      expect(rows.map((r) => [Number(r.id), r.claim, r.claim_fp])).toEqual([[f, 'claim from fact', 'fp-f'], [t, 'claim from take', 'fp-t'], [bare, null, null]]);
      expect((await engine.listLifetimeClaimEvents(src, [l1], t)).map((r) => Number(r.id))).toEqual([bare]);
      expect(await engine.listLifetimeClaimEvents(src, [], 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: listLifetimeClaimEvents

// smoke: listMissingPreimages
  listMissingPreimages: async () => {
    // Answers the 1-based positions of the (page, revision) pairs no version of the page holds; held pairs and empty input answer none.
    const src = 'smoke-p6-g6-src-mpi';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/mpi', { type: 'note', title: 'Mpi', compiled_truth: 'body.' }, { sourceId: src });
      await engine.createVersion('smoke-p6-g6/mpi', { sourceId: src });
      const [held] = await engine.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM page_versions WHERE page_id = $1', [page.id]);
      const absent = '00000000-0000-4000-8000-0000000006f1';
      expect(await engine.listMissingPreimages([page.id, page.id], [held.revision, absent])).toEqual([2]);
      expect(await engine.listMissingPreimages([page.id], [held.revision])).toEqual([]);
      expect(await engine.listMissingPreimages([page.id + 999_999, page.id], [held.revision, held.revision])).toEqual([1]);
      expect(await engine.listMissingPreimages([], [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listMissingPreimages

// smoke: listPageBeliefLifetimes
  listPageBeliefLifetimes: async () => {
    // Lists the page's lifetimes: the open one at the slug with no page hint, and every one hinted at the page; other slugs and sources are left out.
    const src = 'smoke-p6-g6-bel-lt';
    try {
      const [open, hinted, otherSlug, otherSource] = ['00000000-0000-4000-8000-000000000701', '00000000-0000-4000-8000-000000000702', '00000000-0000-4000-8000-000000000703', '00000000-0000-4000-8000-000000000704'];
      const inc = '00000000-0000-4000-8000-0000000006d0';
      await engine.executeRaw(
        `INSERT INTO belief_page_lifetimes (page_lifetime, source_id, source_incarnation, slug, page_id, ended_at) VALUES
           ($1::uuid, $5, $6::uuid, 'smoke-p6-g6/lt', NULL, NULL),
           ($2::uuid, $5, $6::uuid, 'smoke-p6-g6/lt-old', 424242, now()),
           ($3::uuid, $5, $6::uuid, 'smoke-p6-g6/lt-other', NULL, NULL),
           ($4::uuid, 'smoke-p6-g6-bel-lt-other', $6::uuid, 'smoke-p6-g6/lt', NULL, now())`, [open, hinted, otherSlug, otherSource, src, inc]);
      expect((await engine.listPageBeliefLifetimes(src, 'smoke-p6-g6/lt', 424242)).sort()).toEqual([open, hinted].sort());
      expect(await engine.listPageBeliefLifetimes(src, 'smoke-p6-g6/lt', 7)).toEqual([open]);
      expect(await engine.listPageBeliefLifetimes(src, 'smoke-p6-g6/lt-absent', 7)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_page_lifetimes WHERE source_id = $1', [src]);
    }
  },
// end smoke: listPageBeliefLifetimes

// smoke: listPagePurgeLiveClaims
  listPagePurgeLiveClaims: async () => {
    // Lists each distinct claim of the page's fenced facts and its takes with its gbrain_fact_fingerprint, as one union; another page's facts and no-match slugs list nothing.
    const src = 'smoke-p6-g6-src-plc';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/plc', { type: 'note', title: 'Plc', compiled_truth: 'body.' }, { sourceId: src });
      const fact = await engine.insertFact({ fact: 'smoke-p6-g6 plc shared claim', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/plc' }, { source_id: src });
      const stray = await engine.insertFact({ fact: 'smoke-p6-g6 plc other page claim', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/plc' }, { source_id: src });
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [fact.id, 'smoke-p6-g6/plc']);
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [stray.id, 'smoke-p6-g6/plc-other']);
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 plc shared claim', kind: 'take', holder: 'world', weight: 0.5 },
        { page_id: page.id, row_num: 2, claim: 'smoke-p6-g6 plc take only', kind: 'take', holder: 'world', weight: 0.5 },
      ]);
      const rows = await engine.listPagePurgeLiveClaims(src, 'smoke-p6-g6/plc', page.id);
      expect([...rows.map((r) => r.claim)].sort()).toEqual(['smoke-p6-g6 plc shared claim', 'smoke-p6-g6 plc take only']);
      for (const r of rows) {
        const [fp] = await engine.executeRaw<{ fp: string }>('SELECT gbrain_fact_fingerprint($1) AS fp', [r.claim]);
        expect(r.fp).toBe(fp!.fp);
      }
      expect(await engine.listPagePurgeLiveClaims(src, 'smoke-p6-g6/plc-none', 2147483000)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listPagePurgeLiveClaims

// smoke: listPageVersionFenceBodies
  listPageVersionFenceBodies: async () => {
    // Lists the page's versions after the cursor in id order as {id, compiled_truth, timeline}; a cursor at the last id or a page with no versions lists nothing.
    const src = 'smoke-p6-g6-src-pvf';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const slug = 'smoke-p6-g6/pvf';
      const page = await engine.putPage(slug, { type: 'note', title: 'Pvf', compiled_truth: 'first body.', timeline: '- 2024-01-01 first' }, { sourceId: src });
      const v1 = await engine.createVersion(slug, { sourceId: src });
      await engine.putPage(slug, { type: 'note', title: 'Pvf', compiled_truth: 'second body.', timeline: '- 2024-02-02 second' }, { sourceId: src });
      const v2 = await engine.createVersion(slug, { sourceId: src });
      const all = await engine.listPageVersionFenceBodies(page.id, 0);
      const mine = all.filter((r) => [v1.id, v2.id].includes(Number(r.id)));
      expect(mine.map((r) => Number(r.id))).toEqual([v1.id, v2.id].sort((a, b) => a - b));
      expect(all.map((r) => Number(r.id))).toEqual([...all.map((r) => Number(r.id))].sort((a, b) => a - b));
      expect(Object.keys(all[0]!).sort()).toEqual(['compiled_truth', 'id', 'timeline']);
      expect(mine.some((r) => r.compiled_truth === 'first body.')).toBe(true);
      const lo = Math.min(v1.id, v2.id);
      const hi = Math.max(v1.id, v2.id);
      expect((await engine.listPageVersionFenceBodies(page.id, lo)).map((r) => Number(r.id))).toContain(hi);
      expect((await engine.listPageVersionFenceBodies(page.id, lo)).map((r) => Number(r.id))).not.toContain(lo);
      expect(await engine.listPageVersionFenceBodies(page.id, hi)).toEqual([]);
      expect(await engine.listPageVersionFenceBodies(2147483000, 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listPageVersionFenceBodies

// smoke: listPurgeCarrierVersions
  listPurgeCarrierVersions: async () => {
    // Lists the source's versions among the ids in id order with their page, slug, no-caller visibility and bodies; another source's version and no ids list nothing.
    const src = 'smoke-p6-g6-src-pcv';
    const otherSrc = 'smoke-p6-g6-src-pcv-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mine = await engine.putPage('smoke-p6-g6/pcv', { type: 'note', title: 'Pcv', compiled_truth: 'carrier body.', timeline: '- 2024-01-01 carrier' }, { sourceId: src });
      await engine.putPage('smoke-p6-g6/pcv-other', { type: 'note', title: 'Pcv other', compiled_truth: 'foreign body.' }, { sourceId: otherSrc });
      const v = await engine.createVersion('smoke-p6-g6/pcv', { sourceId: src });
      const foreign = await engine.createVersion('smoke-p6-g6/pcv-other', { sourceId: otherSrc });
      const rows = await engine.listPurgeCarrierVersions(src, [v.id, foreign.id]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ slug: 'smoke-p6-g6/pcv', visible: true, compiled_truth: 'carrier body.', timeline: '- 2024-01-01 carrier' });
      expect(Number(rows[0]!.page_id)).toBe(mine.id);
      expect(await engine.listPurgeCarrierVersions(src, [])).toEqual([]);
      expect(await engine.listPurgeCarrierVersions(src, [foreign.id])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listPurgeCarrierVersions

// smoke: readBeliefEventValue
  readBeliefEventValue: async () => {
    // Reads one event's value, value hash and redacted fields by id (the source argument only names it); a missing id is null.
    const src = 'smoke-p6-g6-bel-rev';
    try {
      const [row] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, value, value_hash, redacted_fields)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, 'smoke-p6-g6/bel', 'fact', 'rev-key', 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, '{"fact":"smoke rev"}'::jsonb, 'hash-rev', ARRAY['context']::text[]) RETURNING id`,
        [`${src}:rev`, src]);
      const id = Number(row!.id);
      const got = await engine.readBeliefEventValue(src, id);
      expect(got).toEqual({ value: { fact: 'smoke rev' }, value_hash: 'hash-rev', redacted_fields: ['context'] });
      // The statement reads by id, whatever source is named.
      expect(await engine.readBeliefEventValue('smoke-p6-g6-bel-rev-named-other', id)).toEqual(got);
      expect(await engine.readBeliefEventValue(src, 2147483000)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: readBeliefEventValue

// smoke: readBeliefRedactions
  readBeliefRedactions: async () => {
    // Lists the source's suppressions matching a subject key or a field hash, with the numeric id and uuid text; another source's row and empty filters list nothing.
    const src = 'smoke-p6-g6-bel-red';
    const otherSrc = 'smoke-p6-g6-bel-red-o';
    const req = '00000000-0000-4000-8000-0000000006e1';
    try {
      const ins = async (source: string, subject: string, hash: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO belief_redactions (source_id, subject_key, field, purge_request, field_hash) VALUES ($1, $2, 'context', $3::uuid, $4) RETURNING id`,
          [source, subject, req, hash]))[0]!.id);
      const bySubject = await ins(src, 'red-subject-a', 'red-hash-a');
      const byHash = await ins(src, 'red-subject-b', 'red-hash-b');
      await ins(src, 'red-subject-c', 'red-hash-c');
      await ins(otherSrc, 'red-subject-a', 'red-hash-a');
      const rows = await engine.readBeliefRedactions(src, ['red-subject-a'], ['red-hash-b']);
      expect([...rows.map((r) => r.id)].sort((a, b) => a - b)).toEqual([bySubject, byHash].sort((a, b) => a - b));
      expect(rows.every((r) => typeof r.id === 'number')).toBe(true);
      expect(rows.find((r) => r.id === bySubject)).toMatchObject({ subject_key: 'red-subject-a', field: 'context', purge_request: req, field_hash: 'red-hash-a', released_hash: null });
      expect(await engine.readBeliefRedactions(src, [], [])).toEqual([]);
      expect(await engine.readBeliefRedactions(src, ['red-subject-none'], ['red-hash-none'])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_redactions WHERE source_id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: readBeliefRedactions

// smoke: rechainBeliefPriorHash
  rechainBeliefPriorHash: async () => {
    // Re-points the subject's events after the cursor whose prior hash is the old hash to the new hash; earlier events, other hashes and other subjects keep theirs.
    const src = 'smoke-p6-g6-bel-rch';
    const ev = async (key: string, subject: string, prior: string | null) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, prior_hash)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, 'smoke-p6-g6/bel', 'fact', $3, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $4) RETURNING id`,
        [`${src}:${key}`, src, subject, prior]))[0]!.id);
    try {
      const early = await ev('early', 'rch-a', 'old-h');
      const later = await ev('later', 'rch-a', 'old-h');
      const differs = await ev('differs', 'rch-a', 'other-h');
      const foreign = await ev('foreign', 'rch-b', 'old-h');
      expect(await engine.rechainBeliefPriorHash({ sourceId: src, subjectKey: 'rch-a', oldHash: 'old-h', newHash: 'new-h', afterId: early })).toBeUndefined();
      const rows = await engine.executeRaw<{ id: string; prior_hash: string | null }>('SELECT id, prior_hash FROM belief_events WHERE source_id = $1', [src]);
      const prior = new Map(rows.map((r) => [Number(r.id), r.prior_hash]));
      expect(prior.get(early)).toBe('old-h');
      expect(prior.get(later)).toBe('new-h');
      expect(prior.get(differs)).toBe('other-h');
      expect(prior.get(foreign)).toBe('old-h');
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: rechainBeliefPriorHash

// smoke: redactPurgedBeliefKeys
  redactPurgedBeliefKeys: async () => {
    // Clears value, value hash and prior hash and marks purged on the source's fact and take events with a purged fingerprint and on every event of the purged lifetimes, answering how many it marked; a second run, other sources and the legacy-claims form of the call change nothing more.
    const src = 'smoke-p6-g6-bel-red2';
    const otherSrc = 'smoke-p6-g6-bel-red2-o';
    const life = '00000000-0000-4000-8000-0000000006f1';
    const ev = async (source: string, key: string, kind: string, fp: string | null, lifetime: string | null) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, '{"fact":"x"}'::jsonb, 'vh', 'ph') RETURNING id`,
        [`${source}:${key}`, source, lifetime, kind, key, fp]))[0]!.id);
    try {
      const factHit = await ev(src, 'f-hit', 'fact', 'purged-fp', null);
      const takeHit = await ev(src, 't-hit', 'take', 'purged-fp', null);
      const lifeHit = await ev(src, 'l-hit', 'page', null, life);
      const miss = await ev(src, 'f-miss', 'fact', 'kept-fp', null);
      const linkMiss = await ev(src, 'link-miss', 'link', 'purged-fp', null);
      const foreign = await ev(otherSrc, 'f-foreign', 'fact', 'purged-fp', null);
      const input = { sourceId: src, claimFps: ['purged-fp'], lifetimes: [life], legacyClaims: [] as string[] };
      expect(await engine.redactPurgedBeliefKeys(input)).toBe(3);
      const read = async () => new Map((await engine.executeRaw<{ id: string; value: unknown; value_hash: string | null; prior_hash: string | null; purged: boolean }>(
        'SELECT id, value, value_hash, prior_hash, purged FROM belief_events WHERE source_id IN ($1, $2)', [src, otherSrc])).map((r) => [Number(r.id), r]));
      let rows = await read();
      for (const id of [factHit, takeHit, lifeHit]) expect(rows.get(id)).toMatchObject({ value: null, value_hash: null, prior_hash: null, purged: true });
      for (const id of [miss, linkMiss, foreign]) expect(rows.get(id)).toMatchObject({ value_hash: 'vh', prior_hash: 'ph', purged: false });
      // Already cleared events are skipped, so a repeat marks none.
      expect(await engine.redactPurgedBeliefKeys(input)).toBe(0);
      // The legacy-claims form runs the same clearing (on PGLite the old and current fingerprints agree) and redacts nothing else.
      expect(await engine.redactPurgedBeliefKeys({ ...input, legacyClaims: ['smoke-p6-g6 legacy claim'] })).toBe(0);
      rows = await read();
      expect(rows.get(miss)).toMatchObject({ value_hash: 'vh', purged: false });
      const other = await ev(src, 'f-second', 'fact', 'second-fp', null);
      expect(await engine.redactPurgedBeliefKeys({ sourceId: src, claimFps: ['second-fp'], lifetimes: [], legacyClaims: ['smoke-p6-g6 legacy claim'] })).toBe(1);
      expect((await read()).get(other)).toMatchObject({ value: null, purged: true });
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: redactPurgedBeliefKeys

// smoke: rewriteBeliefEventFields
  rewriteBeliefEventFields: async () => {
    // Rewrites one event's value, value hash and redacted fields by id, keeping its prior hash only while an earlier event of the same subject still has that value hash.
    const src = 'smoke-p6-g6-bel-rwf';
    const ev = async (key: string, hash: string | null, prior: string | null) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, value, value_hash, prior_hash)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, 'smoke-p6-g6/bel', 'fact', 'rwf-key', 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, '{"fact":"old"}'::jsonb, $3, $4) RETURNING id`,
        [`${src}:${key}`, src, hash, prior]))[0]!.id);
    try {
      const first = await ev('first', 'h1', null);
      const chained = await ev('chained', 'h2', 'h1');
      const dangling = await ev('dangling', 'h3', 'h-gone');
      expect(await engine.rewriteBeliefEventFields({ sourceId: src, id: chained, value: '{"fact":"new","context":"[redacted]"}', valueHash: 'h2-new', redactedFields: ['context'] })).toBeUndefined();
      expect(await engine.readBeliefEventValue(src, chained)).toEqual({ value: { fact: 'new', context: '[redacted]' }, value_hash: 'h2-new', redacted_fields: ['context'] });
      await engine.rewriteBeliefEventFields({ sourceId: src, id: dangling, value: '{"fact":"new3"}', valueHash: 'h3-new', redactedFields: [] });
      expect(await engine.readBeliefEventValue(src, dangling)).toEqual({ value: { fact: 'new3' }, value_hash: 'h3-new', redacted_fields: [] });
      const prior = new Map((await engine.executeRaw<{ id: string; prior_hash: string | null }>('SELECT id, prior_hash FROM belief_events WHERE source_id = $1', [src])).map((r) => [Number(r.id), r.prior_hash]));
      expect(prior.get(chained)).toBe('h1');
      expect(prior.get(dangling)).toBeNull();
      expect(prior.get(first)).toBeNull();
      expect((await engine.readBeliefEventValue(src, first))!.value_hash).toBe('h1');
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
// end smoke: rewriteBeliefEventFields

// smoke: deletePurgedFeedbackRows
  deletePurgedFeedbackRows: async () => {
    // Deletes the source's retrieval rows that name a purged slug (page rows, link edges at either end, ratings, weights) and strips it from the eval candidates covering the source, counting each store; other slugs and other sources keep theirs, and no slugs removes nothing.
    const src = 'smoke-p6-g6-src-fbk';
    const otherSrc = 'smoke-p6-g6-src-fbk-o';
    const event = 'smoke-p6-g6-fbk-event';
    const gone = 'smoke-p6-g6/fbk-gone';
    const keep = 'smoke-p6-g6/fbk-keep';
    const edgeOut = `${gone}|mentions|${keep}`;
    const edgeIn = `${keep}|mentions|${gone}`;
    const edgeOther = `${keep}|mentions|smoke-p6-g6/fbk-else`;
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      await engine.executeRaw(`INSERT INTO retrieval_events (id, op) VALUES ($1, 'query')`, [event]);
      for (const [source, slug] of [[src, gone], [src, keep], [otherSrc, gone]]) {
        await engine.executeRaw('INSERT INTO retrieval_event_pages (event_id, source_id, slug, rank) VALUES ($1, $2, $3, 1)', [event, source, slug]);
      }
      for (const [source, edge, to] of [[src, edgeOut, keep], [src, edgeIn, gone], [src, edgeOther, 'smoke-p6-g6/fbk-else'], [otherSrc, edgeOut, keep]]) {
        await engine.executeRaw('INSERT INTO retrieval_event_links (event_id, source_id, edge_key, to_slug) VALUES ($1, $2, $3, $4)', [event, source, edge, to]);
      }
      for (const [kind, key] of [['page', gone], ['page', keep], ['link', edgeOut]]) {
        await engine.executeRaw(
          `INSERT INTO retrieval_feedback (event_id, signal, element_kind, source_id, element_key, rating, weight_before, weight_after) VALUES ($1, 'explicit', $2, $3, $4, 4, 0.5, 0.6)`,
          [event, kind, src, key]);
        await engine.executeRaw('INSERT INTO retrieval_weights (source_id, element_kind, element_key) VALUES ($1, $2, $3)', [src, kind, key]);
      }
      await engine.executeRaw('INSERT INTO retrieval_weights (source_id, element_kind, element_key) VALUES ($1, $2, $3)', [otherSrc, 'page', gone]);
      const [cand] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO eval_candidates (tool_name, query, retrieved_slugs, source_ids, vector_enabled, expansion_applied, latency_ms, remote) VALUES ('query', 'smoke-p6-g6 fbk', $1::text[], $2::text[], false, false, 1, false) RETURNING id`,
        [[gone, keep], [src]]);
      expect(await engine.deletePurgedFeedbackRows(src, [])).toEqual({
        retrieval_event_pages: 0, retrieval_event_links: 0, retrieval_feedback: 0, retrieval_weights: 0, 'eval_candidates.retrieved_slugs': 0,
      });
      expect(await engine.deletePurgedFeedbackRows(src, [gone])).toEqual({
        retrieval_event_pages: 1, retrieval_event_links: 2, retrieval_feedback: 2, retrieval_weights: 2, 'eval_candidates.retrieved_slugs': 1,
      });
      const count = async (table: string) => Number((await engine.executeRaw<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE source_id = ANY($1::text[])`, [[src, otherSrc]]))[0]!.n);
      expect(await count('retrieval_event_pages')).toBe(2);
      expect(await count('retrieval_event_links')).toBe(2);
      expect(await count('retrieval_feedback')).toBe(1);
      expect(await count('retrieval_weights')).toBe(2);
      const [left] = await engine.executeRaw<{ retrieved_slugs: string[] }>('SELECT retrieved_slugs FROM eval_candidates WHERE id = $1', [Number(cand!.id)]);
      expect(left!.retrieved_slugs).toEqual([keep]);
      expect((await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM retrieval_event_pages WHERE slug = $1', [gone])).map((r) => r.source_id)).toEqual([otherSrc]);
    } finally {
      await engine.executeRaw('DELETE FROM eval_candidates WHERE query = $1', ['smoke-p6-g6 fbk']);
      await engine.executeRaw('DELETE FROM retrieval_events WHERE id = $1', [event]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: deletePurgedFeedbackRows

// smoke: deletePurgedNameStoreRows
  deletePurgedNameStoreRows: async () => {
    // Deletes the source's volunteer log rows and gazetteer entries of the purged slugs and counts each store; other slugs and other sources keep theirs, and no slugs removes nothing.
    const src = 'smoke-p6-g6-src-nms';
    const otherSrc = 'smoke-p6-g6-src-nms-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      for (const [source, slug] of [[src, 'smoke-p6-g6/nms-gone'], [src, 'smoke-p6-g6/nms-gone'], [src, 'smoke-p6-g6/nms-keep'], [otherSrc, 'smoke-p6-g6/nms-gone']]) {
        await engine.executeRaw(`INSERT INTO context_volunteer_events (source_id, slug, confidence, match_arm) VALUES ($1, $2, 0.9, 'smoke')`, [source, slug]);
      }
      for (const [source, name, slug] of [[src, 'gone one', 'smoke-p6-g6/nms-gone'], [src, 'keep one', 'smoke-p6-g6/nms-keep'], [otherSrc, 'gone one', 'smoke-p6-g6/nms-gone']]) {
        await engine.executeRaw('INSERT INTO mention_gazetteer_entries (source_id, name_norm, target_slug) VALUES ($1, $2, $3)', [source, name, slug]);
      }
      expect(await engine.deletePurgedNameStoreRows(src, [])).toEqual({ context_volunteer_events: 0, mention_gazetteer_entries: 0 });
      expect(await engine.deletePurgedNameStoreRows(src, ['smoke-p6-g6/nms-gone'])).toEqual({ context_volunteer_events: 2, mention_gazetteer_entries: 1 });
      expect(await engine.deletePurgedNameStoreRows(src, ['smoke-p6-g6/nms-gone'])).toEqual({ context_volunteer_events: 0, mention_gazetteer_entries: 0 });
      const left = await engine.executeRaw<{ source_id: string; slug: string }>('SELECT source_id, slug FROM context_volunteer_events WHERE source_id IN ($1, $2) ORDER BY source_id', [src, otherSrc]);
      expect(left.map((r) => [r.source_id, r.slug])).toEqual([[src, 'smoke-p6-g6/nms-keep'], [otherSrc, 'smoke-p6-g6/nms-gone']]);
      const gaz = await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM mention_gazetteer_entries WHERE source_id IN ($1, $2) ORDER BY source_id', [src, otherSrc]);
      expect(gaz).toHaveLength(2);
    } finally {
      await engine.executeRaw('DELETE FROM context_volunteer_events WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: deletePurgedNameStoreRows

// smoke: clearQueryCache
  clearQueryCache: async () => {
    // With a source it removes only that source's cached rows and returns the count; with none it empties the whole cache (here inside a transaction that is rolled back, so no other row is lost).
    const src = 'smoke-p6-g6-qc-a';
    const otherSrc = 'smoke-p6-g6-qc-b';
    const seed = async (tx: Pick<typeof engine, 'executeRaw'>, id: string, source: string) =>
      tx.executeRaw('INSERT INTO query_cache (id, query_text, source_id) VALUES ($1, $2, $3)', [id, 'smoke-p6-g6 query', source]);
    try {
      await seed(engine, 'smoke-p6-g6-qc-1', src);
      await seed(engine, 'smoke-p6-g6-qc-2', src);
      await seed(engine, 'smoke-p6-g6-qc-3', otherSrc);
      expect(await engine.clearQueryCache(src)).toBe(2);
      expect(await engine.clearQueryCache(src)).toBe(0);
      const left = await engine.executeRaw<{ id: string }>('SELECT id FROM query_cache WHERE id LIKE $1', ['smoke-p6-g6-qc-%']);
      expect(left.map((r) => r.id)).toEqual(['smoke-p6-g6-qc-3']);
      const rollback = new Error('smoke-p6-g6 rollback');
      await expect(engine.transaction(async (tx) => {
        await seed(tx, 'smoke-p6-g6-qc-4', src);
        const removed = await tx.clearQueryCache();
        expect(removed).toBeGreaterThanOrEqual(2);
        expect(await tx.executeRaw('SELECT 1 FROM query_cache')).toEqual([]);
        throw rollback;
      })).rejects.toBe(rollback);
      expect((await engine.executeRaw<{ id: string }>('SELECT id FROM query_cache WHERE id LIKE $1', ['smoke-p6-g6-qc-%'])).map((r) => r.id)).toEqual(['smoke-p6-g6-qc-3']);
    } finally {
      await engine.executeRaw('DELETE FROM query_cache WHERE id LIKE $1', ['smoke-p6-g6-qc-%']);
    }
  },
// end smoke: clearQueryCache

// smoke: deleteOriginHoldRows
  deleteOriginHoldRows: async () => {
    // Removes only the records of the named op for the listed pages and counts them; the other op's record for the same page, other pages and an empty list stay.
    const ids = [2147000101, 2147000102, 2147000103];
    const fp = ids.map(String);
    try {
      for (const op of ['derived-origin-park', 'owed-page-purge']) {
        for (const f of fp) await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, '[{}]'::jsonb)`, [op, f]);
      }
      const rows = async () => (await engine.executeRaw<{ op: string; fingerprint: string }>(
        'SELECT op, fingerprint FROM op_checkpoints WHERE fingerprint = ANY($1::text[]) ORDER BY op, fingerprint', [fp])).map((r) => `${r.op}:${r.fingerprint}`);
      expect(await engine.deleteOriginHoldRows('owed-page-purge', [])).toBe(0);
      expect(await engine.deleteOriginHoldRows('owed-page-purge', [ids[0]!, ids[1]!, 2147000199])).toBe(2);
      expect(await rows()).toEqual([
        ...fp.map((f) => `derived-origin-park:${f}`),
        `owed-page-purge:${fp[2]}`,
      ]);
      expect(await engine.deleteOriginHoldRows('derived-origin-park', ids)).toBe(3);
      expect(await rows()).toEqual([`owed-page-purge:${fp[2]}`]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE fingerprint = ANY($1::text[])', [fp]);
    }
  },
// end smoke: deleteOriginHoldRows

// smoke: upsertDerivedOriginPark
  upsertDerivedOriginPark: async () => {
    // Writes the park document at the page id; a re-park that names no held request keeps the held request and its tombstone stamp, and one that names a request replaces them.
    const pageId = 2147000111;
    const base = { source_id: 'smoke-p6-g6-park', slug: 'smoke-p6-g6/park', page_id: pageId, blocking_slug: null, code: 'derived_origin_parked', reason: 'first', parked_at: '2026-01-01T00:00:00.000Z' };
    const read = async () => (await engine.executeRaw<{ doc: Record<string, unknown> }>(
      `SELECT completed_keys->0 AS doc FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint = $1`, [String(pageId)]))[0]?.doc;
    try {
      expect(await read()).toBeUndefined();
      expect(await engine.upsertDerivedOriginPark(pageId, { ...base, held_request_id: 'req-one', held_deleted_us: '123' })).toBeUndefined();
      expect(await read()).toMatchObject({ reason: 'first', held_request_id: 'req-one', held_deleted_us: '123', slug: 'smoke-p6-g6/park' });
      await engine.upsertDerivedOriginPark(pageId, { ...base, reason: 'second' });
      expect(await read()).toMatchObject({ reason: 'second', held_request_id: 'req-one', held_deleted_us: '123' });
      await engine.upsertDerivedOriginPark(pageId, { ...base, reason: 'third', held_request_id: 'req-two' });
      const third = await read();
      expect(third).toMatchObject({ reason: 'third', held_request_id: 'req-two' });
      expect(third).not.toHaveProperty('held_deleted_us');
      expect((await engine.executeRaw('SELECT 1 FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', ['derived-origin-park', String(pageId)]))).toHaveLength(1);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint = $1`, [String(pageId)]);
    }
  },
// end smoke: upsertDerivedOriginPark

// smoke: recordOwedPurgeRows
  recordOwedPurgeRows: async () => {
    // Records an owed purge only for a tombstoned page and only once per tombstone, and binds a park that holds the same request to that tombstone; a live page records nothing.
    const src = 'smoke-p6-g6-src-owe';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const live = await engine.putPage('smoke-p6-g6/owe-live', { type: 'note', title: 'Live', compiled_truth: 'body.' }, { sourceId: src });
      const dead = await engine.putPage('smoke-p6-g6/owe-dead', { type: 'note', title: 'Dead', compiled_truth: 'body.' }, { sourceId: src });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [dead.id]);
      expect(await engine.recordOwedPurgeRows(live.id, 'req-live')).toEqual({ owed: 0, held: 0 });
      expect(await engine.recordOwedPurgeRows(dead.id, 'req-dead')).toEqual({ owed: 1, held: 0 });
      const doc = async () => (await engine.executeRaw<{ doc: Record<string, unknown> }>(
        `SELECT completed_keys->0 AS doc FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`, ['owed-page-purge', String(dead.id)]))[0]?.doc;
      const [stamp] = await engine.executeRaw<{ us: string }>(`SELECT floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS us FROM pages WHERE id = $1`, [dead.id]);
      expect(await doc()).toMatchObject({ source_id: src, request_id: 'req-dead', deleted_us: stamp!.us });
      expect(Number((await doc())!.page_id)).toBe(dead.id);
      // The same tombstone keeps its record, whoever asks again.
      expect(await engine.recordOwedPurgeRows(dead.id, 'req-other')).toEqual({ owed: 0, held: 0 });
      expect(await doc()).toMatchObject({ request_id: 'req-dead' });
      expect(await engine.executeRaw('SELECT 1 FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', ['owed-page-purge', String(live.id)])).toEqual([]);
      // A park holding the same request is bound to the tombstone.
      await engine.upsertDerivedOriginPark(dead.id, { source_id: src, slug: 'smoke-p6-g6/owe-dead', page_id: dead.id, blocking_slug: null, code: null, reason: 'held', parked_at: '2026-01-01T00:00:00.000Z', held_request_id: 'req-dead' });
      expect(await engine.recordOwedPurgeRows(dead.id, 'req-dead')).toEqual({ owed: 0, held: 1 });
      const [park] = await engine.executeRaw<{ doc: Record<string, unknown> }>(`SELECT completed_keys->0 AS doc FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint = $1`, [String(dead.id)]);
      expect(park!.doc).toMatchObject({ held_request_id: 'req-dead', held_deleted_us: stamp!.us });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op IN ('owed-page-purge', 'derived-origin-park') AND fingerprint IN (SELECT id::text FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: recordOwedPurgeRows

// smoke: listPurgeOrigins
  listPurgeOrigins: async () => {
    // Lists the pages among the ids that are privacy origins (an atom or a page the privacy rules hide) in id order, leaving out ones an origin park already holds unless the park is rechecked; a plain page and no ids list nothing.
    const src = 'smoke-p6-g6-src-pgo';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string, type: string, frontmatter: Record<string, unknown> = {}) =>
        engine.putPage(slug, { type, title: slug, compiled_truth: 'body.', frontmatter }, { sourceId: src });
      const plain = await mk('smoke-p6-g6/pgo-plain', 'note');
      const atom = await mk('smoke-p6-g6/pgo-atom', 'atom');
      const hidden = await mk('smoke-p6-g6/pgo-hidden', 'note', { visibility: 'private' });
      const ids = [hidden.id, atom.id, plain.id];
      const want = [{ id: atom.id, source_id: src, slug: 'smoke-p6-g6/pgo-atom' }, { id: hidden.id, source_id: src, slug: 'smoke-p6-g6/pgo-hidden' }].sort((a, b) => a.id - b.id);
      expect(await engine.listPurgeOrigins([], true)).toEqual([]);
      expect(await engine.listPurgeOrigins(ids, false)).toEqual(want);
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('derived-origin-park', $1, $2::text::jsonb)`,
        [String(atom.id), JSON.stringify([{ source_id: src, slug: 'smoke-p6-g6/pgo-atom', page_id: atom.id, blocking_slug: null, code: null, reason: 'parked', parked_at: '2026-01-01T00:00:00.000Z' }])]);
      expect(await engine.listPurgeOrigins(ids, false)).toEqual(want.filter((r) => r.id !== atom.id));
      expect(await engine.listPurgeOrigins(ids, true)).toEqual(want);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'derived-origin-park' AND fingerprint IN (SELECT id::text FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listPurgeOrigins

// smoke: closedLoopWithActiveFact
  closedLoopWithActiveFact: async () => {
    // Finds a done or dropped loop whose commitment fact is still active, scoped to the source when one is given and unscoped for null; an open loop, an expired fact, another source and a missing loop answer null.
    const src = 'smoke-p6-g6-src-clw';
    const otherSrc = 'smoke-p6-g6-src-clw-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mkFact = (text: string) => engine.insertFact({ fact: text, source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/clw' }, { source_id: src });
      const mkLoop = async (key: string, factId: number, status: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, fact_id, status) VALUES ($1, $2, 'commitment_owed_by_me', 'smoke', 'manual', $3, $4) RETURNING id`,
          [src, key, factId, status]))[0]!.id);
      const done = await mkFact('smoke-p6-g6 clw done');
      const dropped = await mkFact('smoke-p6-g6 clw dropped');
      const open = await mkFact('smoke-p6-g6 clw open');
      const expired = await mkFact('smoke-p6-g6 clw expired');
      const doneLoop = await mkLoop('clw-done', done.id, 'done');
      const droppedLoop = await mkLoop('clw-dropped', dropped.id, 'dropped');
      const openLoop = await mkLoop('clw-open', open.id, 'open');
      const expiredLoop = await mkLoop('clw-expired', expired.id, 'done');
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [expired.id]);
      const got = await engine.closedLoopWithActiveFact(src, doneLoop);
      expect(got).toMatchObject({ status: 'done' });
      expect([Number(got!.id), Number(got!.fact_id)]).toEqual([doneLoop, done.id]);
      expect(await engine.closedLoopWithActiveFact(null, droppedLoop)).toMatchObject({ status: 'dropped' });
      expect(await engine.closedLoopWithActiveFact(otherSrc, doneLoop)).toBeNull();
      expect(await engine.closedLoopWithActiveFact(src, openLoop)).toBeNull();
      expect(await engine.closedLoopWithActiveFact(src, expiredLoop)).toBeNull();
      expect(await engine.closedLoopWithActiveFact(null, 2147000000)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM open_loops WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: closedLoopWithActiveFact

// smoke: loopFactDrift
  loopFactDrift: async () => {
    // Lists closed loops of the sources whose commitment fact is still active and that no other open loop references, in loop id order, with the fact's slug; an expired fact, a still-referenced fact, another source and a loop id filter narrow it.
    const src = 'smoke-p6-g6-src-lfd';
    const otherSrc = 'smoke-p6-g6-src-lfd-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mkFact = async (text: string, slug: string | null) => {
        const f = await engine.insertFact({ fact: text, source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/lfd' }, { source_id: src });
        if (slug) await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [f.id, slug]);
        return f;
      };
      const mkLoop = async (key: string, factId: number, status: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector, fact_id, status) VALUES ($1, $2, 'commitment_owed_by_me', 'smoke', 'manual', $3, $4) RETURNING id`,
          [src, key, factId, status]))[0]!.id);
      const a = await mkFact('smoke-p6-g6 lfd a', 'smoke-p6-g6/lfd-page');
      const b = await mkFact('smoke-p6-g6 lfd b', null);
      const shared = await mkFact('smoke-p6-g6 lfd shared', null);
      const gone = await mkFact('smoke-p6-g6 lfd gone', null);
      const loopA = await mkLoop('lfd-a', a.id, 'done');
      const loopB = await mkLoop('lfd-b', b.id, 'dropped');
      await mkLoop('lfd-shared-closed', shared.id, 'done');
      await mkLoop('lfd-shared-open', shared.id, 'open');
      await mkLoop('lfd-gone', gone.id, 'done');
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [gone.id]);
      expect(await engine.loopFactDrift([], null)).toEqual([]);
      const rows = await engine.loopFactDrift([src], null);
      expect(rows.map((r) => [Number(r.loop_id), r.source_id, Number(r.fact_id), r.status, r.slug])).toEqual([
        [loopA, src, a.id, 'done', 'smoke-p6-g6/lfd-page'],
        [loopB, src, b.id, 'dropped', null],
      ]);
      expect((await engine.loopFactDrift([src], loopB)).map((r) => Number(r.loop_id))).toEqual([loopB]);
      expect(await engine.loopFactDrift([otherSrc], null)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM open_loops WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: loopFactDrift

// smoke: listConceptLineageRows
  listConceptLineageRows: async () => {
    // Lists the live synthesized concepts of the sources (only the named ids when given) in id order with stored visibility and size; a plain concept, a deleted one and another source's are left out.
    const src = 'smoke-p6-g6-src-cln';
    const otherSrc = 'smoke-p6-g6-src-cln-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = (source: string, slug: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type: 'concept', title: slug, compiled_truth: 'twelve chars', frontmatter }, { sourceId: source });
      const open = await mk(src, 'concepts/smoke-p6-g6-cln-open', { synthesized_by: 'synthesize_concepts-v1' });
      const priv = await mk(src, 'concepts/smoke-p6-g6-cln-priv', { synthesized_by: 'synthesize_concepts-v1', visibility: 'private' });
      await mk(src, 'concepts/smoke-p6-g6-cln-plain', {});
      const dead = await mk(src, 'concepts/smoke-p6-g6-cln-dead', { synthesized_by: 'synthesize_concepts-v1' });
      await mk(otherSrc, 'concepts/smoke-p6-g6-cln-foreign', { synthesized_by: 'synthesize_concepts-v1' });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [dead.id]);
      const rows = await engine.listConceptLineageRows([src], null, 5000);
      expect(rows.map((r) => [Number(r.id), r.source_id, r.slug, r.type, r.visibility, Number(r.chars)])).toEqual([
        [open.id, src, 'concepts/smoke-p6-g6-cln-open', 'concept', null, 12],
        [priv.id, src, 'concepts/smoke-p6-g6-cln-priv', 'concept', 'private', 12],
      ]);
      expect((await engine.listConceptLineageRows([src], [priv.id, dead.id], 5000)).map((r) => Number(r.id))).toEqual([priv.id]);
      expect(await engine.listConceptLineageRows([src], [], 5000)).toEqual([]);
      expect(await engine.listConceptLineageRows([], null, 5000)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listConceptLineageRows

// smoke: listConceptInputRows
  listConceptInputRows: async () => {
    // Lists each (concept, atom) input: linked when a concept-provenance link joins them, unlinked when only the atom's concepts list names the concept; a deleted atom and a non-atom are not inputs, and no concepts list nothing.
    const src = 'smoke-p6-g6-src-cin';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string, type: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type, title: slug, compiled_truth: 'body.', frontmatter }, { sourceId: src });
      const concept = await mk('concepts/smoke-p6-g6-cin', 'concept', { synthesized_by: 'synthesize_concepts-v1' });
      const both = await mk('smoke-p6-g6/cin-both', 'atom', { concepts: ['concepts/smoke-p6-g6-cin'] });
      const refOnly = await mk('smoke-p6-g6/cin-ref', 'atom', { concepts: ['concepts/smoke-p6-g6-cin'] });
      const linkOnly = await mk('smoke-p6-g6/cin-link', 'atom', {});
      const deadAtom = await mk('smoke-p6-g6/cin-dead', 'atom', { concepts: ['concepts/smoke-p6-g6-cin'] });
      await mk('smoke-p6-g6/cin-note', 'note', { concepts: ['concepts/smoke-p6-g6-cin'] });
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [deadAtom.id]);
      for (const atom of [both, linkOnly]) {
        await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`, [concept.id, atom.id]);
      }
      expect(await engine.listConceptInputRows([], 5000)).toEqual([]);
      const rows = await engine.listConceptInputRows([concept.id], 5000);
      expect(rows.map((r) => [Number(r.concept_id), Number(r.atom_id), r.linked]).sort((x, y) => (x[1] as number) - (y[1] as number))).toEqual([
        [concept.id, both.id, true],
        [concept.id, refOnly.id, false],
        [concept.id, linkOnly.id, true],
      ].sort((x, y) => (x[1] as number) - (y[1] as number)));
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listConceptInputRows

// smoke: listNamedVisibilityRows
  listNamedVisibilityRows: async () => {
    // Lists the live pages of the sources named by slug in id order with stored visibility, size and whether a label guard is raised; a deleted page, an unnamed slug and another source's page are left out.
    const src = 'smoke-p6-g6-src-nvr';
    const otherSrc = 'smoke-p6-g6-src-nvr-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = (source: string, slug: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.', frontmatter }, { sourceId: source });
      const plain = await mk(src, 'smoke-p6-g6/nvr-plain', {});
      const guarded = await mk(src, 'smoke-p6-g6/nvr-guarded', { visibility: 'private' });
      const dead = await mk(src, 'smoke-p6-g6/nvr-dead', {});
      await mk(src, 'smoke-p6-g6/nvr-unnamed', {});
      await mk(otherSrc, 'smoke-p6-g6/nvr-plain', {});
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [dead.id]);
      await engine.executeRaw(`INSERT INTO page_label_guards (page_id, tier) VALUES ($1, 'unknown')`, [guarded.id]);
      const slugs = ['smoke-p6-g6/nvr-plain', 'smoke-p6-g6/nvr-guarded', 'smoke-p6-g6/nvr-dead', 'smoke-p6-g6/nvr-missing'];
      const rows = await engine.listNamedVisibilityRows([src], slugs, 5000);
      expect(rows.map((r) => [Number(r.id), r.source_id, r.slug, r.type, r.visibility, r.guarded])).toEqual([
        [plain.id, src, 'smoke-p6-g6/nvr-plain', 'note', null, false],
        [guarded.id, src, 'smoke-p6-g6/nvr-guarded', 'note', 'private', true],
      ]);
      const [size] = await engine.executeRaw<{ body_bytes: string | null }>('SELECT body_bytes FROM pages WHERE id = $1', [plain.id]);
      expect(Number(rows[0]!.chars)).toBe(Number(size!.body_bytes ?? 0));
      expect(await engine.listNamedVisibilityRows([src], [], 5000)).toEqual([]);
      expect(await engine.listNamedVisibilityRows([], slugs, 5000)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM page_label_guards WHERE page_id IN (SELECT id FROM pages WHERE source_id IN ($1, $2))', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listNamedVisibilityRows

// smoke: upsertFactRelinkAttempt
  upsertFactRelinkAttempt: async () => {
    // Records one attempt per (source, fact) and replaces it on a repeat; with keepModelAndRun a repeat keeps the stored model and run id while the outcome moves.
    const src = 'smoke-p6-g6-relink-up';
    const factId = 2147000201;
    const read = async () => (await engine.executeRaw<{ outcome: string; reason: string | null; tier: string | null; model: string | null; target_slug: string | null; run_id: string | null }>(
      'SELECT outcome, reason, tier, model, target_slug, run_id FROM fact_relink_attempts WHERE source_id = $1 AND fact_id = $2', [src, factId]));
    try {
      expect(await read()).toEqual([]);
      const first = { factId, outcome: 'linked', reason: null, tier: 'a', model: 'model-1', targetSlug: 'smoke-p6-g6/relink-1', runId: 'run-1' };
      expect(await engine.upsertFactRelinkAttempt(src, first)).toBeUndefined();
      expect(await read()).toEqual([{ outcome: 'linked', reason: null, tier: 'a', model: 'model-1', target_slug: 'smoke-p6-g6/relink-1', run_id: 'run-1' }]);
      await engine.upsertFactRelinkAttempt(src, { ...first, outcome: 'deduped', reason: 'twin', model: 'model-2', runId: 'run-2' });
      expect(await read()).toEqual([{ outcome: 'deduped', reason: 'twin', tier: 'a', model: 'model-2', target_slug: 'smoke-p6-g6/relink-1', run_id: 'run-2' }]);
      await engine.upsertFactRelinkAttempt(src, { ...first, outcome: 'memo', reason: 'kept', tier: 'b', model: 'model-3', targetSlug: 'smoke-p6-g6/relink-2', runId: 'run-3' }, { keepModelAndRun: true });
      expect(await read()).toEqual([{ outcome: 'memo', reason: 'kept', tier: 'b', model: 'model-2', target_slug: 'smoke-p6-g6/relink-2', run_id: 'run-2' }]);
      expect(await engine.executeRaw('SELECT 1 FROM fact_relink_attempts WHERE source_id = $1', [src])).toHaveLength(1);
    } finally {
      await engine.executeRaw('DELETE FROM fact_relink_attempts WHERE source_id = $1', [src]);
    }
  },
// end smoke: upsertFactRelinkAttempt

// smoke: deleteFactRelinkMemos
  deleteFactRelinkMemos: async () => {
    // Deletes only the source's attempts of the given tier that name the target slug; other tiers, other slugs and other sources keep theirs, and a repeat deletes nothing more.
    const src = 'smoke-p6-g6-relink-del';
    const otherSrc = 'smoke-p6-g6-relink-del-o';
    const mk = (source: string, factId: number, tier: string, slug: string) =>
      engine.upsertFactRelinkAttempt(source, { factId, outcome: 'memo', reason: null, tier, model: null, targetSlug: slug, runId: null });
    try {
      await mk(src, 2147000211, 'paid', 'smoke-p6-g6/relink-t');
      await mk(src, 2147000212, 'paid', 'smoke-p6-g6/relink-t');
      await mk(src, 2147000213, 'free', 'smoke-p6-g6/relink-t');
      await mk(src, 2147000214, 'paid', 'smoke-p6-g6/relink-u');
      await mk(otherSrc, 2147000211, 'paid', 'smoke-p6-g6/relink-t');
      expect(await engine.deleteFactRelinkMemos(src, 'paid', 'smoke-p6-g6/relink-t')).toBeUndefined();
      const left = async () => (await engine.executeRaw<{ source_id: string; fact_id: string }>(
        'SELECT source_id, fact_id FROM fact_relink_attempts WHERE source_id IN ($1, $2) ORDER BY source_id, fact_id', [src, otherSrc])).map((r) => `${r.source_id}:${r.fact_id}`);
      const expected = [`${src}:2147000213`, `${src}:2147000214`, `${otherSrc}:2147000211`];
      expect(await left()).toEqual(expected);
      await engine.deleteFactRelinkMemos(src, 'paid', 'smoke-p6-g6/relink-t');
      expect(await left()).toEqual(expected);
    } finally {
      await engine.executeRaw('DELETE FROM fact_relink_attempts WHERE source_id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: deleteFactRelinkMemos

// smoke: listOpenTwinRows
  listOpenTwinRows: async () => {
    // Lists the live same-slug pages in other sources that an outside identity could read, by (source, slug) with the twinned source and the total; a private twin, a reader-restricted twin, a twin that is itself changed and no outside identity list nothing.
    const src = 'smoke-p6-g6-twin-a';
    const twinSrc = 'smoke-p6-g6-twin-b';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, twinSrc]);
    try {
      const mk = (source: string, slug: string, frontmatter: Record<string, unknown> = {}) =>
        engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.', frontmatter }, { sourceId: source });
      for (const slug of ['open', 'private', 'readers', 'both-changed']) await mk(src, `smoke-p6-g6/twin-${slug}`);
      await mk(twinSrc, 'smoke-p6-g6/twin-open');
      await mk(twinSrc, 'smoke-p6-g6/twin-private', { visibility: 'private' });
      await mk(twinSrc, 'smoke-p6-g6/twin-readers', { readable_by: ['member:smoke-p6-g6-reader'] });
      await mk(twinSrc, 'smoke-p6-g6/twin-both-changed');
      const outsider = { identity: [] as string[], satisfied: [] as string[] };
      const pages = ['open', 'private', 'readers', 'both-changed'].map((s) => ({ source_id: src, slug: `smoke-p6-g6/twin-${s}` }));
      expect(await engine.listOpenTwinRows([], [outsider])).toEqual([]);
      expect(await engine.listOpenTwinRows(pages, [outsider])).toEqual([
        { source_id: twinSrc, slug: 'smoke-p6-g6/twin-both-changed', twin_of: src, n: 2 },
        { source_id: twinSrc, slug: 'smoke-p6-g6/twin-open', twin_of: src, n: 2 },
      ]);
      // A twin that is itself part of the change is not a twin.
      const withTwinChanged = [...pages, { source_id: twinSrc, slug: 'smoke-p6-g6/twin-both-changed' }];
      expect((await engine.listOpenTwinRows(withTwinChanged, [outsider])).map((r) => r.slug)).toEqual(['smoke-p6-g6/twin-open']);
      // An outside identity named among the readers can read the restricted twin.
      const reader = { identity: ['member:smoke-p6-g6-reader'], satisfied: [] as string[] };
      expect((await engine.listOpenTwinRows(pages, [reader])).map((r) => r.slug)).toEqual(['smoke-p6-g6/twin-both-changed', 'smoke-p6-g6/twin-open', 'smoke-p6-g6/twin-readers']);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, twinSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, twinSrc]);
    }
  },
// end smoke: listOpenTwinRows

// smoke: listLiveOriginPages
  listLiveOriginPages: async () => {
    // Lists the source's live pages recording any of the paths as {id, source_path} in id order; a deleted page, a page of another source, an unlisted path and no paths list nothing.
    const src = 'smoke-p6-g6-src-lop';
    const otherSrc = 'smoke-p6-g6-src-lop-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = async (source: string, slug: string, path: string) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: source });
        await engine.executeRaw('UPDATE pages SET source_path = $2 WHERE id = $1', [page.id, path]);
        return page;
      };
      const a = await mk(src, 'smoke-p6-g6/lop-a', 'smoke-p6-g6/a.md');
      const b = await mk(src, 'smoke-p6-g6/lop-b', 'smoke-p6-g6/b.md');
      const gone = await mk(src, 'smoke-p6-g6/lop-gone', 'smoke-p6-g6/gone.md');
      await mk(src, 'smoke-p6-g6/lop-other', 'smoke-p6-g6/other.md');
      await mk(otherSrc, 'smoke-p6-g6/lop-a', 'smoke-p6-g6/a.md');
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [gone.id]);
      const rows = await engine.listLiveOriginPages(src, ['smoke-p6-g6/b.md', 'smoke-p6-g6/a.md', 'smoke-p6-g6/gone.md', 'smoke-p6-g6/none.md']);
      expect(rows).toEqual([{ id: a.id, source_path: 'smoke-p6-g6/a.md' }, { id: b.id, source_path: 'smoke-p6-g6/b.md' }]);
      expect(await engine.listLiveOriginPages(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listLiveOriginPages

// smoke: listOriginClaimants
  listOriginClaimants: async () => {
    // Lists the verdict inputs of the source's live pages among the ids in id order (revision, inline body digest, frontmatter id, tier, no-caller policy, guard, withdrawal key); a deleted page and another source's id are left out.
    const src = 'smoke-p6-g6-src-ocl';
    const otherSrc = 'smoke-p6-g6-src-ocl-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = (source: string, slug: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'claimant body.', timeline: '- 2024-01-01 claim', frontmatter }, { sourceId: source });
      const plain = await mk(src, 'smoke-p6-g6/ocl-plain', { id: 'fm-ocl-1' });
      const hidden = await mk(src, 'smoke-p6-g6/ocl-hidden', { visibility: 'private' });
      const withheld = await mk(src, 'smoke-p6-g6/ocl-withheld', {});
      const dead = await mk(src, 'smoke-p6-g6/ocl-dead', {});
      const foreign = await mk(otherSrc, 'smoke-p6-g6/ocl-foreign', {});
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [dead.id]);
      await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', 'smoke-p6-g6/ocl-withheld', 'smoke-p6-g6-hash')`, [src]);
      const ids = [foreign.id, dead.id, withheld.id, hidden.id, plain.id];
      const rows = await engine.listOriginClaimants(src, ids);
      expect(rows.map((r) => r.id)).toEqual([plain.id, hidden.id, withheld.id].sort((a, b) => a - b));
      const truth = await engine.executeRaw<{ id: string; revision: string; digest: string; trust_tier: string | null }>(
        `SELECT id, knowledge_revision::text AS revision, md5(compiled_truth) || md5(COALESCE(timeline, '')) AS digest, trust_tier::text AS trust_tier FROM pages WHERE id = ANY($1::int[])`, [[plain.id, hidden.id, withheld.id]]);
      for (const row of rows) {
        const want = truth.find((t) => Number(t.id) === row.id)!;
        expect(row).toMatchObject({ revision: want.revision, body_hash: want.digest, trust_tier: want.trust_tier });
      }
      const by = new Map(rows.map((r) => [r.id, r]));
      expect(by.get(plain.id)).toMatchObject({ slug: 'smoke-p6-g6/ocl-plain', fm_id: 'fm-ocl-1', private: true, guarded: false, restricted: false });
      expect(by.get(hidden.id)).toMatchObject({ fm_id: null, private: false, guarded: true, restricted: false });
      expect(by.get(withheld.id)).toMatchObject({ private: true, guarded: false, restricted: true });
      expect(await engine.listOriginClaimants(src, [])).toEqual([]);
      expect(await engine.listOriginClaimants(src, [foreign.id, dead.id])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM fact_withdrawals WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listOriginClaimants

// smoke: listRepairScanPages
  listRepairScanPages: async () => {
    // Reads the source's pages by one of three queries, by id: a cursor page of live pages (the legacy form keeps blank-origin pages without a database-only stamp), live pages at slugs that record a non-blank origin, and named ids in any state.
    const src = 'smoke-p6-g6-src-rsp';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = async (slug: string, path: string | null, extra: { reason?: string; deleted?: boolean } = {}) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'scan body.' }, { sourceId: src });
        await engine.executeRaw('UPDATE pages SET source_path = $2, database_only_reason = $3 WHERE id = $1', [page.id, path, extra.reason ?? null]);
        if (extra.deleted) await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [page.id]);
        return page.id;
      };
      const withPath = await mk('smoke-p6-g6/rsp-a', 'smoke-p6-g6/a.md');
      const second = await mk('smoke-p6-g6/rsp-b', 'smoke-p6-g6/b.md');
      const bare = await mk('smoke-p6-g6/rsp-bare', null);
      const blank = await mk('smoke-p6-g6/rsp-blank', '  ');
      const stamped = await mk('smoke-p6-g6/rsp-stamped', null, { reason: 'smoke-p6-g6 database only' });
      const dead = await mk('smoke-p6-g6/rsp-dead', 'smoke-p6-g6/dead.md', { deleted: true });
      const ids = (rows: Array<{ id: number }>) => rows.map((r) => r.id);
      const live = [withPath, second, bare, blank, stamped];
      expect(ids(await engine.listRepairScanPages(src, { afterId: withPath - 1, limit: 100 }))).toEqual(live);
      expect(ids(await engine.listRepairScanPages(src, { afterId: withPath - 1, limit: 3 }))).toEqual([withPath, second, bare]);
      expect(ids(await engine.listRepairScanPages(src, { afterId: bare, limit: 100 }))).toEqual([blank, stamped]);
      expect(ids(await engine.listRepairScanPages(src, { afterId: withPath - 1, limit: 100, legacy: true }))).toEqual([bare, blank]);
      expect(ids(await engine.listRepairScanPages(src, { slugs: ['smoke-p6-g6/rsp-b', 'smoke-p6-g6/rsp-bare', 'smoke-p6-g6/rsp-blank', 'smoke-p6-g6/rsp-dead'] }))).toEqual([second]);
      const named = await engine.listRepairScanPages(src, { ids: [dead, withPath, 2147000000] });
      expect(named.map((r) => [r.id, r.deleted])).toEqual([[withPath, false], [dead, true]]);
      const [truth] = await engine.executeRaw<{ revision: string; content_hash: string | null }>('SELECT knowledge_revision::text AS revision, content_hash FROM pages WHERE id = $1', [withPath]);
      expect(named[0]).toMatchObject({ slug: 'smoke-p6-g6/rsp-a', revision: truth!.revision, content_hash: truth!.content_hash, source_path: 'smoke-p6-g6/a.md', source_uri: null, database_only_reason: null });
      expect(typeof named[0]!.updated_ms).toBe('number');
      expect(Math.abs(named[0]!.updated_ms - Date.now())).toBeLessThan(10 * 60 * 1000);
      expect((await engine.listRepairScanPages(src, { ids: [stamped] }))[0]!.database_only_reason).toBe('smoke-p6-g6 database only');
      expect(await engine.listRepairScanPages('smoke-p6-g6-src-rsp-none', { afterId: 0, limit: 10 })).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listRepairScanPages

// smoke: listSafeChunksPending
  listSafeChunksPending: async () => {
    // Lists the sources' live pages below the safe chunker version in id order with page kind, whether the re-seal can rebuild them and their body size; a current page, a deleted page and another source's page are left out.
    const src = 'smoke-p6-g6-src-scp';
    const otherSrc = 'smoke-p6-g6-src-scp-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mk = async (source: string, slug: string, version: number, extra: { kind?: string; path?: string; deleted?: boolean } = {}) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'twelve chars', timeline: '- 2024-01-01 abcde' }, { sourceId: source });
        await engine.executeRaw('UPDATE pages SET chunker_version = $2, page_kind = $3, source_path = $4 WHERE id = $1', [page.id, version, extra.kind ?? 'markdown', extra.path ?? null]);
        if (extra.deleted) await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [page.id]);
        return page.id;
      };
      const stale = await mk(src, 'smoke-p6-g6/scp-stale', 3);
      const code = await mk(src, 'smoke-p6-g6/scp-code', 1, { kind: 'code', path: 'smoke-p6-g6/x.ts' });
      const codeNoFile = await mk(src, 'smoke-p6-g6/scp-code-nofile', 2, { kind: 'code' });
      await mk(src, 'smoke-p6-g6/scp-current', 4);
      await mk(src, 'smoke-p6-g6/scp-dead', 3, { deleted: true });
      await mk(otherSrc, 'smoke-p6-g6/scp-foreign', 3);
      const rows = await engine.listSafeChunksPending([src]);
      expect(rows.map((r) => [r.id, r.page_kind, r.rebuildable, r.chars])).toEqual([
        [stale, 'markdown', true, 'twelve chars'.length + '- 2024-01-01 abcde'.length],
        [code, 'code', true, 30],
        [codeNoFile, 'code', false, 30],
      ]);
      expect(rows.every((r) => r.source_id === src && typeof r.id === 'number' && typeof r.chars === 'number')).toBe(true);
      expect((await engine.listSafeChunksPending([src, otherSrc])).map((r) => r.slug)).toEqual([
        'smoke-p6-g6/scp-stale', 'smoke-p6-g6/scp-code', 'smoke-p6-g6/scp-code-nofile', 'smoke-p6-g6/scp-foreign']);
      expect(await engine.listSafeChunksPending([])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
// end smoke: listSafeChunksPending

// smoke: listTwinMergeLosers
  listTwinMergeLosers: async () => {
    // Reads what moving the twin into the survivor would land on: link rows on a shared key (with whether they agree), transition rows, the twin's timeline entries whose detail differs from the survivor's and the raw-data sources whose payload differs; a pair with no clash lists nothing.
    const src = 'smoke-p6-g6-src-tml';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: src });
      const survivor = await mk('smoke-p6-g6/tml-survivor');
      const twin = await mk('smoke-p6-g6/tml-twin');
      const same = await mk('smoke-p6-g6/tml-same');
      const differs = await mk('smoke-p6-g6/tml-differs');
      const quiet = await mk('smoke-p6-g6/tml-quiet');
      const link = async (from: number, to: number, context: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context) VALUES ($1, $2, 'mentions', 'markdown', $3) RETURNING id`, [from, to, context]))[0]!.id);
      const twinSame = await link(twin.id, same.id, 'identical');
      await link(survivor.id, same.id, 'identical');
      const twinDiffers = await link(twin.id, differs.id, 'twin says');
      await link(survivor.id, differs.id, 'survivor says');
      await link(twin.id, quiet.id, 'no clash');
      const transition = async (from: number, precision: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, date_precision, producer) VALUES ($1, $2, $3, 'works_at', 'start', '2024-01-01', $4, 'manual') RETURNING id`,
          [src, from, same.id, precision]))[0]!.id);
      const twinTransition = await transition(twin.id, 'month');
      await transition(survivor.id, 'day');
      const entry = async (page: number, detail: string, summary: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2024-02-02', 'smoke', $2, $3) RETURNING id`, [page, summary, detail]))[0]!.id);
      const twinEntry = await entry(twin.id, 'twin detail', 'shared summary');
      await entry(survivor.id, 'survivor detail', 'shared summary');
      await entry(twin.id, 'same detail', 'agreeing summary');
      await entry(survivor.id, 'same detail', 'agreeing summary');
      const raw = (page: number, source: string, data: string) => engine.executeRaw('INSERT INTO raw_data (page_id, source, data) VALUES ($1, $2, $3::text::jsonb)', [page, source, data]);
      await raw(twin.id, 'smoke-b', '{"v":1}');
      await raw(survivor.id, 'smoke-b', '{"v":2}');
      await raw(twin.id, 'smoke-a', '{"v":1}');
      await raw(survivor.id, 'smoke-a', '{"v":1}');
      await raw(twin.id, 'smoke-c', '{"v":3}');
      const losers = await engine.listTwinMergeLosers(survivor.id, twin.id);
      expect(losers.links.map((l) => [l.id, l.link_source, l.same])).toEqual([[twinSame, 'markdown', true], [twinDiffers, 'markdown', false]].sort((a, b) => (a[0] as number) - (b[0] as number)));
      expect(losers.transitions).toEqual([{ id: twinTransition, producer: 'manual', same: false }]);
      expect(losers.timeline).toEqual([{ id: twinEntry }]);
      expect(losers.raw_data).toEqual([{ source: 'smoke-b' }]);
      const lone = await mk('smoke-p6-g6/tml-lone');
      expect(await engine.listTwinMergeLosers(quiet.id, lone.id)).toEqual({ links: [], transitions: [], timeline: [], raw_data: [] });
    } finally {
      await engine.executeRaw('DELETE FROM link_transitions WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listTwinMergeLosers

// smoke: listUnreviewedSyncTombstones
  listUnreviewedSyncTombstones: async () => {
    // Lists the managed-sync tombstones whose content no live page of their source holds, oldest first, marking those older than the cutoff expired; a tombstone no sync made and one a live twin backs are left out.
    const src = 'smoke-p6-g6-src-ust';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = async (slug: string, hash: string, ageHours: number | null, syncMade: boolean) => {
        const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `body of ${slug}` }, { sourceId: src });
        await engine.executeRaw('UPDATE pages SET content_hash = $2 WHERE id = $1', [page.id, hash]);
        if (ageHours !== null) {
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - ($2 || ' hours')::interval WHERE id = $1`, [page.id, String(ageHours)]);
          if (syncMade) {
            await engine.executeRaw(
              `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) SELECT 'sync-delete-tombstone', id::text, jsonb_build_array(jsonb_build_object('deleted_at', deleted_at)) FROM pages WHERE id = $1`, [page.id]);
          }
        }
        return page.id;
      };
      const old = await mk('smoke-p6-g6/ust-old', 'smoke-p6-g6-ust-h1', 48, true);
      const fresh = await mk('smoke-p6-g6/ust-fresh', 'smoke-p6-g6-ust-h2', 1, true);
      await mk('smoke-p6-g6/ust-manual', 'smoke-p6-g6-ust-h3', 5, false);
      await mk('smoke-p6-g6/ust-backed', 'smoke-p6-g6-ust-h4', 5, true);
      await mk('smoke-p6-g6/ust-twin', 'smoke-p6-g6-ust-h4', null, false);
      const mine = async (hours: number) => (await engine.listUnreviewedSyncTombstones(hours)).filter((r) => r.source_id === src);
      expect((await mine(24)).map((r) => [r.id, r.slug, r.expired])).toEqual([[old, 'smoke-p6-g6/ust-old', true], [fresh, 'smoke-p6-g6/ust-fresh', false]]);
      expect((await mine(0)).map((r) => r.expired)).toEqual([true, true]);
      expect((await mine(100000)).map((r) => r.expired)).toEqual([false, false]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-delete-tombstone' AND fingerprint IN (SELECT id::text FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listUnreviewedSyncTombstones

// smoke: listOverwriteLivePages
  listOverwriteLivePages: async () => {
    // Reads each named page's revision, writing request, content columns and its tags in tag order ([] with none), deleted pages included, and names nothing for ids that match no page.
    const src = 'smoke-p6-g6-src-olp';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const tagged = await engine.putPage('smoke-p6-g6/olp-tagged', { type: 'note', title: 'Tagged', compiled_truth: 'tagged body.', timeline: 'tagged timeline.', frontmatter: { k: 'v' } }, { sourceId: src });
      const bare = await engine.putPage('smoke-p6-g6/olp-bare', { type: 'person', title: 'Bare', compiled_truth: 'bare body.' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO tags (page_id, tag) VALUES ($1, 'smoke-zeta'), ($1, 'smoke-alpha')`, [tagged.id]);
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [bare.id]);
      const rows = await engine.listOverwriteLivePages([bare.id, tagged.id, 2147483000]);
      expect(rows.length).toBe(2);
      const t = rows.find((r) => Number(r.page_id) === tagged.id)!;
      const b = rows.find((r) => Number(r.page_id) === bare.id)!;
      expect(t.tags).toEqual(['smoke-alpha', 'smoke-zeta']);
      expect([t.title, t.type, t.compiled_truth, t.timeline, t.frontmatter]).toEqual(['Tagged', 'note', 'tagged body.', 'tagged timeline.', expect.objectContaining({ k: 'v' })]);
      expect(typeof t.revision).toBe('string');
      expect(b.tags).toEqual([]);
      expect([b.title, b.type]).toEqual(['Bare', 'person']);
      expect(await engine.listOverwriteLivePages([])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM tags WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listOverwriteLivePages

// smoke: listVersionsAfter
  listVersionsAfter: async () => {
    // Lists the page versions of the named pages with an id over the cursor, in id order, carrying the content columns; an id at or past the last version, other pages and no pages list nothing.
    const src = 'smoke-p6-g6-src-lva';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const one = await engine.putPage('smoke-p6-g6/lva-one', { type: 'note', title: 'One', compiled_truth: 'first.' }, { sourceId: src });
      const other = await engine.putPage('smoke-p6-g6/lva-other', { type: 'note', title: 'Other', compiled_truth: 'other.' }, { sourceId: src });
      const v1 = await engine.createVersion('smoke-p6-g6/lva-one', { sourceId: src });
      await engine.putPage('smoke-p6-g6/lva-one', { type: 'note', title: 'One', compiled_truth: 'second.' }, { sourceId: src });
      const v2 = await engine.createVersion('smoke-p6-g6/lva-one', { sourceId: src });
      const vOther = await engine.createVersion('smoke-p6-g6/lva-other', { sourceId: src });
      expect(Number(v2.id)).toBeGreaterThan(Number(v1.id));
      const all = await engine.listVersionsAfter([one.id], Number(v1.id) - 1);
      expect(all.map((r) => [Number(r.id), Number(r.page_id), r.compiled_truth])).toEqual([[Number(v1.id), one.id, 'first.'], [Number(v2.id), one.id, 'second.']]);
      expect(all[0]!.title).toBe('One');
      expect(all[0]!.write_request_id ?? null).toBeNull();
      expect((await engine.listVersionsAfter([one.id], Number(v1.id))).map((r) => Number(r.id))).toEqual([Number(v2.id)]);
      expect((await engine.listVersionsAfter([one.id, other.id], Number(v2.id) - 1)).map((r) => Number(r.id))).toEqual([Number(v2.id), Number(vOther.id)].sort((a, b) => a - b));
      expect(await engine.listVersionsAfter([one.id], Number(v2.id))).toEqual([]);
      expect(await engine.listVersionsAfter([], 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM page_versions WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listVersionsAfter

// smoke: readPageVersionRow
  readPageVersionRow: async () => {
    // Reads the whole page_versions row of a version of the named page; the same id under another page, and an id no row holds, read null.
    const src = 'smoke-p6-g6-src-rpv';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/rpv-page', { type: 'note', title: 'Versioned', compiled_truth: 'versioned body.' }, { sourceId: src });
      const other = await engine.putPage('smoke-p6-g6/rpv-other', { type: 'note', title: 'Other', compiled_truth: 'other body.' }, { sourceId: src });
      const version = await engine.createVersion('smoke-p6-g6/rpv-page', { sourceId: src });
      const row = await engine.readPageVersionRow(Number(version.id), page.id);
      expect(row).not.toBeNull();
      expect([Number(row!.id), Number(row!.page_id), row!.compiled_truth]).toEqual([Number(version.id), page.id, 'versioned body.']);
      expect(row!.title).toBe('Versioned');
      expect(await engine.readPageVersionRow(Number(version.id), other.id)).toBeNull();
      expect(await engine.readPageVersionRow(Number(version.id) + 1000000, page.id)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM page_versions WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: readPageVersionRow

// smoke: listStaleAtoms
  listStaleAtoms: async () => {
    // Lists the live atoms whose origin page is gone (nothing else bound) or changed past them with an unmanaged atom already extracted from the new content, gone first and then by id; imported, origin-less, managed-uncompleted and current atoms are left out, and an atom id narrows to that atom.
    const src = 'smoke-p6-g6-src-lsa';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const origin = await engine.putPage('smoke-p6-g6/lsa-origin', { type: 'note', title: 'Origin', compiled_truth: 'origin body.' }, { sourceId: src });
      const [{ content_hash: originHash, incarnation }] = await engine.executeRaw<{ content_hash: string; incarnation: string }>(
        'SELECT p.content_hash, s.incarnation::text AS incarnation FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.id = $1', [origin.id]);
      const prefix = originHash.slice(0, 16);
      const atom = (slug: string, frontmatter: Record<string, unknown>) =>
        engine.putPage(slug, { type: 'atom', title: slug, compiled_truth: `atom ${slug}`, frontmatter }, { sourceId: src });
      const changed = await atom('smoke-p6-g6/lsa-changed', { source_slug: 'smoke-p6-g6/lsa-origin', source_hash: 'ffffffffffffffff' });
      const current = await atom('smoke-p6-g6/lsa-current', { source_slug: 'smoke-p6-g6/lsa-origin', source_hash: prefix });
      const gone = await atom('smoke-p6-g6/lsa-gone', { source_slug: 'smoke-p6-g6/lsa-missing', source_hash: 'ffffffffffffffff' });
      await atom('smoke-p6-g6/lsa-imported', { source_slug: 'smoke-p6-g6/lsa-missing', imported_from: 'elsewhere' });
      await atom('smoke-p6-g6/lsa-no-origin', { source_slug: '' });
      await atom('smoke-p6-g6/lsa-managed', { source_slug: 'smoke-p6-g6/lsa-origin', source_hash: 'ffffffffffffffff', managed_extraction: 'true' });
      const rows = await engine.listStaleAtoms([src], null);
      expect(rows.map((r) => [r.id, r.class, r.managed, r.slug])).toEqual([
        [gone.id, 'origin_gone', false, 'smoke-p6-g6/lsa-gone'],
        [changed.id, 'origin_changed', false, 'smoke-p6-g6/lsa-changed'],
      ]);
      expect(rows[0]).toMatchObject({ source_id: src, incarnation, origin_slug: 'smoke-p6-g6/lsa-missing', origin_page_id: null, origin_hash: null, evidence: null });
      expect(rows[1]).toMatchObject({ origin_slug: 'smoke-p6-g6/lsa-origin', origin_page_id: origin.id, origin_hash: originHash, evidence: `unmanaged:${current.id}` });
      expect(typeof rows[1]!.revision).toBe('string');
      expect(rows[1]!.chars).toBe('atom smoke-p6-g6/lsa-changed'.length);
      expect((await engine.listStaleAtoms([src], changed.id)).map((r) => r.id)).toEqual([changed.id]);
      expect(await engine.listStaleAtoms([src], current.id)).toEqual([]);
      expect(await engine.listStaleAtoms([], null)).toEqual([]);
      await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [origin.id]);
      expect((await engine.listStaleAtoms([src], null)).map((r) => [r.class, r.origin_hash]).filter((r) => r[0] === 'origin_gone').length).toBe(4);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: listStaleAtoms

// smoke: readAtomGeneration
  readAtomGeneration: async () => {
    // Reads the generation a page's atom ledger holds for a content: 0 with no ledger row, the keep generation for the kept content and the current generation for any other.
    const pageId = 2147480001;
    const ledger = (keys: string) => engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('managed-atoms-generation', $1, $2::text::jsonb)`, [String(pageId), keys]);
    try {
      expect(await engine.readAtomGeneration(pageId, 'smoke-p6-g6-hash')).toBe(0);
      await ledger('[{"generation":5,"keep":"smoke-p6-g6-kept","keep_generation":3}]');
      expect(await engine.readAtomGeneration(pageId, 'smoke-p6-g6-kept')).toBe(3);
      expect(await engine.readAtomGeneration(pageId, 'smoke-p6-g6-other')).toBe(5);
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms-generation' AND fingerprint = $1`, [String(pageId)]);
      await ledger('[{"generation":2,"keep":null,"keep_generation":null}]');
      expect(await engine.readAtomGeneration(pageId, 'smoke-p6-g6-kept')).toBe(2);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms-generation' AND fingerprint = $1`, [String(pageId)]);
    }
  },
// end smoke: readAtomGeneration

// smoke: recordAtomGenerationBump
  recordAtomGenerationBump: async () => {
    // Starts a page's atom generation at 1 and increments it on each bump, stores the kept content and its generation, and drops the extraction state and the managed-atoms runs of every other content while the kept content's (and other pages') are left.
    const src = 'smoke-p6-g6-src-agb';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/agb-page', { type: 'note', title: 'Origin', compiled_truth: 'origin body.' }, { sourceId: src });
      const twin = await engine.putPage('smoke-p6-g6/agb-twin', { type: 'note', title: 'Twin', compiled_truth: 'twin body.' }, { sourceId: src });
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [src]);
      const state = (pageId: number, hash: string) => engine.executeRaw(
        'INSERT INTO extract_atoms_page_state (source_incarnation, page_id, content_hash) VALUES ($1::uuid, $2, $3)', [incarnation, pageId, hash]);
      const run = (pageId: number, hash: string) => engine.executeRaw(
        `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('managed-atoms', $1, $2::text::jsonb)`,
        [`smoke-p6-g6-run-${pageId}-${hash}`, JSON.stringify([{ sourceId: src, kind: 'page', pageId: String(pageId), contentHash: hash }])]);
      await state(page.id, 'smoke-p6-g6-keep');
      await state(page.id, 'smoke-p6-g6-drop');
      await state(twin.id, 'smoke-p6-g6-drop');
      await run(page.id, 'smoke-p6-g6-keep');
      await run(page.id, 'smoke-p6-g6-drop');
      await run(twin.id, 'smoke-p6-g6-drop');
      await engine.recordAtomGenerationBump(src, incarnation, page.id, 'smoke-p6-g6-keep', 4);
      expect(await engine.readAtomGeneration(page.id, 'smoke-p6-g6-keep')).toBe(4);
      expect(await engine.readAtomGeneration(page.id, 'smoke-p6-g6-drop')).toBe(1);
      const states = await engine.executeRaw<{ page_id: number; content_hash: string }>(
        'SELECT page_id, content_hash FROM extract_atoms_page_state WHERE source_incarnation = $1::uuid ORDER BY page_id, content_hash', [incarnation]);
      expect(states.map((r) => [r.page_id, r.content_hash])).toEqual([[page.id, 'smoke-p6-g6-keep'], [twin.id, 'smoke-p6-g6-drop']]);
      const runs = await engine.executeRaw<{ fingerprint: string }>(`SELECT fingerprint FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint LIKE 'smoke-p6-g6-run-%' ORDER BY fingerprint`);
      expect(runs.map((r) => r.fingerprint).sort()).toEqual([`smoke-p6-g6-run-${page.id}-smoke-p6-g6-keep`, `smoke-p6-g6-run-${twin.id}-smoke-p6-g6-drop`].sort());
      await engine.recordAtomGenerationBump(src, incarnation, page.id, null, null);
      expect(await engine.readAtomGeneration(page.id, 'smoke-p6-g6-anything')).toBe(2);
      expect(await engine.executeRaw('SELECT 1 FROM extract_atoms_page_state WHERE source_incarnation = $1::uuid AND page_id = $2', [incarnation, page.id])).toEqual([]);
      expect((await engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint LIKE $1`, [`smoke-p6-g6-run-${page.id}-%`])).length).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms' AND fingerprint LIKE 'smoke-p6-g6-run-%'`);
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-atoms-generation' AND fingerprint IN (SELECT id::text FROM pages WHERE source_id = $1)`, [src]);
      await engine.executeRaw('DELETE FROM extract_atoms_page_state WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: recordAtomGenerationBump

// smoke: upsertFenceTrendRunRecord
  upsertFenceTrendRunRecord: async () => {
    // Stores a sync run's trend record as the one record of a new parent, and on a rewrite replaces the record but keeps the day the first write recorded, so a run counts once.
    const op = 'smoke-p6-g6-fence-trend';
    const fingerprint = 'smoke-p6-g6-run';
    const read = async () => (await engine.executeRaw<{ completed_keys: unknown }>('SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, fingerprint])).map((r) => r.completed_keys);
    try {
      await engine.upsertFenceTrendRunRecord(op, fingerprint, { day: '2024-01-01', n: 1 });
      expect(await read()).toEqual([[{ day: '2024-01-01', n: 1 }]]);
      await engine.upsertFenceTrendRunRecord(op, fingerprint, { day: '2024-03-03', n: 2 });
      expect(await read()).toEqual([[{ day: '2024-01-01', n: 2 }]]);
      await engine.upsertFenceTrendRunRecord(op, `${fingerprint}-b`, { day: '2024-05-05', n: 3 });
      expect((await engine.executeRaw('SELECT 1 FROM op_checkpoints WHERE op = $1', [op])).length).toBe(2);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [op]);
    }
  },
// end smoke: upsertFenceTrendRunRecord

// smoke: claimCoalescedGitEffects
  claimCoalescedGitEffects: async () => {
    // Claims up to the limit of a worktree's ready single-file git effects for its owning host, earliest due first, each running under a fresh token stamped with the owner; grouped, scanning and versioned effects, effects not yet due and settled ones are left, and another host or an unowned worktree claims nothing.
    const src = 'smoke-p6-g6-src-cge';
    const hostId = '00000000-0000-4000-8000-0000000006c2';
    const worktreeId = '00000000-0000-4000-8000-0000000006c3';
    const wrongHost = '00000000-0000-4000-8000-0000000006c4';
    const ownerJson = JSON.stringify({ pid: 4242, nonce: 'smoke-p6-g6', start: 'now' });
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1, $2)', [worktreeId, hostId]);
      const request = async () => (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation)
        SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g6/cge', $2, 'd', '{}'::jsonb, 0, 0 FROM sources WHERE id = $1 RETURNING id`, [src, worktreeId]))[0]!.id;
      const effect = async (data: string, state: string, minutesAgo: number) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_effects (request_id, kind, data, source_id, source_incarnation, worktree_id, state, next_attempt_at)
         SELECT $1, 'git', $2::text::jsonb, id, incarnation, $3, $4, now() - ($5 || ' minutes')::interval FROM sources WHERE id = $6 RETURNING id`,
        [await request(), data, worktreeId, state, String(minutesAgo), src]))[0]!.id);
      const first = await effect('{"relative_path":"a.md"}', 'queued', 3);
      const second = await effect('{"relative_path":"b.md"}', 'queued', 2);
      await effect('{"relative_path":"c.md","targets":[]}', 'queued', 5);
      await effect('{"relative_path":"d.md","source_scan":true}', 'queued', 5);
      await effect('{"relative_path":"e.md","version":1}', 'queued', 5);
      await effect('{"relative_path":"f.md"}', 'committed', 5);
      await effect('{"relative_path":"g.md"}', 'queued', -10);
      const claim = (limit: number, host = hostId) => engine.claimCoalescedGitEffects<{ id: string; state: string; attempts: number; execution_token: string | null; claim_owner: { token: string; owner: unknown } }>(
        { hostId: host, worktreeId, limit, deadOwners: [], ownerJson });
      expect(await claim(5, wrongHost)).toEqual([]);
      const one = await claim(1);
      expect(one.map((r) => Number(r.id))).toEqual([first]);
      expect(one[0]).toMatchObject({ state: 'running', attempts: 1 });
      expect(one[0]!.execution_token).toMatch(/^[0-9a-f-]{36}$/);
      expect(one[0]!.claim_owner).toEqual({ token: one[0]!.execution_token!, owner: { pid: 4242, nonce: 'smoke-p6-g6', start: 'now' } });
      expect((await claim(5)).map((r) => Number(r.id))).toEqual([second]);
      expect(await claim(5)).toEqual([]);
      await expect(engine.claimCoalescedGitEffects({ hostId: 'not-a-uuid', worktreeId, limit: 1, deadOwners: [], ownerJson })).rejects.toThrow();
    } finally {
      await engine.executeRaw('DELETE FROM persistence_effects WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_requests WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: claimCoalescedGitEffects

// smoke: gitEffectStore
  gitEffectStore: async () => {
    // Serves the Git runner's worktree checks (a queued or running request is a pending publication; a request holding recovery makes the worktree recovering and is a publication in flight once settled), requeues claimed effects publication_pending only under their own token, and settles claimed effects committed or failed targets_parked.
    const src = 'smoke-p6-g6-src-ges';
    const worktreeId = '00000000-0000-4000-8000-0000000006c5';
    const token = '00000000-0000-4000-8000-0000000006c6';
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
      await engine.executeRaw('INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1, $2)', [worktreeId, '00000000-0000-4000-8000-0000000006c2']);
      const store = await engine.gitEffectStore();
      const request = async (state: string, recovery: string | null) => (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, recovery)
        SELECT 'local_cli', 'smoke', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g6/ges', $2, 'd', '{}'::jsonb, 0, 0, $3, $4::text::jsonb FROM sources WHERE id = $1 RETURNING id`,
        [src, worktreeId, state, recovery]))[0]!.id;
      const effect = async (requestId: string | null, data: string) => Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_effects (request_id, kind, data, source_id, source_incarnation, worktree_id, state, execution_token, claim_expires_at)
         SELECT $1, 'git', $2::text::jsonb, id, incarnation, $3, 'running', $4::uuid, now() + interval '2 minutes' FROM sources WHERE id = $5 RETURNING id`,
        [requestId ?? await request('committed', null), data, worktreeId, token, src]))[0]!.id);
      const effectRow = async (id: number) => (await engine.executeRaw<{ state: string; execution_token: string | null; error_code: string | null; outcome: unknown; next_attempt_at: string | Date }>(
        'SELECT state, execution_token, error_code, outcome, next_attempt_at FROM persistence_effects WHERE id = $1', [id]))[0]!;

      expect(await store.publicationsPending(worktreeId)).toBe(false);
      expect(await store.worktreeRecovering(worktreeId)).toBe(false);
      expect((await store.recoveringPublications(worktreeId))?.publishing ?? null).toBeNull();
      await request('committed', null);
      expect(await store.publicationsPending(worktreeId)).toBe(false);
      const queued = await request('queued', null);
      expect(await store.publicationsPending(worktreeId)).toBe(true);
      await engine.executeRaw('UPDATE persistence_requests SET state = $2 WHERE id = $1', [queued, 'committed']);
      expect(await store.publicationsPending(worktreeId)).toBe(false);

      const held = await request('committed', '{"k":1}');
      expect(await store.worktreeRecovering(worktreeId)).toBe(true);
      expect(await store.recoveringPublications(worktreeId)).toEqual({ publishing: true });
      await engine.executeRaw('UPDATE persistence_requests SET state = $2 WHERE id = $1', [held, 'queued']);
      expect(await store.recoveringPublications(worktreeId)).toEqual({ publishing: false });
      await engine.executeRaw('UPDATE persistence_requests SET recovery = NULL, state = $2 WHERE id = $1', [held, 'committed']);
      expect(await store.worktreeRecovering(worktreeId)).toBe(false);

      const yielded = await effect(null, '{"relative_path":"a.md"}');
      await store.yieldToPublications([{ id: String(yielded), token: '00000000-0000-4000-8000-0000000006ff' }], 60000);
      expect((await effectRow(yielded)).state).toBe('running');
      await store.yieldToPublications([{ id: String(yielded), token: null }], 60000);
      expect((await effectRow(yielded)).state).toBe('running');
      await store.yieldToPublications([{ id: String(yielded), token }], 60000);
      const requeued = await effectRow(yielded);
      expect([requeued.state, requeued.execution_token, requeued.error_code]).toEqual(['queued', null, 'publication_pending']);
      expect(new Date(requeued.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 30000);

      const clean = await effect(null, '{"relative_path":"b.md","parked":[]}');
      const parked = await effect(null, '{"relative_path":"c.md","parked":["t"]}');
      await store.recordPlainOutcome([{ id: String(clean), token: '00000000-0000-4000-8000-0000000006ff' }], '{"ok":0}');
      expect((await effectRow(clean)).state).toBe('running');
      await store.recordPlainOutcome([{ id: String(clean), token }, { id: String(parked), token }], '{"ok":1}');
      const done = await effectRow(clean);
      expect([done.state, done.execution_token, done.error_code, done.outcome]).toEqual(['committed', null, null, { ok: 1 }]);
      const failed = await effectRow(parked);
      expect([failed.state, failed.execution_token, failed.error_code, failed.outcome]).toEqual(['failed', null, 'targets_parked', { ok: 1 }]);
    } finally {
      await engine.executeRaw('DELETE FROM persistence_effects WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_requests WHERE worktree_id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1', [worktreeId]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
// end smoke: gitEffectStore

