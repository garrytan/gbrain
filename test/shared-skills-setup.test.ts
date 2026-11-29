import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { adoptSharedSkillpack } from '../src/core/shared-skills/publication.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { setupSharedBrainContent, contentSetupKey } from '../src/core/shared-skills/setup.ts';
import { packagedSharedSkills } from '../src/core/shared-skills/setup-bundle.ts';
import { existingAncestor, inventorySkillpack, setupHash } from '../src/core/shared-skills/setup-files.ts';
import { legacyPublication, migrationCheckpointKey, runSharedSkillsMigration } from '../src/core/shared-skills/migration.ts';
import { owedConflicts } from '../src/core/shared-skills/migration-host-work.ts';
import { withEnv } from './helpers/with-env.ts';
import { stubSourceMembers } from './helpers/source-members-stub.ts';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function temp(): string { const root = mkdtempSync(join(tmpdir(), 'gbrain-shared-setup-')); directories.push(root); return root; }
function fixture(root: string | null = null) {
  const config = new Map<string, string>();
  const brainId = randomUUID(), incarnation = randomUUID();
  const source = { id: 'default', incarnation, local_path: root };
  let hasPages = false;
  const calls: string[] = [];
  const engine = {
    // The typed source reads answer the fixture's one source, as the raw `FROM sources` branch below does.
    ...stubSourceMembers(() => [source], { defaultHasPages: () => hasPages }),
    // The source policy reads the source through the typed readSourceState member (engine-sql/write-misc.ts).
    readSourceState: async (id: string) => (id === source.id ? { incarnation: source.incarnation, archived: false, local_path: source.local_path, config: {} } : null),
    // The sealed pack row comes from the typed member every engine serves (engine-sql/shared-skill-members.ts).
    readSharedSkillPackRow: async () => undefined,
    getConfig: async (key: string) => config.get(key) ?? null,
    setConfig: async (key: string, value: string) => { config.set(key, value); },
    // A rootless source's emptiness probe (rootlessSourceContent) lists at most one of its pages.
    listPages: async () => (hasPages ? [{ slug: 'notes/example' }] : []),
    executeRaw: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('FROM persistence_brain')) return [{ brain_id: brainId, enabled: false, skill_bundles_enabled: false }];
      if (sql.includes('FROM sources')) return [source];
      if (sql.includes('EXISTS(SELECT 1 FROM pages')) return [{ present: hasPages }];
      if (sql.includes('FROM source_ingestion_receipts')) return [];
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  } as unknown as BrainEngine;
  const ctx: OperationContext = { engine, sourceId: 'default', config: { engine: 'pglite' }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
  return { ctx, config, source, brainId, incarnation, calls, pages: () => { hasPages = true; } };
}
function writePack(root: string) {
  for (const [path, body] of Object.entries(packagedSharedSkills())) {
    const target = join(root, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, body);
  }
}

/**
 * Makes the fixture a Rust brain: raw SQL on shared-skill tables refuses by name, the brain singleton comes from the
 * writer admin state (managed-mode.ts) and the sealed pack row from the typed member, answered here by `readPack`.
 */
function asRustBrain(f: ReturnType<typeof fixture>, readPack: (key: { sourceId: string; incarnation: string }) => Promise<unknown>,
  activated?: { localPath: string }) {
  Object.assign(f.ctx.engine, {
    kind: 'rust',
    readWriterAdminState: async () => JSON.stringify({ brain: { id: f.brainId, enabled: false, mode_epoch: 0, skill_bundles_enabled: false, writer_protocol_floor: 1 } }),
    // On Rust the typed pack-row member reads the store's pack row (store-members/shared-skill-members.ts).
    readSharedSkillPackRow: async (sourceId: string, incarnation: string) => (await readPack({ sourceId, incarnation })) ?? undefined,
    // No installation has enrolled (the members stage the migration reports last).
    listSharedMemberMigrationRows: async () => [],
    // Rust-publication helpers run each served call through the writer gate (RustEngine._runAdmitted); with no transaction open it just runs the call.
    _runAdmitted: async (_member: string, run: () => Promise<unknown>) => run(),
    // The store's shared-publication flag: off, as on a brain nobody activated.
    // With `activated`, shared publication is on and the store's source row registers `localPath` with no alias.
    storeFor: async () => ({ brain: {
      readSharedSkillPublication: async () => (activated ? { skill_bundles_enabled: true, writer_protocol_floor: 2 } : { skill_bundles_enabled: false, writer_protocol_floor: 1 }),
      readSharedSkillSource: async (id: string) => (activated && id === f.source.id
        ? { id, incarnation: f.incarnation, archived: false, local_path: activated.localPath, aliases: [] } : null),
    } }),
  });
  const sqlRead = f.ctx.engine.executeRaw.bind(f.ctx.engine);
  f.ctx.engine.executeRaw = (async (sql: string, params?: unknown[]) => {
    if (sql.includes('shared_skill_')) throw Object.assign(new Error('raw SQL is refused on the Rust engine'), { code: 'engine_capability_missing' });
    return sqlRead(sql, params);
  }) as BrainEngine['executeRaw'];
}

