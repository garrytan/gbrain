/**
 * `gbrain repair stuck-recovery` keeps what an abandoned write was saving. Someone edits a page's file after gbrain
 * wrote it and before the save finished, so the save is stuck; the edit wins, and the text gbrain was asked to save is
 * in the backup directory and named to the user. Before, only its hash was left once the receipt was compacted.
 */
// Value: protects=the text of a save that an outside edit stopped; fails_when=the repair ends the save without keeping its text or without saying where it is; why_new=the existing cases check the prior and disk versions only; retires=n/a.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const op = (name: string) => operations.find(entry => entry.name === name)!;
const page = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n\n${body}\n`;
const EDIT = page('A', 'Edited by hand.');
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };

async function savePage(ctx: OperationContext, slug: string, body: string) {
  return await op('put_page').handler(ctx, { slug, content: page('A', body), request_id: randomUUID(), wait_ms: 30_000 }) as { state: string; revision: string };
}

/** Runs `save` while someone edits the file between gbrain's file write and the end of the save; the save must be stuck. */
async function stuckSave(engine: BrainEngine, root: string, requestId: string, save: () => Promise<unknown>) {
  let edits = 0;
  installFaultHook(async (point, detail) => {
    if (detail.requestId !== requestId || point !== 'publication:after_publication' || edits) return;
    edits++;
    writeFileSync(join(root, 'notes/a.md'), EDIT);
    throw Object.assign(new Error('database interruption'), { code: 'CONNECTION_CLOSED' });
  });
  await save().catch(() => undefined);
  installFaultHook(undefined);
  expect(edits).toBe(1);
  expect(await engine.executeRaw('SELECT state, blocked_reason FROM persistence_requests WHERE request_id=$1::uuid', [requestId])).toEqual([{ state: 'recovering', blocked_reason: 'unexpected_file_bytes' }]);
}

async function repair(engine: BrainEngine, keep: 'disk' | 'prior', beforeApply?: (preview: { write_text_path?: string }, previewAgain: () => Promise<unknown>) => Promise<void>) {
  const run = async (opts: Record<string, unknown>) => (await repairRunner(engine, { apply: opts.apply === true }))
    .run('stuck-recovery', await resolveRepairScope(engine, 'default'), { sourceFlag: 'default', explicit: true, ...opts } as never);
  const preview = await run({});
  await beforeApply?.((preview.details!.recoveries as Array<{ write_text_path?: string }>)[0]!, () => run({}));
  const result = await run({ apply: true, expect: preview.preview_hash, keep });
  expect(result.outcomes).toEqual({ resolved: 1 });
  return { preview: (preview.details!.recoveries as Array<{ write_text_path?: string }>)[0]!,
    detail: result.outcome_items![0]!.detail as { request_state: string; next: string; backup_dir: string; write_text_path?: string } };
}

/** Runs the apply until it recorded its backups, and stops it before it touches a file or the request; returns its journal. */
async function stopAfterBackup(engine: BrainEngine, keep: 'disk' | 'prior') {
  const transaction = engine.transaction;
  let started = false;
  installFaultHook(async point => { if (point === 'stuck_recovery:backed_up') started = true; });
  engine.transaction = (async (...args: Parameters<BrainEngine['transaction']>) => {
    if (started) throw new Error('killed here');
    return await (transaction as (...a: unknown[]) => Promise<unknown>).apply(engine, args);
  }) as BrainEngine['transaction'];
  try { await repair(engine, keep).then(() => null, () => null); } finally { engine.transaction = transaction; installFaultHook(undefined); }
  const [journal] = await engine.executeRaw<{ completed_keys: Array<{ phase: string; backup_dir: string; preview_hash: string }> }>("SELECT completed_keys FROM op_checkpoints WHERE op='stuck-recovery-resolution'");
  expect(journal!.completed_keys[0]!.phase).toBe('backed_up');
  return journal!.completed_keys[0]!;
}

async function resume(engine: BrainEngine, keep: 'disk' | 'prior', previewHash: string) {
  const result = await (await repairRunner(engine, { apply: true })).run('stuck-recovery', await resolveRepairScope(engine, 'default'), { sourceFlag: 'default', explicit: true, expect: previewHash, keep } as never);
  expect(result.outcomes).toEqual({ resolved: 1 });
  return result.outcome_items![0]!.detail as { request_state: string; next: string; backup_dir: string; write_text_path?: string };
}

/** Starts a page upload of `parts` and gets its save stuck. */
async function stuckUpload(engine: BrainEngine, ctx: OperationContext, root: string, parts: string[], revision: string) {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex'), requestId = randomUUID(), content = parts.join('');
  const begun = await op('begin_page_upload').handler(ctx, { slug: 'notes/a', mode: 'replace', total_bytes: Buffer.byteLength(content), sha256: hash(content), expected_revision: revision, request_id: requestId }) as { upload_id: string };
  for (const [part, text] of parts.entries()) await op('upload_page_part').handler(ctx, { upload_id: begun.upload_id, part, text, part_sha256: hash(text) });
  await stuckSave(engine, root, requestId, () => op('commit_page_upload').handler(ctx, { upload_id: begun.upload_id, wait_ms: 3000 }));
}

for (const backend of testBackends()) for (const strict of [true, false]) describe(`[${backend}] a stuck save's text, ${strict ? 'git-canonical' : 'mixed'} source`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  afterEach(() => installFaultHook(undefined));
  const brain = (fn: Parameters<typeof managedBrain>[0]) => managedBrain(async fixture => {
    if (strict) await fixture.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    await fn(fixture);
  }, { databaseUrl, setup });

  test('--keep disk keeps the edit and the whole text put_page was saving, and says where', () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID(), content = page('A', 'What the agent was saving.');
    await stuckSave(engine, root, requestId, () => op('put_page').handler(ctx, { slug: 'notes/a', content, request_id: requestId, expected_revision: first.revision, wait_ms: 3000 }));
    const { preview, detail } = await repair(engine, 'disk');
    expect(readFileSync(join(root, 'notes/a.md'), 'utf8')).toBe(EDIT);
    expect(detail.write_text_path).toBe(join(detail.backup_dir, 'write.md'));
    expect(preview.write_text_path).toBe(detail.write_text_path!);
    expect(readFileSync(detail.write_text_path!, 'utf8')).toContain('What the agent was saving.');
    expect(statSync(detail.write_text_path!).mode & 0o777).toBe(0o600);
    expect(detail.next).toContain(detail.write_text_path!);
  }), 180_000);

  test('--keep disk keeps the replacement a remote edit_page was saving', () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID();
    await stuckSave(engine, root, requestId, () => op('edit_page').handler({ ...ctx, remote: true }, { slug: 'notes/a', edits: [{ old_text: 'First.', new_text: 'The replacement text.' }], expected_revision: first.revision, request_id: requestId, wait_ms: 3000 }));
    const { detail } = await repair(engine, 'disk');
    expect(readFileSync(detail.write_text_path!, 'utf8')).toContain('The replacement text.');
    expect(detail.next).toContain(detail.write_text_path!);
  }), 180_000);

  test('--keep prior on a save that ends with its recorded failure keeps the text too', () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID(), content = page('A', 'What the agent was saving.');
    await stuckSave(engine, root, requestId, () => op('put_page').handler(ctx, { slug: 'notes/a', content, request_id: requestId, expected_revision: first.revision, wait_ms: 3000 }));
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw("UPDATE persistence_requests SET error_code='storage_error', error_message='Publication failed before database completion.' WHERE request_id=$1::uuid", [requestId]);
    });
    const { detail } = await repair(engine, 'prior');
    expect(detail.request_state).toBe('failed');
    expect(readFileSync(join(root, 'notes/a.md'), 'utf8')).toContain('First.');
    expect(readFileSync(join(detail.backup_dir, '0.disk'), 'utf8')).toBe(EDIT);
    expect(readFileSync(detail.write_text_path!, 'utf8')).toContain('What the agent was saving.');
    expect(detail.next).toContain(detail.write_text_path!);
  }), 180_000);

  test('--keep disk keeps the text of a page upload, whose request names only its parts', () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID(), content = page('A', 'The uploaded text. '.repeat(400)), sha256 = createHash('sha256').update(content).digest('hex');
    const begun = await op('begin_page_upload').handler(ctx, { slug: 'notes/a', mode: 'replace', total_bytes: Buffer.byteLength(content), sha256, expected_revision: first.revision, request_id: requestId }) as { upload_id: string };
    await op('upload_page_part').handler(ctx, { upload_id: begun.upload_id, part: 0, text: content, part_sha256: sha256 });
    await stuckSave(engine, root, requestId, () => op('commit_page_upload').handler(ctx, { upload_id: begun.upload_id, wait_ms: 3000 }));
    const { detail } = await repair(engine, 'disk');
    expect(dirname(detail.write_text_path!)).toBe(detail.backup_dir);
    expect(readFileSync(detail.write_text_path!, 'utf8')).toBe(content);
  }), 180_000);

  test('a merge typed into the kept text survives the apply', () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID(), content = page('A', 'What the agent was saving.');
    await stuckSave(engine, root, requestId, () => op('put_page').handler(ctx, { slug: 'notes/a', content, request_id: requestId, expected_revision: first.revision, wait_ms: 3000 }));
    // The same merge typed in twice, with the first copy edited in between: both stay.
    const named = (dir: string) => readdirSync(dir).filter(name => name.startsWith('write.md.changed-')).sort();
    const { detail } = await repair(engine, 'disk', async (preview, again) => {
      writeFileSync(preview.write_text_path!, 'My merge of both.');
      await again();
      const dir = dirname(preview.write_text_path!);
      writeFileSync(join(dir, named(dir)[0]!), 'My better merge.');
      writeFileSync(preview.write_text_path!, 'My merge of both.');
    });
    expect(readFileSync(detail.write_text_path!, 'utf8')).toContain('What the agent was saving.');
    expect(named(detail.backup_dir).map(name => readFileSync(join(detail.backup_dir, name), 'utf8')).sort()).toEqual(['My better merge.', 'My merge of both.']);
  }), 180_000);

  for (const since of ['its text files are gone', 'its backup directory is gone', 'the receipt was compacted']) test(`an interrupted run that recorded no text still keeps it when it resumes: ${since}`, () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID(), content = page('A', 'What the agent was saving.');
    await stuckSave(engine, root, requestId, () => op('put_page').handler(ctx, { slug: 'notes/a', content, request_id: requestId, expected_revision: first.revision, wait_ms: 3000 }));
    installFaultHook(async point => { if (point === 'stuck_recovery:abandoned') throw new Error('killed here'); });
    await repair(engine, 'disk').catch(() => undefined);
    installFaultHook(undefined);
    const [journal] = await engine.executeRaw<{ fingerprint: string; completed_keys: Array<Record<string, unknown>> }>("SELECT fingerprint, completed_keys FROM op_checkpoints WHERE op='stuck-recovery-resolution'");
    const { write_text_path: kept, ...older } = journal!.completed_keys[0]!;
    expect(older.phase).toBe('abandoned');
    if (since === 'its text files are gone') for (const name of ['write.md', 'write.json']) rmSync(join(String(older.backup_dir), name));
    else if (since === 'its backup directory is gone') rmSync(String(older.backup_dir), { recursive: true });
    else await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw("UPDATE persistence_requests SET intent='{}'::jsonb WHERE request_id=$1::uuid", [requestId]);
    });
    await engine.executeRaw("UPDATE op_checkpoints SET completed_keys=$1::text::jsonb WHERE op='stuck-recovery-resolution'", [JSON.stringify([older])]);
    const result = await (await repairRunner(engine, { apply: true })).run('stuck-recovery', await resolveRepairScope(engine, 'default'), { sourceFlag: 'default', explicit: true, expect: String(older.preview_hash), keep: 'disk' } as never);
    const detail = result.outcome_items![0]!.detail as { write_text_path?: string; next: string };
    expect(detail.write_text_path).toBe(String(kept));
    expect(readFileSync(String(kept), 'utf8')).toContain('What the agent was saving.');
    expect(detail.next).toContain(String(kept));
  }), 180_000);

  test('--keep prior does not overwrite an edit made while it runs', () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID(), content = page('A', 'What the agent was saving.'), file = join(root, 'notes/a.md'), second = page('A', 'A second edit nobody previewed.');
    await stuckSave(engine, root, requestId, () => op('put_page').handler(ctx, { slug: 'notes/a', content, request_id: requestId, expected_revision: first.revision, wait_ms: 3000 }));
    const transaction = engine.transaction;
    let started = false, edited = false;
    installFaultHook(async point => { if (point === 'stuck_recovery:backed_up') started = true; });
    engine.transaction = (async (...args: Parameters<BrainEngine['transaction']>) => {
      const out = await (transaction as (...a: unknown[]) => Promise<unknown>).apply(engine, args);
      if (started && !edited) { edited = true; writeFileSync(file, second); }
      return out;
    }) as BrainEngine['transaction'];
    try { await repair(engine, 'prior').then(() => null, () => null); } finally { engine.transaction = transaction; installFaultHook(undefined); }
    expect(edited).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(second);
    const { detail } = await repair(engine, 'disk');
    expect(readFileSync(file, 'utf8')).toBe(second);
    expect(readFileSync(detail.write_text_path!, 'utf8')).toContain('What the agent was saving.');
  }), 180_000);

  for (const [keep, state] of [['prior', 'failed'], ['disk', 'conflict']] as const) test(`--keep ${keep} resumed after its backup directory was deleted writes every version again before it touches one`, () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID(), content = page('A', 'What the agent was saving.'), file = join(root, 'notes/a.md');
    await stuckSave(engine, root, requestId, () => op('put_page').handler(ctx, { slug: 'notes/a', content, request_id: requestId, expected_revision: first.revision, wait_ms: 3000 }));
    if (state === 'failed') await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw("UPDATE persistence_requests SET error_code='storage_error', error_message='Publication failed before database completion.' WHERE request_id=$1::uuid", [requestId]);
    });
    const run = await stopAfterBackup(engine, keep);
    expect(readFileSync(file, 'utf8')).toBe(EDIT);
    const before = readdirSync(run.backup_dir).sort();
    rmSync(run.backup_dir, { recursive: true });
    const detail = await resume(engine, keep, run.preview_hash);
    expect(detail.request_state).toBe(state);
    expect(readdirSync(run.backup_dir).sort()).toEqual(before);
    expect(readFileSync(join(run.backup_dir, '0.disk'), 'utf8')).toBe(EDIT);
    expect(readFileSync(join(run.backup_dir, '0.prior'), 'utf8')).toContain('First.');
    expect(readFileSync(detail.write_text_path!, 'utf8')).toContain('What the agent was saving.');
    expect(readFileSync(file, 'utf8')).toBe(keep === 'disk' ? EDIT : readFileSync(join(run.backup_dir, '0.prior'), 'utf8'));
  }), 180_000);

  test("a resumed run keeps an upload's readable parts again when their backup was deleted", () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.'), parts = [page('A', 'The first part. '.repeat(300)), 'The second part. '.repeat(300)];
    await stuckUpload(engine, ctx, root, parts, first.revision);
    await engine.executeRaw('DELETE FROM page_body_staging_parts WHERE part_no=0');
    const run = await stopAfterBackup(engine, 'disk'), before = readdirSync(run.backup_dir).sort();
    expect(before).toContain('write.partial.md');
    rmSync(run.backup_dir, { recursive: true });
    const detail = await resume(engine, 'disk', run.preview_hash);
    expect(readdirSync(run.backup_dir).sort()).toEqual(before);
    expect(readFileSync(join(run.backup_dir, 'write.partial.md'), 'utf8')).toContain(parts[1]!);
    expect(detail.next).toContain('write.partial.md');
  }), 180_000);

  test("a merge typed into the kept text of an upload between two runs does not replace the upload's text", () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.'), parts = [page('A', 'The first part. '.repeat(300)), 'The second part. '.repeat(300)];
    await stuckUpload(engine, ctx, root, parts, first.revision);
    const run = await stopAfterBackup(engine, 'disk');
    writeFileSync(join(run.backup_dir, 'write.md'), 'My merge of both.');
    const detail = await resume(engine, 'disk', run.preview_hash);
    expect(readFileSync(detail.write_text_path!, 'utf8')).toBe(parts.join(''));
    const aside = readdirSync(run.backup_dir).filter(name => name.startsWith('write.md.changed-'));
    expect(aside.map(name => readFileSync(join(run.backup_dir, name), 'utf8'))).toEqual(['My merge of both.']);
  }), 180_000);

  test('a run resumed after GBRAIN_HOME moved writes its backups under the new one', () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID(), content = page('A', 'What the agent was saving.');
    await stuckSave(engine, root, requestId, () => op('put_page').handler(ctx, { slug: 'notes/a', content, request_id: requestId, expected_revision: first.revision, wait_ms: 3000 }));
    const run = await stopAfterBackup(engine, 'disk'), home = mkdtempSync(join(tmpdir(), 'gbrain-moved-home-'));
    try {
      rmSync(run.backup_dir, { recursive: true });
      cpSync(process.env.GBRAIN_HOME!, home, { recursive: true });
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const detail = await resume(engine, 'disk', run.preview_hash);
        expect(detail.backup_dir.startsWith(home)).toBe(true);
        expect(readFileSync(join(detail.backup_dir, '0.disk'), 'utf8')).toBe(EDIT);
        expect(readFileSync(detail.write_text_path!, 'utf8')).toContain('What the agent was saving.');
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }), 180_000);

  test('a restored version is named as a request, not as kept text', () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const now = await op('put_page').handler(ctx, { slug: 'notes/a', content: page('A', 'Second.'), expected_revision: first.revision, request_id: randomUUID(), wait_ms: 30_000 }) as { revision: string };
    const [version] = await op('get_versions').handler(ctx, { slug: 'notes/a' }) as Array<{ id: number }>;
    const requestId = randomUUID();
    await stuckSave(engine, root, requestId, () => op('revert_version').handler(ctx, { slug: 'notes/a', version_id: version!.id, expected_revision: now.revision, request_id: requestId, wait_ms: 3000 }));
    const { detail } = await repair(engine, 'disk');
    expect(detail.next).toContain(`what it was given is kept at ${join(detail.backup_dir, 'write.json')}`);
    expect(detail.next).not.toContain('The text this write was saving');
  }), 180_000);

  for (const [gap, lost] of [['last', 1], ['first', 0]] as const) test(`an upload whose ${gap} part is gone keeps the other one and says so`, () => brain(async ({ engine, ctx, root }) => {
    const first = await savePage(ctx, 'notes/a', 'First.');
    const requestId = randomUUID(), parts = [page('A', 'The first part. '.repeat(300)), 'The second part. '.repeat(300)], content = parts.join('');
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const begun = await op('begin_page_upload').handler(ctx, { slug: 'notes/a', mode: 'replace', total_bytes: Buffer.byteLength(content), sha256: hash(content), expected_revision: first.revision, request_id: requestId }) as { upload_id: string };
    for (const [part, text] of parts.entries()) await op('upload_page_part').handler(ctx, { upload_id: begun.upload_id, part, text, part_sha256: hash(text) });
    await stuckSave(engine, root, requestId, () => op('commit_page_upload').handler(ctx, { upload_id: begun.upload_id, wait_ms: 3000 }));
    await engine.executeRaw('DELETE FROM page_body_staging_parts WHERE part_no=$1', [lost]);
    const { preview, detail } = await repair(engine, 'disk');
    expect([preview.write_text_path, detail.write_text_path]).toEqual([null, null] as never);
    expect(readFileSync(join(detail.backup_dir, 'write.partial.md'), 'utf8').replace(/\n\[gbrain could not read bytes \d+ to \d+ of this upload\]\n/, '<gap>')).toBe(lost ? `${parts[0]}<gap>` : `<gap>${parts[1]}`);
    expect(detail.next).toContain('could not be read back whole');
  }), 180_000);
});
