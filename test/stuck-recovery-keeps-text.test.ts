/**
 * `gbrain repair stuck-recovery` keeps what an abandoned write was saving. Someone edits a page's file after gbrain
 * wrote it and before the save finished, so the save is stuck; the edit wins, and the text gbrain was asked to save is
 * in the backup directory and named to the user. Before, only its hash was left once the receipt was compacted.
 */
// Value: protects=the text of a save that an outside edit stopped; fails_when=the repair ends the save without keeping its text or without saying where it is; why_new=the existing cases check the prior and disk versions only; retires=n/a.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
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

async function repair(engine: BrainEngine, keep: 'disk' | 'prior') {
  const run = async (opts: Record<string, unknown>) => (await repairRunner(engine, { apply: opts.apply === true }))
    .run('stuck-recovery', await resolveRepairScope(engine, 'default'), { sourceFlag: 'default', explicit: true, ...opts } as never);
  const preview = await run({});
  const result = await run({ apply: true, expect: preview.preview_hash, keep });
  expect(result.outcomes).toEqual({ resolved: 1 });
  return { preview: (preview.details!.recoveries as Array<{ write_text_path?: string }>)[0]!,
    detail: result.outcome_items![0]!.detail as { request_state: string; next: string; backup_dir: string; write_text_path?: string } };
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
});