describe('combined content root setup', () => {
  test('dry-run uses the persistent brain ID and makes no directory or checkpoint', async () => {
    const home = temp(), f = fixture();
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined }, async () => {
      const result = await setupSharedBrainContent(f.ctx, { fresh: true, dryRun: true });
      expect(result.root).toBe(join(home, '.gbrain', 'content', f.brainId, 'default'));
      expect(result.status).toBe('planned');
      expect(result.repository_kind).toBe('content_directory');
      expect(existsSync(result.root!)).toBe(false);
      expect(f.config.size).toBe(0);
    });
  });
  test('preserves selected existing root and refuses a competing root', async () => {
    const root = temp(), f = fixture(root);
    writeFileSync(join(root, 'notes.md'), 'keep me');
    const result = await setupSharedBrainContent(f.ctx, { fresh: true });
    expect(result.root).toBe(root);
    expect(result.owned_root).toBe(false);
    expect(result.status).toBe('action_required');
    expect(readFileSync(join(root, 'notes.md'), 'utf8')).toBe('keep me');
    await expect(setupSharedBrainContent(f.ctx, { root: join(root, 'other') })).rejects.toMatchObject({ code: 'local_conflict' });
  });
  test('keeps DB-only explicit, including an existing database without a root', async () => {
    const f = fixture();
    const explicit = await setupSharedBrainContent(f.ctx, { dbOnly: true, fresh: true });
    expect(explicit.repository_kind).toBe('db_only');
    expect(explicit.status).toBe('action_required');
    expect(explicit.root).toBeNull();
    f.pages();
    const result = await setupSharedBrainContent(f.ctx, { fresh: true, root: join(temp(), 'export') });
    expect(result.repository_kind).toBe('db_only');
    expect(result.pending_actions.join()).toContain('round trip');
    expect(result.stage).not.toBe('complete');
  });
  test('thin clients never query a local database or create a host repository', async () => {
    const f = fixture();
    f.ctx.config = { remote_mcp: { mcp_url: 'https://brain.example/mcp' } } as OperationContext['config'];
    const result = await setupSharedBrainContent(f.ctx, { fresh: true });
    expect(result.repository_kind).toBe('remote');
    expect(f.calls).toEqual([]);
    expect(f.config.size).toBe(0);
  });
  test('refuses a nonempty unowned root, missing existing root and symlink', async () => {
    const root = temp(), f = fixture();
    writeFileSync(join(root, 'private.md'), 'private');
    await expect(setupSharedBrainContent(f.ctx, { root, fresh: true })).rejects.toMatchObject({ code: 'local_conflict' });
    expect(f.config.size).toBe(0);
    const missing = fixture(join(root, 'missing'));
    await expect(setupSharedBrainContent(missing.ctx)).rejects.toMatchObject({ code: 'local_conflict' });
    symlinkSync(root, join(root, 'alias'));
    await expect(setupSharedBrainContent(f.ctx, { root: join(root, 'alias'), fresh: true })).rejects.toMatchObject({ code: 'local_conflict' });
  });
  test('resolves a symlinked ancestor above the brain home and a chosen root (#9925)', async () => {
    const real = temp(), link = join(temp(), 'link'), f = fixture();
    symlinkSync(real, link);
    mkdirSync(join(link, 'home'));
    await withEnv({ GBRAIN_HOME: join(link, 'home'), DATABASE_URL: undefined }, async () => {
      const result = await setupSharedBrainContent(f.ctx, { fresh: true, dryRun: true });
      expect(result.root).toBe(join(realpathSync(real), 'home', '.gbrain', 'content', f.brainId, 'default'));
      const chosen = await setupSharedBrainContent(f.ctx, { fresh: true, dryRun: true, root: join(link, 'chosen') });
      expect(chosen.root).toBe(join(realpathSync(real), 'chosen'));
    });
  });
  test('still refuses a symlink inside the brain-owned content tree', async () => {
    const home = temp(), elsewhere = temp(), f = fixture();
    mkdirSync(join(home, '.gbrain'));
    symlinkSync(elsewhere, join(home, '.gbrain', 'content'));
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined }, async () => {
      await expect(setupSharedBrainContent(f.ctx, { fresh: true, dryRun: true })).rejects.toMatchObject({ code: 'local_conflict' });
    });
    const nested = temp(), g = fixture();
    mkdirSync(join(nested, '.gbrain', 'content'), { recursive: true });
    symlinkSync(elsewhere, join(nested, '.gbrain', 'content', g.brainId));
    await withEnv({ GBRAIN_HOME: nested, DATABASE_URL: undefined }, async () => {
      await expect(setupSharedBrainContent(g.ctx, { fresh: true, dryRun: true })).rejects.toMatchObject({ code: 'local_conflict' });
    });
  });
  test('a root inside another Git worktree is refused before any checkpoint names it, so --content-root still works (#10287)', async () => {
    const parent = temp(), f = fixture();
    expect(Bun.spawnSync(['git', 'init', '-q', parent]).exitCode).toBe(0);
    await withEnv({ GBRAIN_HOME: join(parent, 'home'), DATABASE_URL: undefined }, async () => {
      await expect(setupSharedBrainContent(f.ctx, { fresh: true })).rejects.toMatchObject({ code: 'local_conflict', message: expect.stringContaining('inside another Git worktree') });
      expect(existsSync(join(parent, 'home', '.gbrain', 'content'))).toBe(false);
      expect(JSON.parse(f.config.get(contentSetupKey('default', f.incarnation))!).root).toBeNull();
      const root = join(realpathSync(temp()), 'content');
      const retry = await setupSharedBrainContent(f.ctx, { fresh: false, dryRun: true, root });
      expect(retry).toMatchObject({ status: 'planned', root, owned_root: true, fresh_root_activation: true });
    });
  });
  test('--git whose git init fails inside another worktree is still refused, never claimed as the parent repository', async () => {
    const parent = temp(), shims = temp(), f = fixture();
    expect(Bun.spawnSync(['git', 'init', '-q', parent]).exitCode).toBe(0);
    writeFileSync(join(shims, 'git'), `#!/bin/sh\n[ "$1" = init ] && exit 1\nexec ${Bun.which('git')} "$@"\n`, { mode: 0o755 });
    await withEnv({ GBRAIN_HOME: join(parent, 'home'), DATABASE_URL: undefined, PATH: `${shims}:${process.env.PATH}` }, async () => {
      await expect(setupSharedBrainContent(f.ctx, { fresh: true, git: 'init' })).rejects.toMatchObject({ code: 'local_conflict', message: expect.stringContaining('inside another Git worktree') });
      expect(f.calls.some(sql => /UPDATE sources/.test(sql))).toBe(false);
    });
  });
  test('the existing-ancestor walk stops at a missing filesystem root instead of looping', () => {
    let probes = 0;
    const ancestor = existingAncestor('/unmapped/drive/content', () => { if (++probes > 64) throw new Error('walked past the root'); return false; });
    expect(ancestor).toBe('/');
  });
  test('preserves the isolated installation memory path', async () => {
    const installation = temp(), f = fixture(join(installation, 'memory'));
    mkdirSync(f.source.local_path!);
    const result = await setupSharedBrainContent(f.ctx, { root: f.source.local_path!, dryRun: true });
    expect(result.root).toBe(join(installation, 'memory'));
  });
  test('malformed checkpoint cannot become owned authority', async () => {
    const f = fixture();
    f.config.set(contentSetupKey('default', f.incarnation), '{broken');
    await expect(setupSharedBrainContent(f.ctx, { root: temp(), fresh: true })).rejects.toMatchObject({ code: 'local_conflict' });
  });
});

