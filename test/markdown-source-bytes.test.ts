import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { performSync } from '../src/commands/sync.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { replaceableFile } from '../src/core/facts/file-body-guard.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { admitWrite } from '../src/core/persistence/journal.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { preparePageAdmission, submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { waitForWrite } from '../src/core/persistence/service.ts';
import { managedSyncAuthority } from '../src/core/persistence/sync-authority.ts';
import { receiptPageFaultHold } from '../src/core/persistence/sync-page-fault.ts';
import { screenSyncImport, type SyncIntent } from '../src/core/persistence/sync-prepare.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { holdVerdict } from '../src/core/persistence/sync-status.ts';
import { writePageThrough } from '../src/core/write-through.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const opts = { sourceId: 'default', noEmbed: true, noPull: true, noExtract: true, concurrency: 1 };
const note = (body: string) => `---\ntitle: Byte example\ntype: note\n---\n\n${body}\n`;
const legacy = Buffer.from(note('caf\xe9'), 'latin1');
const nul = Buffer.from(note('prefix\0suffix'));
const valid = Buffer.from('\uFEFF' + note('café 東京 \uFFFD'));
const tag = (ctx: ManagedBrain['ctx'], slug: string) => submitPageMutation(ctx, {
  operation: 'add_tag', params: { slug, tag: 'checked', request_id: randomUUID() }, waitMs: 30_000,
});
const cursor = async (engine: ManagedBrain['engine']) =>
  (await engine.executeRaw<{ last_commit: string | null }>("SELECT last_commit FROM sources WHERE id='default'"))[0]!.last_commit;

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  test(`classic sync does not apply Markdown validation to a binary image rename (${backend})`, async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    const root = mkdtempSync(join(tmpdir(), 'classic-rename-'));
    try {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      writeFileSync(join(root, 'old.png'), png);
      durableGitRepo(root, ['old.png']);
      await withEnv({ GBRAIN_EMBEDDING_MULTIMODAL: 'true' }, async () => {
        const sync = (dryRun = false) => performSync(engine, { ...opts, repoPath: root, dryRun });
        await sync();
        const id = (await engine.getPage('old.png', opts))!.id;
        git(root, 'mv', 'old.png', 'new.png');
        git(root, 'commit', '-qm', 'Rename the image');
        expect((await sync(true)).would_hold ?? []).toHaveLength(0);
        expect((await sync()).held ?? []).toHaveLength(0);
        expect((await engine.getPage('new.png', opts))?.id).toBe(id);
        expect(readFileSync(join(root, 'new.png'))).toEqual(png);
      });
    } finally { rmSync(root, { recursive: true, force: true }); await close(); }
  }, 120_000);

  test(`a separate import directory cannot overwrite an unreadable canonical file (${backend})`, () => managedBrain(async ({ engine, root }) => {
    const incoming = mkdtempSync(join(tmpdir(), 'incoming-'));
    try {
      writeFileSync(join(root, 'existing.md'), legacy);
      writeFileSync(join(root, 'binary.md'), nul);
      for (const path of ['existing.md', 'binary.md', 'good.md']) writeFileSync(join(incoming, path), valid);
      const result = await runImport(engine, [incoming, '--no-embed', '--fresh'], opts);
      expect(readFileSync(join(root, 'existing.md'))).toEqual(legacy);
      expect(readFileSync(join(root, 'binary.md'))).toEqual(nul);
      expect(result.failures.map(f => f.path).sort()).toEqual(['binary.md', 'existing.md']);
      expect((await engine.getPage('good', opts))?.compiled_truth).toBe('café 東京 \uFFFD');
      expect(await engine.getPage('existing', opts)).toBeNull();
      expect(await engine.getPage('binary', opts)).toBeNull();
    } finally { rmSync(incoming, { recursive: true, force: true }); }
  }, { databaseUrl }), 120_000);

  test(`lossy working bytes are not proof of an already published page (${backend})`, () => managedBrain(async ({ engine, root }) => {
    const path = 'page.md';
    writeFileSync(join(root, path), legacy.toString('utf8'));
    await runImport(engine, [join(root, path), '--no-embed'], opts);
    const snapshot = await engine.readPageSnapshot('page', opts);
    const screen = (bytes: Buffer) => {
      writeFileSync(join(root, path), bytes);
      return screenSyncImport({ root, slug: 'page', snapshot, base: snapshot, path, sourcePath: path,
        content: note('Older committed text'), lineEndingOnly: false, rawHash: sha256(bytes), renamed: false }).screen.status;
    };
    expect(screen(Buffer.from(legacy.toString('utf8')))).toBe('published');
    expect(screen(legacy)).not.toBe('published');
  }, { databaseUrl }), 120_000);

  for (const [kind, bytes, reason] of [['encoding', legacy, 'UTF-8'], ['nul', nul, 'NUL']] as const) {
    test(`import isolates a bad ${kind} in a full batch, including on retry (${backend})`, () => managedBrain(async ({ engine, root, ctx }) => {
      const paths = Array.from({ length: 32 }, (_, i) => `note-${i}.md`);
      for (const path of paths) writeFileSync(join(root, path), path === 'note-15.md' ? bytes : valid);
      const run = () => runImport(engine, [root, '--no-embed', '--fresh'], opts);
      const result = await run();
      expect(result).toMatchObject({ imported: 31, errors: 1, failures: [{ path: 'note-15.md', error: expect.stringContaining(reason) }] });
      expect(await run()).toMatchObject({ imported: 0, errors: 1 });
      expect(await cursor(engine)).toBeNull();
      expect(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE source_id='default' AND slug='note-15'")).toHaveLength(0);
      expect(await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op='managed-file-import'")).toHaveLength(0);
      expect(await engine.getPage('note-15', opts)).toBeNull();
      expect(readFileSync(join(root, 'note-15.md'))).toEqual(bytes);
      expect(await engine.getPage('note-0', opts)).toMatchObject({ title: 'Byte example', compiled_truth: 'café 東京 \uFFFD' });
      expect((await tag(ctx, 'note-0')).state).toBe('committed');
      expect(readFileSync(join(root, 'note-0.md'), 'utf8')).toContain('checked');
      expect(readFileSync(join(root, 'note-0.md'), 'utf8')).toContain('café 東京 \uFFFD');
    }, { databaseUrl }), 120_000);
  }

  test(`direct file import rejects malformed bytes before parsing (${backend})`, async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    const root = mkdtempSync(join(tmpdir(), 'markdown-bytes-'));
    try {
      for (const bytes of [legacy, nul, Buffer.concat([valid, Buffer.from([0xe2, 0x82])])]) {
        const path = join(root, 'direct.md');
        writeFileSync(path, bytes);
        expect(await importFromFile(engine, path, 'direct.md', opts)).toMatchObject({ status: 'skipped', error: expect.stringContaining('direct.md') });
        expect(await engine.getPage('direct', opts)).toBeNull();
        expect(readFileSync(path)).toEqual(bytes);
      }
    } finally { rmSync(root, { recursive: true, force: true }); await close(); }
  }, 120_000);

  test(`classic sync holds invalid text and never writes a lossy mirror (${backend})`, async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    const root = mkdtempSync(join(tmpdir(), 'classic-bytes-'));
    try {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
      const path = join(root, 'legacy.md');
      writeFileSync(path, legacy.toString('utf8'));
      writeFileSync(join(root, 'clean.md'), valid);
      durableGitRepo(root, ['legacy.md', 'clean.md']);
      const sync = () => performSync(engine, { ...opts, repoPath: root });
      await sync();
      const before = await engine.readPageSnapshot('legacy', opts);
      expect(before?.page.compiled_truth).toBe('caf\uFFFD');
      writeFileSync(path, legacy);
      writeFileSync(join(root, 'clean.md'), note('Second version'));
      git(root, 'commit', '-qm', 'New files', '--', 'legacy.md', 'clean.md');
      const result = await sync();
      expect((await engine.getPage('clean', opts))?.compiled_truth).toBe('Second version');
      expect(await engine.readPageSnapshot('legacy', opts)).toEqual(before);
      const check = await replaceableFile(engine, 'default', 'legacy', path);
      const mirror = await writePageThrough(engine, 'legacy', opts);
      expect(readFileSync(path)).toEqual(legacy);
      expect(check).toEqual({ ok: false });
      expect(mirror).toMatchObject({ written: false, error: expect.stringContaining('UTF-8') });
      expect(result.held?.map(h => h.path)).toEqual(['legacy.md']);
      expect(await cursor(engine)).toBe(git(root, 'rev-parse', 'HEAD').trim());
    } finally { rmSync(root, { recursive: true, force: true }); await close(); }
  }, 120_000);

  test(`sync holds only the unreadable Markdown and checkpoints the clean sibling (${backend})`, () => managedBrain(async ({ engine, root }) => {
    const head = git(root, 'rev-parse', 'HEAD').trim();
    const dry = await performSync(engine, { ...opts, dryRun: true });
    expect(dry.would_hold?.map(h => h.path).sort()).toEqual(['legacy.md', 'nul.md']);
    expect(await cursor(engine)).toBeNull();
    const result = await performSync(engine, opts);
    expect(result.held?.map(h => h.path).sort()).toEqual(['legacy.md', 'nul.md']);
    const holds = async () => (await readGitSourceHolds(engine, { sourceIds: ['default'] }))[0]?.holds ?? [];
    const held = (await holds()).find(h => h.path === 'legacy.md')!;
    expect(held).toMatchObject({ code: 'file_unreadable', meta: { reason: 'not_utf8' } });
    expect(held.message).toContain('UTF-8');
    expect(holdVerdict(held, undefined)).toEqual({ class: 'page', needs_human: true, safe_actions: ['none'], human_reason: held.message });
    expect(await cursor(engine)).toBe(head);
    expect(await engine.getPage('legacy', opts)).toBeNull();
    expect(await engine.getPage('nul', opts)).toBeNull();
    expect((await engine.getPage('clean', opts))?.compiled_truth).toContain('café 東京 \uFFFD');
    await performSync(engine, opts);
    expect(await holds()).toHaveLength(2);
    expect(readFileSync(join(root, 'legacy.md'))).toEqual(legacy);
    expect(readFileSync(join(root, 'nul.md'))).toEqual(nul);
    const before = await engine.readPageSnapshot('clean', opts);
    writeFileSync(join(root, 'clean.md'), legacy);
    git(root, 'commit', '-qm', 'Change the valid page', '--', 'clean.md');
    await performSync(engine, opts);
    expect(await engine.readPageSnapshot('clean', opts)).toEqual(before);
    expect(await holds()).toHaveLength(3);
    expect(await cursor(engine)).toBe(git(root, 'rev-parse', 'HEAD').trim());
    expect(readFileSync(join(root, 'clean.md'))).toEqual(legacy);
  }, { databaseUrl, setup({ root }) {
    writeFileSync(join(root, 'legacy.md'), legacy);
    writeFileSync(join(root, 'nul.md'), nul);
    writeFileSync(join(root, 'clean.md'), valid);
    durableGitRepo(root, ['legacy.md', 'nul.md', 'clean.md']);
  } }), 120_000);

  test(`working-tree sync keeps a raw hold fingerprint and fail mode leaves the cursor in place (${backend})`, () => managedBrain(async ({ engine, root }) => {
    await performSync(engine, opts);
    const head = await cursor(engine);
    const path = join(root, 'changed.md');
    writeFileSync(path, legacy);
    await engine.setConfig('sync.holds', 'fail');
    const run = () => performSync(engine, { ...opts, workingTree: true });
    await expect(run()).rejects.toMatchObject({ code: 'file_unreadable', reason: 'not_utf8', message: expect.stringContaining('changed.md') });
    expect(await cursor(engine)).toBe(head);
    expect(readFileSync(path)).toEqual(legacy);
    expect(await engine.getPage('changed', opts)).toBeNull();
    await engine.setConfig('sync.holds', 'hold');
    const updated = Buffer.from(note('caf\xe8'), 'latin1');
    for (const bytes of [legacy, updated, Buffer.from([0xff, 0xfe, 65, 0]), Buffer.from([0xfe, 0xff, 65, 0])]) {
      writeFileSync(path, bytes);
      await run();
      const [{ holds }] = await readGitSourceHolds(engine, { sourceIds: ['default'] });
      expect(holds).toMatchObject([{ path: 'changed.md', upstream_version: sha256(bytes) }]);
      expect(await engine.getPage('changed', opts)).toBeNull();
      expect(readFileSync(path)).toEqual(bytes);
    }
  }, { databaseUrl, setup({ root }) {
    writeFileSync(join(root, 'clean.md'), valid);
    durableGitRepo(root, ['clean.md']);
  } }), 120_000);

  test(`working encoding holds follow committed repairs and later working edits (${backend})`, () => managedBrain(async ({ engine, root }) => {
    const page = (slug: string) => engine.getPage(slug, opts);
    const holds = async () => (await readGitSourceHolds(engine, { sourceIds: ['default'] })).flatMap(row => row.holds);
    const working = () => performSync(engine, { ...opts, workingTree: true });
    const commit = async (body: string) => {
      writeFileSync(join(root, 'sibling.md'), note(body));
      git(root, 'add', 'changed.md', 'new.md', 'sibling.md');
      git(root, 'commit', '-qm', body);
      await performSync(engine, opts);
      expect(await cursor(engine)).toBe(git(root, 'rev-parse', 'HEAD').trim());
      expect((await page('sibling'))?.compiled_truth).toContain(body);
    };
    const changed = join(root, 'changed.md'), fresh = join(root, 'new.md');
    await performSync(engine, opts);
    const before = await engine.readPageSnapshot('changed', opts);
    writeFileSync(changed, legacy);
    writeFileSync(fresh, legacy);
    await working();
    const initial = await holds();
    expect(initial).toHaveLength(2);
    for (const hold of initial) expect(hold).toMatchObject({ code: 'file_unreadable', upstream_version: sha256(legacy), meta: { working: true, reason: 'not_utf8' } });
    await working();
    expect(await holds()).toEqual(initial);
    writeFileSync(join(root, 'sibling.md'), note('sibling only'));
    git(root, 'add', 'sibling.md');
    git(root, 'commit', '-qm', 'Leave working bytes untouched');
    await performSync(engine, opts);
    expect((await page('sibling'))?.compiled_truth).toContain('sibling only');
    expect((await holds()).find(h => h.path === 'changed.md')).toMatchObject({ code: 'file_unreadable', upstream_version: sha256(legacy), meta: { working: true } });
    expect(await engine.readPageSnapshot('changed', opts)).toEqual(before);
    expect(readFileSync(changed)).toEqual(legacy);
    await working();
    expect(await holds()).toHaveLength(2);
    const other = Buffer.from(note('caf\xe8'), 'latin1');
    writeFileSync(changed, other);
    writeFileSync(fresh, note('newly repaired'));
    await commit('first sibling edit');
    expect((await page('new'))?.compiled_truth).toContain('newly repaired');
    expect(await holds()).toMatchObject([{ path: 'changed.md', code: 'file_unreadable', upstream_version: sha256(other) }]);
    expect(await engine.readPageSnapshot('changed', opts)).toEqual(before);
    expect(readFileSync(changed)).toEqual(other);
    writeFileSync(changed, legacy);
    await working();
    expect(await holds()).toMatchObject([{ path: 'changed.md', upstream_version: sha256(legacy), meta: { working: true } }]);
    await commit('same malformed bytes');
    expect(await holds()).toMatchObject([{ path: 'changed.md', upstream_version: sha256(legacy) }]);
    expect(await engine.readPageSnapshot('changed', opts)).toEqual(before);
    expect(readFileSync(changed)).toEqual(legacy);
    writeFileSync(changed, note('verified repair'));
    await commit('second sibling edit');
    expect(await holds()).toEqual([]);
    expect((await page('changed'))?.compiled_truth).toContain('verified repair');
    writeFileSync(changed, note('later edit'));
    await commit('third sibling edit');
    expect((await page('changed'))?.compiled_truth).toContain('later edit');
    writeFileSync(changed, legacy);
    await commit('committed malformed bytes');
    expect((await page('changed'))?.compiled_truth).toContain('later edit');
    expect(await holds()).toMatchObject([{ code: 'file_unreadable', path: 'changed.md' }]);
    writeFileSync(changed, note('working repair'));
    await working();
    expect(await holds()).toEqual([]);
    expect((await page('changed'))?.compiled_truth).toContain('working repair');
  }, { databaseUrl, setup({ root }) {
    writeFileSync(join(root, 'changed.md'), note('last good'));
    durableGitRepo(root, ['changed.md']);
  } }), 120_000);

  test(`an ordinary tag cannot publish over the original bytes of a legacy lossy page (${backend})`, () => managedBrain(async ({ engine, root, ctx }) => {
    const path = join(root, 'legacy.md');
    writeFileSync(path, legacy.toString('utf8'));
    expect((await runImport(engine, [path, '--no-embed'], opts)).imported).toBe(1);
    const before = await engine.readPageSnapshot('legacy', opts);
    expect(before?.page.compiled_truth).toBe('caf\uFFFD');
    writeFileSync(path, legacy);
    for (const remote of [false, true]) {
      await expect(tag({ ...ctx, remote }, 'legacy')).rejects.toMatchObject({ code: 'source_changed', message: expect.stringContaining('UTF-8') });
      await expect(submitPageMutation({ ...ctx, remote }, { operation: 'put_page', params: {
        slug: 'legacy', request_id: randomUUID(), expected_revision: before!.revision, content: note('Edited text'),
      }, waitMs: 30_000 })).rejects.toMatchObject({ code: 'source_changed', message: expect.stringContaining('UTF-8') });
      expect(readFileSync(path)).toEqual(legacy);
      expect(await engine.readPageSnapshot('legacy', opts)).toEqual(before);
    }
  }, { databaseUrl }), 120_000);

  test(`queued pre-upgrade import and sync intents cannot publish lossy text (${backend})`, () => managedBrain(async ({ engine, root, ctx }) => {
    const binding = (await getWorktreeBinding(engine, 'default'))!;
    const ownerEpoch = String(binding.owner_epoch);
    const authority = await managedSyncAuthority(engine, 'default', binding.source_incarnation, root);
    const target = git(root, 'rev-parse', 'HEAD').trim();
    const file = 'imported.md';
    const content = legacy.toString('utf8');
    const prepared = await preparePageAdmission(ctx, { operation: 'put_page', managedFileImport: true, params: {
      kind: 'managed_file_import', slug: 'imported', source_id: 'default', ownerEpoch, request_id: randomUUID(),
      path: file, sourcePath: file, inputPath: join(root, file), inputHash: sha256(legacy), targetHash: sha256(legacy), content, noEmbed: true,
    } });
    const imported = await admitWrite(engine, prepared.admission!);
    const receipt = await waitForWrite(engine, imported, ctx.config, 30_000);
    expect(receipt.error_message).toContain('UTF-8');
    expect(await engine.getPage('imported', opts)).toBeNull();
    expect(readFileSync(join(root, file))).toEqual(legacy);

    for (const slug of ['pinned', 'working', 'unversioned', 'literal']) {
      const path = `${slug}.md`;
      const working = slug === 'working';
      if (slug === 'literal') writeFileSync(join(root, path), note('Uncommitted local text'));
      const intent: SyncIntent = {
        kind: 'managed_sync_import', processingOptions: { noEmbed: true, noExtract: true, noSchemaPack: false },
        expected_revision: null, path, sourcePath: path, rawHash: sha256(readFileSync(join(root, path))), content,
        ownerEpoch, syncAuthority: authority, cursorKey: randomUUID(), runId: randomUUID(), index: 0, total: 1,
        from: null, target, slugMode: 'git-root', working, ...(!working && slug !== 'unversioned' ? { blobOid: git(root, 'rev-parse', `HEAD:${path}`).trim() } : {}),
      };
      const row = await admitWrite(engine, { requestId: randomUUID(), operation: 'submit_job', sourceId: 'default',
        sourceIncarnation: binding.source_incarnation, slug, pageId: null, worktreeId: binding.worktree_id,
        topologyGeneration: binding.topology_generation, principal: authority.writer.principal, authority: authority.writer, callerIntent: intent, intent });
      const result = await waitForWrite(engine, row, ctx.config, 30_000);
      const page = await engine.getPage(slug, opts);
      if (slug === 'literal') {
        expect(result.state).toBe('committed');
        expect(page?.compiled_truth).toBe('caf\uFFFD');
        expect(readFileSync(join(root, path), 'utf8')).toBe(note('Uncommitted local text'));
      } else {
        expect(page).toBeNull();
        expect(result.error_code).toBe('file_unreadable');
        expect(result.error_message).toContain(path);
        const hold = await receiptPageFaultHold(engine, { sourceId: 'default', incarnation: binding.source_incarnation,
          entry: { path, sourcePath: path, working, action: 'import' }, pending: { slug, pageId: null, intent }, done: result });
        expect(hold).toMatchObject({ path, code: 'file_unreadable', meta: { reason: 'not_utf8' } });
        expect(readFileSync(join(root, path))).toEqual(legacy);
      }
    }
    expect(await cursor(engine)).toBeNull();
  }, { databaseUrl, setup({ root }) {
    for (const path of ['imported.md', 'pinned.md', 'working.md', 'unversioned.md']) writeFileSync(join(root, path), legacy);
    writeFileSync(join(root, 'literal.md'), legacy.toString('utf8'));
    durableGitRepo(root, ['imported.md', 'pinned.md', 'literal.md', 'unversioned.md']);
  } }), 120_000);
}
