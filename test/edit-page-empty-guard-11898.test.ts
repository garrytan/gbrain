/**
 * #11898: edit_page emptying a non-empty page must refuse before admission and before
 * file publication (never throwing bare Error after file publication and creating an
 * owner_exception receipt that pages doctor --alert for 7 days), and a failed edit_page
 * receipt is settled once a later content write of the same page commits.
 *
 * 1. Protects: inline and segmented edit_page emptying compiled_truth (via edits or section,
 *    with empty or whitespace replacement, local or remote, with or without ## Timeline),
 *    put_page/capture emptying compiled_truth while keeping ## Timeline, engine putPage
 *    backstop typing, and supersessionSql / supersessionAggregateCtes settling failed
 *    edit_page receipts on later committed page-content writes.
 * 2. Fails when: edit_page writes an emptied file to disk and fails in DB putPage with
 *    owner_exception (defect: true), or when a later committed edit_page/put_page fails
 *    to settle a prior failed edit_page receipt in doctor persistence_terminal_failures.
 * 3. Backends: PGLite in-memory and isolated Postgres when DATABASE_URL is set
 *    (registered in test/postgres-unit-arms.txt).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { mapStoreError } from '../src/core/rust-engine/store-errors.ts';
import { operations } from '../src/core/operations.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { preparePageMutation } from '../src/core/persistence/page-prepare.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { readTerminalFailures, readTerminalFailureSummary } from '../src/core/persistence/terminal-failures.ts';
import { supersessionSql } from '../src/core/persistence/terminal-classify.ts';
import { terminalFailuresCheck } from '../src/commands/doctor/checks/persistence-requests.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const CONV_SLUG = 'conversations/2026-10-01-sample-thread';
const CONV_TRUTH = [
  '# Sample Thread',
  '',
  '**Alice Example:** Let us review the roadmap items before Friday.',
  '**Owner Example:** Sounds good, I will send the updated notes tonight.',
].join('\n');
const CONV_CONTENT = `---\ntitle: Sample Thread\ntype: conversation\n---\n\n${CONV_TRUTH}\n`;

async function seedManagedPage(brain: ManagedBrain, slug: string, content: string): Promise<string> {
  const res = await submitPageMutation(brain.ctx, {
    operation: 'put_page',
    params: { slug, request_id: randomUUID(), content },
  });
  return String((res as { revision: string }).revision);
}

for (const backend of testBackends()) {
  describe(`#11898 empty-body edit_page guard and edit_page supersession (${backend})`, () => {
    const openOpts = () => backend === 'postgres' ? { databaseUrl: requirePostgresTestDatabase() } : {};

    test('edit_page emptying a non-empty page refuses with invalid_params before admission, leaves file & DB intact, and never triggers doctor alert', () => managedBrain(async brain => {
      const rev = await seedManagedPage(brain, CONV_SLUG, CONV_CONTENT);
      const filePath = join(brain.root, `${CONV_SLUG}.md`);
      expect(existsSync(filePath)).toBe(true);
      const fileBefore = readFileSync(filePath, 'utf8');
      const snapBefore = (await brain.engine.readPageSnapshot(CONV_SLUG, { sourceId: 'default' }))!;

      // 1. Local edit_page deleting the entire compiled_truth -> invalid_params before admission
      let caught: unknown;
      try {
        await submitPageMutation(brain.ctx, {
          operation: 'edit_page',
          params: {
            slug: CONV_SLUG,
            request_id: randomUUID(),
            expected_revision: rev,
            edits: [{ old_text: snapBefore.page.compiled_truth, new_text: '' }],
          },
        });
      } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(OperationError);
      expect((caught as OperationError).code).toBe('invalid_params');
      expect((caught as OperationError).message).toMatch(/empty|allow_empty/i);

      // 2. Whitespace-only replacement also refuses before admission
      let wsCaught: unknown;
      try {
        await submitPageMutation(brain.ctx, {
          operation: 'edit_page',
          params: {
            slug: CONV_SLUG,
            request_id: randomUUID(),
            expected_revision: rev,
            edits: [{ old_text: snapBefore.page.compiled_truth, new_text: '   \n\t  ' }],
          },
        });
      } catch (e) { wsCaught = e; }
      expect(wsCaught).toBeInstanceOf(OperationError);
      expect((wsCaught as OperationError).code).toBe('invalid_params');

      // 3. Remote (MCP) edit_page via section replace emptying the only section also refuses
      const editOp = operations.find(o => o.name === 'edit_page')!;
      let remoteCaught: unknown;
      try {
        await editOp.handler(
          { ...brain.ctx, remote: true },
          {
            slug: CONV_SLUG,
            request_id: randomUUID(),
            expected_revision: rev,
            edits: [{ old_text: snapBefore.page.compiled_truth, new_text: '' }],
          },
        );
      } catch (e) { remoteCaught = e; }
      expect(remoteCaught).toBeInstanceOf(OperationError);
      expect((remoteCaught as OperationError).code).toBe('invalid_params');

      // 4. File, DB body, receipts, and doctor alert must all be completely clean
      expect(readFileSync(filePath, 'utf8')).toBe(fileBefore);
      const snapAfter = (await brain.engine.readPageSnapshot(CONV_SLUG, { sourceId: 'default' }))!;
      expect(snapAfter.page.compiled_truth).toBe(snapBefore.page.compiled_truth);
      const failedEdits = await brain.engine.executeRaw<{ state: string; error_code: string | null }>(
        `SELECT state, error_code FROM persistence_requests WHERE operation='edit_page' AND slug=$1`,
        [CONV_SLUG],
      );
      expect(failedEdits).toEqual([]);
      const check = await terminalFailuresCheck(brain.engine);
      expect(check?.status).toBe('ok');
    }, openOpts()), 60_000);

    test('edit_page and put_page emptying compiled_truth while keeping ## Timeline refuse before file publication with zero owner_exception', () => managedBrain(async brain => {
      const slug = 'notes/with-timeline';
      const initial = [
        '---',
        'title: With Timeline',
        'type: note',
        '---',
        '',
        'Core compiled truth paragraph.',
        '',
        '## Timeline',
        '- 2026-10-01: Initial event recorded.',
        '',
      ].join('\n');
      const rev = await seedManagedPage(brain, slug, initial);
      const filePath = join(brain.root, `${slug}.md`);
      const fileBefore = readFileSync(filePath, 'utf8');

      // edit_page clearing compiled_truth while leaving ## Timeline intact
      await expect(submitPageMutation(brain.ctx, {
        operation: 'edit_page',
        params: {
          slug,
          request_id: randomUUID(),
          expected_revision: rev,
          edits: [{ old_text: 'Core compiled truth paragraph.', new_text: '' }],
        },
      })).rejects.toMatchObject({ code: 'invalid_params' });

      // put_page clearing compiled_truth while keeping ## Timeline intact via sentinel (without allow_empty)
      const timelineOnly = [
        '---',
        'title: With Timeline',
        'type: note',
        '---',
        '',
        '<!-- timeline -->',
        '## Timeline',
        '- 2026-10-01: Initial event recorded.',
        '',
      ].join('\n');
      await expect(submitPageMutation(brain.ctx, {
        operation: 'put_page',
        params: { slug, request_id: randomUUID(), expected_revision: rev, content: timelineOnly },
      })).rejects.toMatchObject({ code: 'invalid_params' });

      expect(readFileSync(filePath, 'utf8')).toBe(fileBefore);
      const ownerExceptions = await brain.engine.executeRaw<{ id: string }>(
        `SELECT id::text FROM persistence_requests WHERE slug=$1 AND error_detail->>'origin'='owner_exception'`,
        [slug],
      );
      expect(ownerExceptions).toEqual([]);
      expect((await terminalFailuresCheck(brain.engine))?.status).toBe('ok');

      // Direct preparePageMutation on an already-admitted empty edit_page also refuses with invalid_params before file target
      await disposePersistenceConsumer(brain.engine);
      const [source] = await brain.engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
      const binding = await getWorktreeBinding(brain.engine, 'default');
      const snap = (await brain.engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const authority = await submissionAuthority(brain.ctx, 'edit_page', 'default', source!.incarnation, slug);
      const intent = { slug, expected_revision: snap.revision, edits: [{ old_text: 'Core compiled truth paragraph.', new_text: '' }] };
      await admitWrite(brain.engine, {
        principal: authority.principal,
        operation: 'edit_page',
        sourceId: 'default',
        sourceIncarnation: source!.incarnation,
        worktreeId: binding?.worktree_id ?? null,
        topologyGeneration: binding?.topology_generation,
        ownerEpoch: binding?.owner_epoch,
        slug,
        pageId: snap.page.id,
        requestId: randomUUID(),
        callerIntent: intent,
        intent,
        authority,
      });
      const claimed = await claimNextWrite(brain.engine, localHostId());
      await expect(preparePageMutation(brain.engine, claimed!, brain.ctx.config)).rejects.toMatchObject({ code: 'invalid_params' });
    }, openOpts()), 60_000);

    test('segmented page edit_page emptying truth (empty or whitespace) refuses with invalid_params before file publication', () => managedBrain(async brain => {
      await brain.engine.setConfig('pages.segmented_storage', 'on');
      const slug = 'conversations/segmented-empty-guard';
      // > 1 MiB promotes the page to body_storage = 'segmented'.
      const line = '**Alice Example:** Quarterly planning discussion line padding text here.\n';
      const block = line.repeat(240); // ~17 KB
      const body = block.repeat(65).trimEnd(); // ~1.1 MiB
      const rev = await seedManagedPage(brain, slug, `---\ntitle: Segmented Conv\ntype: conversation\n---\n\n${body}\n`);
      const [row] = await brain.engine.executeRaw<{ body_storage: string }>(`SELECT body_storage FROM pages WHERE source_id='default' AND slug=$1`, [slug]);
      expect(row?.body_storage).toBe('segmented');
      const filePath = join(brain.root, `${slug}.md`);
      const fileBefore = readFileSync(filePath, 'utf8');

      for (const replacement of ['', '   \n']) {
        await expect(submitPageMutation(brain.ctx, {
          operation: 'edit_page',
          params: {
            slug,
            request_id: randomUUID(),
            expected_revision: rev,
            edits: [
              { old_text: block, new_text: replacement, expect_matches: 64 },
              { old_text: block.trimEnd(), new_text: replacement, expect_matches: 1 },
            ],
          },
        })).rejects.toMatchObject({ code: 'invalid_params' });
      }

      expect(readFileSync(filePath, 'utf8')).toBe(fileBefore);
      const ownerExceptions = await brain.engine.executeRaw<{ id: string }>(
        `SELECT id::text FROM persistence_requests WHERE slug=$1 AND error_detail->>'origin'='owner_exception'`,
        [slug],
      );
      expect(ownerExceptions).toEqual([]);
      expect((await terminalFailuresCheck(brain.engine))?.status).toBe('ok');

      // put_page over a segmented page: empty body refuses as invalid_params without touching the file;
      // non-empty body succeeds without throwing page_body_segmented.
      await expect(submitPageMutation(brain.ctx, {
        operation: 'put_page',
        params: {
          slug,
          request_id: randomUUID(),
          expected_revision: rev,
          content: '---\ntitle: Big Segmented Note\ntype: note\n---\n\n   \n',
        },
      })).rejects.toMatchObject({ code: 'invalid_params' });
      expect(readFileSync(filePath, 'utf8')).toBe(fileBefore);

      const nonEmptyOverwrite = await submitPageMutation(brain.ctx, {
        operation: 'put_page',
        params: {
          slug,
          request_id: randomUUID(),
          expected_revision: rev,
          content: '---\ntitle: Big Segmented Note\ntype: note\n---\n\nReplacement non-empty body.\n',
        },
      });
      expect(nonEmptyOverwrite.status).toBe('created_or_updated');
      expect(readFileSync(filePath, 'utf8')).toContain('Replacement non-empty body.');

      // Gap-scanning branch in assertSegmentedTruthNonEmpty (gaps.length > 0):
      // Seed a >1 MiB segmented page whose blocks are separated by untouched blank-line gaps.
      const gapSlug = 'conversations/segmented-gap-scan';
      const chunkText = '**Alice Example:** Segmented gap scan prose line with padding text.\n'.repeat(240).trimEnd();
      const gapBody = Array.from({ length: 65 }, (_, i) => i === 0 ? `${chunkText}\nUnique Survivor Line` : chunkText).join('\n\n');
      const gapRev = await seedManagedPage(brain, gapSlug, `---\ntitle: Segmented Gaps\ntype: conversation\n---\n\n${gapBody}\n`);
      const [gapRow] = await brain.engine.executeRaw<{ body_storage: string }>(`SELECT body_storage FROM pages WHERE source_id='default' AND slug=$1`, [gapSlug]);
      expect(gapRow?.body_storage).toBe('segmented');
      const gapFile = join(brain.root, `${gapSlug}.md`);
      const gapFileBefore = readFileSync(gapFile, 'utf8');

      // Deleting all prose chunks + survivor leaves only untouched '\n\n' gaps -> manifest scan refuses with invalid_params
      await expect(submitPageMutation(brain.ctx, {
        operation: 'edit_page',
        params: {
          slug: gapSlug,
          request_id: randomUUID(),
          expected_revision: gapRev,
          edits: [
            { old_text: chunkText, new_text: '', expect_matches: 65 },
            { old_text: 'Unique Survivor Line', new_text: '', expect_matches: 1 },
          ],
        },
      })).rejects.toMatchObject({ code: 'invalid_params' });
      expect(readFileSync(gapFile, 'utf8')).toBe(gapFileBefore);

      // Deleting only chunkText leaves 'Unique Survivor Line' in an untouched gap -> commits cleanly
      const gapCommit = await submitPageMutation(brain.ctx, {
        operation: 'edit_page',
        params: {
          slug: gapSlug,
          request_id: randomUUID(),
          expected_revision: gapRev,
          edits: [{ old_text: chunkText, new_text: '', expect_matches: 65 }],
        },
      });
      expect(gapCommit.status).toBe('created_or_updated');
      expect(readFileSync(gapFile, 'utf8')).toContain('Unique Survivor Line');
    }, openOpts()), 60_000);

    test('remote put_page preserves hidden-only compiled_truth fences and never shadows timeline_rows_would_be_removed', () => managedBrain(async brain => {
      // 1. Page whose compiled_truth holds ONLY a protected takes fence + a ## Timeline section.
      const hiddenSlug = 'notes/hidden-takes-only';
      const takesFence = `${TAKES_FENCE_BEGIN}\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 1 | private engineering hunch | hunch | brain | 0.8 | 2026-10-01 | test |\n${TAKES_FENCE_END}`;
      const initial = [
        '---',
        'title: Hidden Takes Only',
        'type: note',
        '---',
        '',
        takesFence,
        '',
        '---',
        '',
        '## Timeline',
        '',
        '- **2026-10-01** Initial milestone',
        '',
      ].join('\n');
      const rev = await seedManagedPage(brain, hiddenSlug, initial);
      const remoteCtx = { ...brain.ctx, remote: true };
      const remoteUpdated = [
        '---',
        'title: Hidden Takes Only',
        'type: note',
        '---',
        '',
        '---',
        '',
        '## Timeline',
        '',
        '- **2026-10-01** Initial milestone',
        '- **2026-10-02** Follow-up milestone',
        '',
      ].join('\n');
      const ok = await submitPageMutation(remoteCtx, {
        operation: 'put_page',
        params: { slug: hiddenSlug, request_id: randomUUID(), expected_revision: rev, content: remoteUpdated },
      });
      expect(ok.status).toBe('created_or_updated');
      const afterPage = await brain.engine.getPage(hiddenSlug, { sourceId: 'default' });
      expect(afterPage?.compiled_truth).toContain('private engineering hunch');
      expect(afterPage?.timeline).toContain('Follow-up milestone');

      // 2. Remote put_page omitting ## Timeline on a blank-truth page returns timeline_rows_would_be_removed, not invalid_params
      const tlOnlySlug = 'notes/blank-truth-timeline';
      const tlInitial = [
        '---',
        'title: Timeline Only',
        'type: note',
        '---',
        '',
        '---',
        '',
        '## Timeline',
        '',
        '- **2026-10-01** | markdown — Durable entry',
        '',
      ].join('\n');
      const tlRev = await seedManagedPage(brain, tlOnlySlug, tlInitial);
      await expect(submitPageMutation(remoteCtx, {
        operation: 'put_page',
        params: {
          slug: tlOnlySlug,
          request_id: randomUUID(),
          expected_revision: tlRev,
          content: '---\ntitle: Timeline Only\ntype: note\n---\n\n',
        },
      })).rejects.toMatchObject({ code: 'timeline_rows_would_be_removed' });
    }, openOpts()), 60_000);

    test('engine putPage backstop throws OperationError(invalid_params), never bare Error', () => managedBrain(async brain => {
      await seedManagedPage(brain, 'notes/backstop-check', '---\ntitle: Backstop\ntype: note\n---\n\nNon-empty body\n');
      let err: unknown;
      try {
        await brain.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () =>
          tx.putPage('notes/backstop-check', {
            type: 'note', title: 'Backstop', compiled_truth: '', timeline: '', frontmatter: {},
          }), { requestId: randomUUID(), principal: { kind: 'local_cli', id: 'cli' } }));
      } catch (e) { err = e; }
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('invalid_params');
      expect((err as Error).message).toMatch(/refusing to overwrite non-empty page/);

      // RustEngine mapStoreError parity for empty_overwrite
      const rustMapped = mapStoreError(
        Object.assign(new Error("putPage: refusing to overwrite non-empty page 'notes/backstop-check'"), { code: 'empty_overwrite' }),
        { member: 'putPage', slug: 'notes/backstop-check', sourceId: 'default' },
      );
      expect(rustMapped).toBeInstanceOf(OperationError);
      expect((rustMapped as OperationError).code).toBe('invalid_params');
    }, openOpts()), 60_000);

    test('persistence_terminal_failures settles a failed edit_page once a later content write commits (not on add_tag or failed retry)', () => managedBrain(async brain => {
      const { engine } = brain;
      const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
      const inc = source!.incarnation;

      const seedReceipt = async (opts: {
        slug: string; operation: string; state: string; code?: string; detail?: Record<string, unknown>; hoursAgo?: number;
      }) => {
        const reqId = randomUUID();
        const hoursAgo = opts.hoursAgo ?? 1;
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `INSERT INTO persistence_requests (
              request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation,
              digest, intent, intent_bytes, terminal_reservation, authority, state, error_code, error_detail,
              admitter_version, created_at, updated_at, completed_at
            ) VALUES (
              $1::uuid, 'local_cli', 'cli', 'default', $2::uuid, $3, $4,
              $5, '{}'::jsonb, 2, 1024, '{}'::jsonb, $6, $7, $8::text::jsonb,
              '0.60.844.0', now()-($9::double precision*interval '1 hour'), now()-($9::double precision*interval '1 hour'), now()-($9::double precision*interval '1 hour')
            )`,
            [reqId, inc, opts.slug, opts.operation, randomUUID(), opts.state, opts.code ?? null,
              opts.detail ? JSON.stringify(opts.detail) : null, hoursAgo],
          );
        });
        return reqId;
      };

      const slug = 'conversations/legacy-owner-exc';
      const failedEditId = await seedReceipt({
        slug,
        operation: 'edit_page',
        state: 'failed',
        code: 'storage_error',
        detail: { origin: 'owner_exception', error_class: 'Error', stage: 'after_file_publication' },
        hoursAgo: 4,
      });

      // Unsettled initially: doctor warns on owner_exception defect
      expect((await terminalFailuresCheck(engine))?.status).toBe('warn');

      // A later committed add_tag does NOT settle a failed edit_page
      await seedReceipt({ slug, operation: 'add_tag', state: 'committed', hoursAgo: 3 });
      expect((await terminalFailuresCheck(engine))?.status).toBe('warn');

      // A later failed edit_page does NOT settle it either
      await seedReceipt({ slug, operation: 'edit_page', state: 'failed', code: 'edit_not_found', hoursAgo: 2 });
      const beforeCommit = await readTerminalFailureSummary(engine, { sourceIds: ['default'] });
      expect(beforeCommit.status).toBe('ok');
      if (beforeCommit.status === 'ok') {
        expect(beforeCommit.sources[0]?.unresolved.rows).toBe(2);
      }

      // A later committed edit_page settles BOTH prior failed edit_page receipts on the same slug
      await seedReceipt({ slug, operation: 'edit_page', state: 'committed', hoursAgo: 1 });
      const afterCommit = await readTerminalFailureSummary(engine, { sourceIds: ['default'] });
      expect(afterCommit.status).toBe('ok');
      if (afterCommit.status === 'ok') {
        expect(afterCommit.sources[0]?.unresolved.rows).toBe(0);
        expect(afterCommit.sources[0]?.defects).toEqual([]);
        expect(afterCommit.sources[0]?.historical_rows).toBe(2);
      }
      expect((await terminalFailuresCheck(engine))?.status).toBe('ok');

      // Listing and correlated supersessionSql agree row for row
      const listing = await readTerminalFailures(engine, { sourceId: 'default', state: 'all' });
      expect(listing.status).toBe('ok');
      if (listing.status === 'ok') {
        expect(listing.rows!.find(r => r.request_id === failedEditId)).toMatchObject({
          disposition: 'superseded',
          historical: true,
        });
      }
      const [corr] = await engine.executeRaw<{ superseded: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM persistence_requests c WHERE ${supersessionSql('r', 'c')} AND c.state='committed') AS superseded
         FROM persistence_requests r WHERE r.request_id=$1::uuid`,
        [failedEditId],
      );
      expect(corr?.superseded).toBe(true);
    }, openOpts()), 60_000);
  });
}