describe('staged skill migration', () => {
  test('maps true to prose-only, preserves false and leaves unset consent-required', async () => {
    const f = fixture();
    expect(await legacyPublication(f.ctx)).toBe('consent_required');
    f.ctx.config.mcp = { publish_skills: true };
    expect(await legacyPublication(f.ctx)).toBe('prose_only');
    f.config.set('mcp.publish_skills', 'false');
    expect(await legacyPublication(f.ctx)).toBe('disabled');
    f.config.set('mcp.publish_skills', 'true');
    expect(await legacyPublication(f.ctx)).toBe('prose_only');
  });
  test('dry-run inventories exact source files without writes or permission changes', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    f.ctx.config.mcp = { publish_skills: false };
    const result = await runSharedSkillsMigration(f.ctx, { dryRun: true });
    expect(result.sources[0].inventory?.names).toEqual(['brain-router', 'memory-recall', 'memory-care']);
    expect(result.sources[0].publication).toBe('disabled');
    expect(result.permission_changes).toEqual([]);
    expect(f.config.size).toBe(0);
    expect(result.sources[0].stages.at(-1)?.reason).toContain('writer_not_quiesced');
  });
  test('retries interrupted inventory without modifying bytes, then detects edits', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    const before = inventorySkillpack(root)!;
    const first = await runSharedSkillsMigration(f.ctx);
    expect(first.status).toBe('action_required');
    expect(f.config.has(migrationCheckpointKey('default', f.incarnation))).toBe(true);
    const again = await runSharedSkillsMigration(f.ctx);
    expect(again.sources[0].inventory).toEqual(before);
    writeFileSync(join(root, 'skills/memory-care/SKILL.md'), 'private: true\nLocal instructions');
    const edited = await runSharedSkillsMigration(f.ctx);
    expect(edited.status).toBe('conflict');
    expect(readFileSync(join(root, 'skills/memory-care/SKILL.md'), 'utf8')).toBe('private: true\nLocal instructions');
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('conflict');
  });
  test('a sealed read that fails keeps the inventory taken before the edit, so a retry still sees the edit', async () => {
    // A Rust brain owned by another process: this process's store is closed, so the sealed pack read refuses.
    const root = temp(), f = fixture(root); writePack(root);
    let closed = false;
    asRustBrain(f, async () => {
      if (closed) throw Object.assign(new Error("The Rust engine's store is closed"), { code: 'engine_closed' });
      return null;
    });
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('action_required');
    writeFileSync(join(root, 'skills/memory-care/SKILL.md'), 'private: true\nLocal instructions');
    closed = true;
    expect((await runSharedSkillsMigration(f.ctx)).status).not.toBe('complete');
    closed = false;
    const reopened = await runSharedSkillsMigration(f.ctx);
    expect(reopened.status).toBe('conflict');
    expect(reopened.sources[0].stages.at(-1)?.reason).toContain('skills/memory-care/SKILL.md');
    expect(readFileSync(join(root, 'skills/memory-care/SKILL.md'), 'utf8')).toBe('private: true\nLocal instructions');
  });
  test('a client of a Rust brain\'s owner defers only the skillpack.json check, as host action, never a conflict', async () => {
    // A process owns the brain, so this one is its client: the skill store is the owner's alone.
    const root = temp(), f = fixture(root); writePack(root);
    const packReads: unknown[] = [];
    asRustBrain(f, async key => { packReads.push(key); return null; });
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('action_required');
    const manifest = readFileSync(join(root, 'skillpack.json'), 'utf8');
    writeFileSync(join(root, 'skillpack.json'), JSON.stringify(JSON.parse(manifest), null, 4) + '\n');
    Object.assign(f.ctx.engine, { ownerRole: 'client' });
    for (let run = 0; run < 2; run++) {
      const client = await runSharedSkillsMigration(f.ctx);
      expect(client.status).toBe('action_required');
      expect(client.sources[0].stages.map(stage => [stage.stage, stage.status, stage.code])).toEqual([['inventory', 'complete', undefined], ['inventory', 'action_required', 'owner_unavailable']]);
    }
    expect(packReads).toEqual([]);
    // Whether a person must settle anything is unknown from a client, never "nothing" (doctor and the wedge notice read this).
    expect(owedConflicts(await runSharedSkillsMigration(f.ctx, { dryRun: true }))).toBeNull();
    // A change on disk is a conflict without the sealed hash, so the client reports it.
    writeFileSync(join(root, 'skills/memory-care/SKILL.md'), 'private: true\nLocal instructions');
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('conflict');
    expect(packReads).toEqual([]);
    // Back on the owner, the edits are still compared against the inventory taken before them.
    Object.assign(f.ctx.engine, { ownerRole: 'owner' });
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('conflict');
    expect(readFileSync(join(root, 'skills/memory-care/SKILL.md'), 'utf8')).toBe('private: true\nLocal instructions');
  });
  test('a client of a Rust brain\'s owner with no edit stops at ownership as owner_unavailable, never reading the store', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    const storeReads: string[] = [];
    asRustBrain(f, async () => { storeReads.push('readSharedSkillPack'); return null; });
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('action_required');
    Object.assign(f.ctx.engine, { ownerRole: 'client', storeFor: async () => { storeReads.push('storeFor'); throw new Error("The Rust engine's store is closed"); } });
    storeReads.length = 0;
    const client = await runSharedSkillsMigration(f.ctx);
    expect(client.status).toBe('action_required');
    expect(client.sources[0].stages.at(-1)).toMatchObject({ stage: 'ownership', status: 'action_required', code: 'owner_unavailable' });
    expect(storeReads).toEqual([]);
  });
  test('on an activated Rust brain the registered root owns the source only as an absolute path', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    // A legacy relative path resolves against the directory that launched the upgrade; launch it from the pack itself.
    Object.assign(f.source, { local_path: '.' });
    asRustBrain(f, async () => null, { localPath: '.' });
    const previous = process.cwd();
    process.chdir(root);
    let relative: Awaited<ReturnType<typeof runSharedSkillsMigration>>;
    try { relative = await runSharedSkillsMigration(f.ctx, { dryRun: true }); } finally { process.chdir(previous); }
    Object.assign(f.source, { local_path: root });
    expect(relative.sources[0].stages.at(-1)).toMatchObject({ stage: 'ownership', status: 'action_required' });
    expect(relative.sources[0].stages.at(-1)?.reason).toContain('writer_registration_required');
    asRustBrain(f, async () => null, { localPath: root });
    const absolute = await runSharedSkillsMigration(f.ctx, { dryRun: true });
    expect(absolute.sources[0].stages.map(stage => [stage.stage, stage.status])).toContainEqual(['ownership', 'complete']);
  });
  test('on an activated Rust brain an empty content root stops as action required, never a conflict', async () => {
    const root = temp(), f = fixture(root);
    asRustBrain(f, async () => null, { localPath: root });
    const report = await runSharedSkillsMigration(f.ctx);
    expect(report.sources[0].stages.at(-1)).toMatchObject({ stage: 'projection', status: 'action_required' });
    expect(report.sources[0].stages.at(-1)?.reason).toContain('packaged_pack_unsupported');
    expect(report.status).not.toBe('conflict');
  });
  test('adoption bound to a checked incarnation refuses source_changed for a recreated source, before anything is read or admitted', async () => {
    const reads: string[] = [];
    const engine = { kind: 'pglite',
      readSourceIncarnationArchived: async (id: string) => { reads.push(`source:${id}`); return { incarnation: randomUUID(), archived: false }; },
      executeRaw: async (sql: string) => { reads.push(sql); return []; } } as unknown as BrainEngine;
    const ctx = { engine, config: { engine: 'pglite' }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    await expect(adoptSharedSkillpack(ctx, 'default', { expected_incarnation: randomUUID() })).rejects.toMatchObject({ code: 'source_changed' });
    expect(reads).toEqual(['source:default']);
  });
  test('a deferred client check keeps the evidence that refuses a moved root', async () => {
    const root = temp(), moved = temp(), f = fixture(root); writePack(root); writePack(moved);
    asRustBrain(f, async () => null);
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('action_required');
    const manifest = readFileSync(join(root, 'skillpack.json'), 'utf8');
    writeFileSync(join(root, 'skillpack.json'), JSON.stringify(JSON.parse(manifest), null, 4) + '\n');
    Object.assign(f.ctx.engine, { ownerRole: 'client' });
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('action_required');
    Object.assign(f.ctx.engine, { ownerRole: 'owner' });
    f.source.local_path = moved;
    const report = await runSharedSkillsMigration(f.ctx);
    expect(report.status).toBe('conflict');
    expect(report.sources[0].stages.at(-1)?.reason).toContain('The source root changed since migration inventory');
  });
  test('the source list never parses a source config, so a malformed one stays a per-source matter', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    // Listings that return config refuse, as a malformed legacy config makes them throw.
    Object.assign(f.ctx.engine, stubSourceMembers(() => [f.source, { id: 'zz-archived', archived: true }], {
      fail: member => ['listAllSources', 'listSourceRecords', 'listSourceRoutingRows'].includes(member) ? new SyntaxError('malformed source config') : undefined,
    }));
    const report = await runSharedSkillsMigration(f.ctx, { dryRun: true });
    expect(report.sources.map(row => [row.source_id, row.root])).toEqual([['default', root]]);
  });
  test('on a Rust brain the sealed manifest is read from the store, never raw SQL', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    let sealedHash: string | undefined;
    const packReads: Array<{ sourceId: string; incarnation: string }> = [];
    asRustBrain(f, async key => { packReads.push(key); return sealedHash ? { pack_id: 'pack', revision: '1', manifest: {}, manifest_hash: sealedHash } : null; });
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('action_required');
    // Only skillpack.json's bytes change. The store has no sealed pack, so the edit is a conflict.
    const manifest = readFileSync(join(root, 'skillpack.json'), 'utf8');
    writeFileSync(join(root, 'skillpack.json'), JSON.stringify(JSON.parse(manifest), null, 4) + '\n');
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('conflict');
    expect(packReads).toEqual([{ sourceId: 'default', incarnation: f.incarnation }]);
    // The store's sealed pack carries the new manifest, so the edit is the sealed publication's own and is accepted.
    sealedHash = inventorySkillpack(root)!.hashes['skillpack.json'];
    const accepted = await runSharedSkillsMigration(f.ctx);
    expect(accepted.status).toBe('action_required');
    expect(accepted.sources[0].stages.at(-1)?.reason).toContain('writer_not_quiesced');
    expect(packReads.length).toBe(2);
    expect(f.calls.some(sql => sql.includes('shared_skill_'))).toBe(false);
  });
  test('preserves exclusions and private content without adopting new publication authority', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    const manifest = JSON.parse(readFileSync(join(root, 'skillpack.json'), 'utf8'));
    manifest.excluded_from_install = ['memory-care'];
    writeFileSync(join(root, 'skillpack.json'), JSON.stringify(manifest));
    writeFileSync(join(root, 'skills/memory-care/SKILL.md'), '---\nprivate: true\n---\nPrivate local edits');
    f.ctx.config.mcp = { publish_skills: true };
    const result = await runSharedSkillsMigration(f.ctx);
    expect(result.sources[0].inventory?.excluded_from_install).toEqual(['memory-care']);
    expect(result.sources[0].publication).toBe('prose_only');
    expect(result.permission_changes).toEqual([]);
    expect(readFileSync(join(root, 'skills/memory-care/SKILL.md'), 'utf8')).toContain('private: true');
  });
  test('rejects malformed manifests and unsafe dependency closure', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    symlinkSync(join(root, 'README.md'), join(root, 'skills/memory-care/secret.md'));
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('conflict');
    rmSync(join(root, 'skills/memory-care/secret.md'));
    writeFileSync(join(root, 'skillpack.json'), '[]');
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('conflict');
  });
  test('skills on an owned root with no skillpack.json are a conflict coded shared_skills_unmanifested, and nothing is written', async () => {
    const root = realpathSync(temp()), f = fixture(root);
    mkdirSync(join(root, 'skills/local-only'), { recursive: true });
    writeFileSync(join(root, 'skills/local-only/SKILL.md'), 'Local instructions');
    const base = f.ctx.engine.executeRaw.bind(f.ctx.engine);
    (f.ctx.engine as { executeRaw: unknown }).executeRaw = async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM persistence_brain')) return [{ brain_id: f.brainId, enabled: true, skill_bundles_enabled: true }];
      return base(sql, params as never);
    };
    (f.ctx.engine as { getWorktreeBinding: unknown }).getWorktreeBinding = async () =>
      ({ source_id: 'default', state: 'active', owner_host_id: 'host-a', local_path: root, relative_path: '' });
    const report = await withEnv({ GBRAIN_HOME: temp() }, () => runSharedSkillsMigration(f.ctx, { dryRun: true }));
    expect(report.status).toBe('conflict');
    expect(report.sources[0].stages.at(-1)).toMatchObject({ stage: 'projection', status: 'conflict', code: 'shared_skills_unmanifested' });
    expect(f.calls.some(sql => /INSERT|UPDATE|DELETE/.test(sql))).toBe(false);
    expect(f.config.size).toBe(0);
  });
  test('DB-only migration remains action-required and creates no replacement pages', async () => {
    const f = fixture(); f.pages();
    const result = await runSharedSkillsMigration(f.ctx);
    expect(result.status).toBe('action_required');
    expect(result.sources[0].stages[0].reason).toContain('db_only_export_required');
    expect(f.calls.some(sql => /INSERT|UPDATE|DELETE/.test(sql))).toBe(false);
  });
  test('host-global assignment recognizes a registered complete manifest, but not undeclared skills', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    f.ctx.config.mcp = { skills_dir: join(root, 'skills'), publish_skills: true };
    expect((await runSharedSkillsMigration(f.ctx, { dryRun: true })).pending_actions).toEqual([]);
    mkdirSync(join(root, 'skills/unreviewed'));
    writeFileSync(join(root, 'skills/unreviewed/SKILL.md'), 'Unreviewed local instructions');
    const report = await runSharedSkillsMigration(f.ctx, { dryRun: true });
    expect(report.pending_actions[0]).toContain('sources add shared-skills');
    expect(report.pending_actions[0]).toContain('--no-federated');
    expect(report.permission_changes).toEqual([]);
    expect(readFileSync(join(root, 'skills/unreviewed/SKILL.md'), 'utf8')).toBe('Unreviewed local instructions');
  });
});

