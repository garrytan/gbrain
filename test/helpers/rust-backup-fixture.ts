/**
 * Fixtures for the Rust backup tests: a managed Rust home with state a restore must act on, and a forged archive (a
 * snapshot taken straight from the store, with metadata a test may change) for the restore refusals that `backup create`
 * itself would never write.
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeInstallReceipt, privateWrite } from '../../src/core/agent-install/state.ts';
import { writeBackupArchive } from '../../src/core/backup/archive.ts';
import { openRustStore, type OpenRustStoreOptions, type StoreSnapshotManifest } from '../../src/core/rust-engine/store.ts';
import type { RustAddon } from '../../src/core/rust-engine/addon-loader.ts';

export const WRITER = '0b0b0b0b-0000-4000-8000-000000000001';
export const QUEUED_REQUEST = '0a0a0a0a-0000-4000-8000-0000000000a1';
export const CONNECTOR = { kind: 'api', remote_url: 'https://example.invalid/x', credential_cmd: 'pass show x', federated: true, strategy: 'latest' };

export const brainDir = (root: string): string => join(root, '.gbrain', 'brain.rust');

/** A managed home: config, one managed folder with a note, an install receipt. The brain is not opened. */
export function makeHome(root: string): void {
  mkdirSync(join(root, '.gbrain'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'memory'), { recursive: true });
  writeFileSync(join(root, 'memory', 'note.md'), '# Private memory\nPreserve this file.\n');
  privateWrite(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: brainDir(root), embedding_disabled: true }));
  writeInstallReceipt({ format_version: 1, installation_id: randomUUID(), root, harness: 'grok-bot', source_id: 'managed',
    database_path: brainDir(root), state: 'ready', initialized: true, adopted: false, managed_paths: ['memory'], owned_files: {},
    native: { skill_id: 'old-skill', routine_id: 'old-routine', verification: 'unverified' }, search_mode_confirmation_required: false,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
}

/** Seeds the brain at `<root>/.gbrain/brain.rust`: sources, pages with origins, settings, a live job. `extra` adds more, e.g. `liveAuthority`. */
export async function seedBrain(addon: RustAddon, root: string, extra?: (brain: any) => Promise<unknown>): Promise<void> {
  const store = await openRustStore(addon, brainDir(root));
  const b = store.brain;
  try {
    await b.upsertSource({ id: 'managed', name: 'managed', local_path: join(root, 'memory'), config: { federated: false } });
    await b.upsertSource({ id: 'ext', name: 'ext', local_path: '/somewhere/else', config: CONNECTOR });
    await b.putPage('notes/a', { type: 'note', title: 'Alpha note', compiled_truth: 'zebra crossing text', source_path: join(root, 'memory', 'note.md') }, { sourceId: 'managed' });
    await b.putPage('notes/b', { type: 'note', title: 'Beta note', compiled_truth: 'plain text', source_path: '/elsewhere/b.md' }, { sourceId: 'ext' });
    await b.setConfig('autopilot.dream.enabled', 'true');
    await b.admitJob({ maxSpawnDepth: 5, insert: { name: 'work', queue: 'default', status: 'waiting', priority: 0, data: {}, max_attempts: 3, backoff_type: 'fixed',
      backoff_delay: 1000, backoff_jitter: 0, on_child_fail: 'fail_parent', remove_on_complete: false, remove_on_fail: false, submission_authority: { version: 1, kind: 'application' } } });
    await extra?.(b);
  } finally { await store.close(); }
}

/** A local writer and an OAuth client: live authority, which a restore does not revoke yet, so it refuses an archive that holds any (`archived_authority`). */
export async function liveAuthority(b: any): Promise<void> {
  await b.registerLocalWriter({ id: WRITER, lane: 'cli', credentialHash: 'ab'.repeat(32), grantCeiling: null });
  await b.insertOauthClient({ client_id: 'c1', client_name: 'one', scope: 'read' });
}

/** One queued write request, left unfinished: what a busy brain's snapshot often holds. */
export const queueWrite = (b: any): Promise<unknown> =>
  b.admitWrite({ principal: { kind: 'local_cli', id: 'writer-1' }, operation: 'put_page', requestId: QUEUED_REQUEST, slug: 'queued/x', callerIntent: {} });

/**
 * An archive built straight from the store (`snapshotTo`, no census), so a test can hold what `backup create` refuses to
 * write: unfinished requests, a changed store identity. `change` edits the metadata and `damage` the copied files before
 * they are written, so the archive's own checksums are consistent with bytes that are not the snapshot.
 */
export async function forgeArchive(addon: RustAddon, root: string, output: string, change?: (metadata: Record<string, any>) => void, damage?: (snapshotDir: string) => void, open?: OpenRustStoreOptions): Promise<StoreSnapshotManifest> {
  const store = await openRustStore(addon, brainDir(root), open);
  const snapshot = join(root, `.forged-${randomUUID()}`);
  try {
    const manifest = await store.snapshotTo(snapshot, { opId: `forge-${randomUUID()}` });
    const sources = await store.brain.listAllSources({ includeArchived: true }) as ArchivedSource[];
    await writeForgedArchive(root, output, snapshot, manifest, sources, change, damage);
    return manifest;
  } finally { await store.close(); }
}

/** A source as `listAllSources` returns it: what the archive's `sources` list is made from. */
export type ArchivedSource = { id: string; incarnation: string; local_path: string | null };

/**
 * An archive of a snapshot that another build made and that is checked in (`snapshotDir` holds its `records.redb`, `FORMAT`
 * and `SNAPSHOT.json`). This build never opens that store, so the archive holds the other build's bytes and format number;
 * opening it here first would move a seeded store's number. The snapshot is copied, so the checked-in files stay as they are.
 */
export async function archiveFromSnapshot(root: string, output: string, snapshotDir: string, sources: ArchivedSource[]): Promise<StoreSnapshotManifest> {
  const snapshot = join(root, `.forged-${randomUUID()}`);
  mkdirSync(snapshot, { recursive: true, mode: 0o700 });
  for (const name of ['records.redb', 'FORMAT', 'SNAPSHOT.json']) copyFileSync(join(snapshotDir, name), join(snapshot, name));
  const manifest = JSON.parse(readFileSync(join(snapshot, 'SNAPSHOT.json'), 'utf8')) as StoreSnapshotManifest;
  await writeForgedArchive(root, output, snapshot, manifest, sources);
  return manifest;
}

async function writeForgedArchive(root: string, output: string, snapshot: string, manifest: StoreSnapshotManifest, listed: ArchivedSource[], change?: (metadata: Record<string, any>) => void, damage?: (snapshotDir: string) => void): Promise<void> {
  const sources = listed.map(s => ({ id: s.id, incarnation: s.incarnation, local_path: s.local_path,
    managed_relative_path: s.local_path === join(root, 'memory') ? 'memory' : null }));
  const metadata: Record<string, any> = { kind: 'gbrain-rust', created_at: new Date().toISOString(), gbrain_version: 'test', schema_version: manifest.schema_version,
    original_root: root, classification: 'sensitive-full-database-state',
    store: { engine_format_version: manifest.engine_format_version, generation: manifest.generation, brain_id: manifest.brain_id, schema_version: manifest.schema_version,
      snapshot_manifest_sha256: createHash('sha256').update(readFileSync(join(snapshot, 'SNAPSHOT.json'))).digest('hex') },
    sources, managed_paths: ['memory'], installation: null, credential_references: [], omitted: [] };
  change?.(metadata);
  damage?.(snapshot);
  const config = join(snapshot, 'config.json');
  writeFileSync(config, readFileSync(join(root, '.gbrain', 'config.json')));
  await writeBackupArchive(output, metadata, [
    ...['records.redb', 'FORMAT', 'SNAPSHOT.json'].map(name => ({ path: `store/${name}`, file: join(snapshot, name) })),
    { path: 'config.json', file: config }, { path: 'files/memory/note.md', file: join(root, 'memory', 'note.md') },
  ]);
}