describe('packaged default skills', () => {
  test('useful self-contained prose has release pinning, hashes and licensing', () => {
    const files = packagedSharedSkills(), manifest = JSON.parse(files['skillpack.json']);
    expect(manifest.brain_resident).toBe(true);
    expect(manifest.shared_deps).toEqual([]);
    expect(manifest.provenance.release).toBe(manifest.version);
    expect(files.LICENSE).toContain('MIT License');
    for (const path of manifest.skills) {
      expect(files[`${path}/SKILL.md`].length).toBeGreaterThan(1000);
      expect(files[`${path}/SKILL.md`]).not.toContain('(edit me)');
      expect(manifest.provenance.sha256[`${path}/SKILL.md`]).toBe(setupHash(files[`${path}/SKILL.md`]));
    }
  });
  test('compiled bundle works without the source checkout or ambient working directory', async () => {
    const root = temp(), entry = join(root, 'entry.ts'), binary = join(root, 'bundle');
    writeFileSync(entry, `import { packagedSharedSkills } from ${JSON.stringify(join(import.meta.dir, '../src/core/shared-skills/setup-bundle.ts'))}; console.log(JSON.stringify(packagedSharedSkills()));`);
    const child = Bun.spawn([process.execPath, 'build', '--compile', '--no-compile-autoload-bunfig', '--outfile', binary, entry], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stderr: code ? stderr : '', stdout: code ? stdout : '' }).toEqual({ code: 0, stderr: '', stdout: '' });
    rmSync(entry);
    const run = Bun.spawn([binary], { cwd: root, env: { GBRAIN_HOME: root, PATH: '' }, stdout: 'pipe', stderr: 'pipe' });
    const output = await new Response(run.stdout).text();
    expect(await run.exited).toBe(0);
    expect(JSON.parse(output)).toEqual(packagedSharedSkills());
  }, 60_000);
});

describe('shared-skills migration recovery (#5569, #5476, A-NEW-4)', () => {
  test('an inventory that never completed is retaken at the corrected root instead of conflicting (#5569)', async () => {
    const stale = join(temp(), 'missing'), fixed = temp(), f = fixture(stale); writePack(fixed);
    const first = await runSharedSkillsMigration(f.ctx);
    expect(first.sources[0].stages[0]).toMatchObject({ stage: 'inventory', status: 'conflict' });
    f.source.local_path = fixed;
    const second = await runSharedSkillsMigration(f.ctx);
    expect(second.status).not.toBe('conflict');
    expect(second.sources[0].stages[0]).toEqual({ stage: 'inventory', status: 'complete' });
    expect(second.sources[0].root).toBe(fixed);
  });
  test('a completed inventory still refuses a moved root (#5569)', async () => {
    const first = temp(), moved = temp(), f = fixture(first); writePack(first); writePack(moved);
    expect((await runSharedSkillsMigration(f.ctx)).sources[0].stages[0]).toEqual({ stage: 'inventory', status: 'complete' });
    f.source.local_path = moved;
    const report = await runSharedSkillsMigration(f.ctx);
    expect(report.status).toBe('conflict');
    expect(report.sources[0].stages[0].reason).toContain('root changed');
  });
  test('a reviewed inventory change is accepted only by its exact digest (#5476)', async () => {
    const root = temp(), f = fixture(root); writePack(root);
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('action_required');
    writeFileSync(join(root, 'skills/memory-care/SKILL.md'), '---\nname: memory-care\ndescription: Reviewed local edit\n---\nLocal instructions\n');
    const edited = await runSharedSkillsMigration(f.ctx);
    expect(edited.status).toBe('conflict');
    const reason = edited.sources[0].stages[0].reason!;
    expect(reason).toContain('Changed: skills/memory-care/SKILL.md.');
    const digest = /--accept-reviewed-inventory default=([a-f0-9]{64})/.exec(reason)![1];
    expect((await runSharedSkillsMigration(f.ctx, { acceptReviewedInventory: { default: '0'.repeat(64) } })).status).toBe('conflict');
    const accepted = await runSharedSkillsMigration(f.ctx, { acceptReviewedInventory: { default: digest } });
    expect(accepted.status).toBe('action_required');
    expect(accepted.sources[0].stages[0]).toEqual({ stage: 'inventory', status: 'complete' });
    expect(accepted.sources[0].inventory?.hashes['skills/memory-care/SKILL.md']).toBe(setupHash(readFileSync(join(root, 'skills/memory-care/SKILL.md'))));
    expect((await runSharedSkillsMigration(f.ctx)).status).toBe('action_required');
  });
  test('a pack one adoption cannot publish is refused at inventory, not after it (A-NEW-4)', async () => {
    const root = temp(), f = fixture(root);
    const names = Array.from({ length: 128 }, (_, i) => `skill-${String(i).padStart(3, '0')}`);
    for (const name of names) {
      mkdirSync(join(root, 'skills', name), { recursive: true });
      writeFileSync(join(root, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: Synthetic\n---\nBody\n`);
    }
    writeFileSync(join(root, 'skillpack.json'), JSON.stringify({ name: 'example-pack', brain_resident: true, skills: names.map(name => `skills/${name}`) }));
    const report = await runSharedSkillsMigration(f.ctx);
    expect(report.status).toBe('action_required');
    expect(report.sources[0].stages[0]).toMatchObject({ stage: 'inventory', status: 'action_required' });
    expect(report.sources[0].stages[0].reason).toContain('declares 128 skills');
  });
});
