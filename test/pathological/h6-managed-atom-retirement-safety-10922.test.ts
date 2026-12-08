/**
 * H-6 (#10922): managed atom re-extraction retirement safety and doctor/restore parity.
 *
 * Protects:
 *   A1. Managed generation overwrite failure blocks sibling retirement: when an overwrite member fails
 *       after activation, the sibling retire member refuses revision_conflict and keeps the earlier atom
 *       live. Pending member resume orders overwrite before retire even when the retiring slug sorts
 *       alphabetically before the overwriting slug.
 *   A1b. Missing replacement witness blocks retirement: if a live generation's replacement atom disappears
 *       before a pending managed_atom_delete runs, the delete refuses revision_conflict and keeps the
 *       earlier atom live instead of leaving zero live atoms.
 *   A2. Empty rescan withdrawal guard & retirement stamp: an unrelated source-wide ('*') withdrawal plus
 *       edited prose never retires live atoms on an empty rescan. A genuine withdrawal retires only the
 *       atom whose quote the withdrawal removed and stamps retired_by='extract-atoms' (not
 *       'managed-reextract'), so atoms-restore never offers to revive withdrawn claims.
 *   A3. Renamed managed page publication ordering: on a non-private renamed page, a failed or held
 *       publication leaves the old-slug atoms live; once the new generation commits, old-slug atoms
 *       retire with retired_by='extract-atoms' (not 'managed-reextract').
 *   A4. Same-hash replacement accuracy: a retired managed-reextract atom superseded by a live generation
 *       at the same source_hash is marked replaced=true, restorable=false so atoms-restore never revives
 *       superseded atoms as duplicates.
 *   B1. Doctor atom_retirements_restorable parity with gbrain repair atoms-restore: doctor reports ALL
 *       restorable retirements (both legacy and ledger-covered) with the exact count and origin count
 *       atoms-restore previews, propagates StatementDeadlineError instead of swallowing it, and budget
 *       last-known replay marks exact=false with an explicit stale-count warning.
 *
 * PGLite always, live Postgres when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatOpts, ChatResult } from '../../src/core/ai/gateway.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { runPhaseExtractAtoms } from '../../src/core/cycle/extract-atoms.ts';
import { renderFactsTable, type ParsedFact } from '../../src/core/facts-fence.ts';
import { renamePageOntoSlug } from '../../src/commands/sync/rename-collision.ts';
import { disposePersistenceConsumer, waitForWrites } from '../../src/core/persistence/service.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { operations } from '../../src/core/operations.ts';
import { OperationError, type OperationContext } from '../../src/core/ops/contract.ts';
import { listPendingMembers } from '../../src/core/generations/managed.ts';
import { atomOriginScopeSql, atomRetirementsSql } from '../../src/core/persistence/atom-retirement-hold.ts';
import { atomsRestoreRepair } from '../../src/core/repair/atoms-restore.ts';
import { atomRetirementsRestorableCheck } from '../../src/commands/doctor/checks/atom-retirements.ts';
import { listRestorableAtomRetirements } from '../../src/core/engine-sql/doctor-derived.ts';
import { lastKnownCheck } from '../../src/commands/doctor/last-known.ts';
import { StatementDeadlineError } from '../../src/core/statement-deadline.ts';
import { managedBrain, pathologicalArms } from './harness.ts';

const NOTE = 'notes/acme-example-retire-safety';
const body = (label: string) =>
  '---\ntype: note\ntitle: Acme example safety note\n---\n\n'
  + (label + ': the team validates every rollout before retiring older notes and tracks live outcomes carefully. ').repeat(10) + '\n';

const fact = (rowNum: number, claim: string, visibility = 'world'): ParsedFact =>
  ({ rowNum, claim, visibility, kind: 'fact', confidence: 1, notability: 'medium', active: true } as ParsedFact);

function stubChat(items: Array<{ title: string; body?: string; source_quote?: string }>) {
  let calls = 0;
  const chat = async (_o: ChatOpts): Promise<ChatResult> => {
    calls++;
    const payload = items.map(it => ({
      title: it.title,
      body: it.body ?? (it.title + '.'),
      atom_type: 'insight',
      ...(it.source_quote ? { source_quote: it.source_quote } : {}),
    }));
    const text = JSON.stringify(payload);
    return {
      text,
      blocks: [{ type: 'text', text }],
      stopReason: 'end',
      usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-haiku-4-5',
      providerId: 'anthropic',
    };
  };
  return { chat, calls: () => calls };
}

const atomsFor = (engine: BrainEngine, sourceSlug = NOTE) =>
  engine.executeRaw<{ slug: string; live: boolean; retired_by: string | null; source_slug: string | null; source_hash: string | null }>(
    `SELECT slug, deleted_at IS NULL AS live, frontmatter->>'retired_by' AS retired_by,
            frontmatter->>'source_slug' AS source_slug, frontmatter->>'source_hash' AS source_hash
       FROM pages WHERE source_id='default' AND type='atom' AND frontmatter->>'source_slug'=$1 ORDER BY slug`,
    [sourceSlug],
  );

async function putNote(ctx: OperationContext, content: string, slug = NOTE) {
  const snap = await ctx.engine.readPageSnapshot(slug, { sourceId: 'default' });
  await operations.find(o => o.name === 'put_page')!.handler(ctx, {
    slug,
    content,
    ...(snap ? { expected_revision: snap.revision } : {}),
  });
  await disposePersistenceConsumer(ctx.engine);
}

async function extract(engine: BrainEngine, items: Array<{ title: string; body?: string; source_quote?: string }>, slug = NOTE) {
  const stub = stubChat(items);
  const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
  const result = await runPhaseExtractAtoms(engine, {
    sourceId: 'default',
    _chat: stub.chat,
    _transcripts: [],
    _pages: [{ slug, content: page.compiled_truth, contentHash: page.content_hash! }],
  });
  await disposePersistenceConsumer(engine);
  return { status: result.status, calls: stub.calls() };
}

async function drain(engine: BrainEngine) {
  const pending = await engine.executeRaw<WriteRequest>(
    "SELECT * FROM persistence_requests WHERE source_id='default' AND state IN ('queued','running','recovering')",
  );
  await waitForWrites(engine, pending, { engine: engine.kind } as GBrainConfig, 60_000);
  await disposePersistenceConsumer(engine);
}

for (const { backend, databaseUrl } of pathologicalArms()) {
  describe('H-6 (#10922) managed atom retirement safety & doctor parity (' + backend + ')', () => {
    test('A1: failed overwrite after activation blocks sibling retire and resume orders overwrite before retire', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await putNote(ctx, body('gen1'));
        // Retiring slug ('aa-early-retire') intentionally sorts alphabetically BEFORE overwriting slug ('zz-late-overwrite').
        expect((await extract(engine, [
          { title: 'AA early retire' },
          { title: 'ZZ late overwrite' },
        ])).status).toBe('ok');
        const g1 = await atomsFor(engine);
        expect(g1.every(a => a.live)).toBe(true);
        const retiringSlug = g1.find(a => a.slug.includes('aa-early-retire'))!.slug;
        const overwritingSlug = g1.find(a => a.slug.includes('zz-late-overwrite'))!.slug;
        expect(retiringSlug < overwritingSlug).toBe(true);

        await putNote(ctx, body('gen2'));
        let faulted = false;
        installFaultHook(async (point, detail) => {
          if (faulted || point !== 'consumer:preparing' || !detail.writeId) return;
          const [row] = await engine.executeRaw<{ slug: string; kind: string | null; phase: string | null }>(
            "SELECT slug, intent->>'kind' AS kind, intent->>'phase' AS phase FROM persistence_requests WHERE id=$1::uuid",
            [detail.writeId],
          );
          if (row?.kind !== 'managed_atom_page' || row.phase !== 'overwrite' || row.slug !== overwritingSlug) return;
          faulted = true;
          throw new OperationError('revision_conflict', `Injected overwrite failure on ${row.slug}`, 'Retry.');
        });
        try {
          await extract(engine, [
            { title: 'ZZ late overwrite' },
            { title: 'MM fresh replacement' },
          ]).catch(() => undefined);
        } finally {
          installFaultHook(undefined);
        }
        expect(faulted).toBe(true);
        await drain(engine);

        // The retiring atom MUST stay live while its sibling overwrite is still pending/unsettled.
        const mid = await atomsFor(engine);
        expect(mid.find(a => a.slug === retiringSlug)).toMatchObject({ live: true, retired_by: null });
        const [retireReq] = await engine.executeRaw<{ state: string; error_code: string | null }>(
          `SELECT state, error_code FROM persistence_requests WHERE source_id='default' AND slug=$1 AND intent->>'kind'='managed_atom_delete' ORDER BY sequence DESC LIMIT 1`,
          [retiringSlug],
        );
        expect(retireReq).toEqual({ state: expect.not.stringMatching(/^committed$/), error_code: 'revision_conflict' });

        // Pending members MUST list overwrite BEFORE retire despite alphabetical slug order.
        const pending = await listPendingMembers(engine, ['default'], 'atom');
        const overwriteIdx = pending.findIndex(m => m.slug === overwritingSlug && m.action === 'overwrite');
        const retireIdx = pending.findIndex(m => m.slug === retiringSlug && m.action === 'retire');
        expect(overwriteIdx).toBeGreaterThanOrEqual(0);
        expect(retireIdx).toBeGreaterThan(overwriteIdx);

        // Next run resumes pending members: overwrite settles first, then retire commits cleanly.
        await extract(engine, [
          { title: 'ZZ late overwrite' },
          { title: 'MM fresh replacement' },
        ]);
        const after = await atomsFor(engine);
        expect(after.find(a => a.slug === overwritingSlug)?.live).toBe(true);
        expect(after.find(a => a.slug === retiringSlug)?.live).toBe(false);
        expect(await listPendingMembers(engine, ['default'], 'atom')).toEqual([]);
      }, { databaseUrl });
    }, 240_000);

    test('A1b: missing replacement witness blocks pending managed_atom_delete from leaving zero live atoms', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await putNote(ctx, body('witness-gen1'));
        expect((await extract(engine, [
          { title: 'Baseline rule one' },
          { title: 'Baseline rule two' },
        ])).status).toBe('ok');
        const g1 = await atomsFor(engine);
        expect(g1.map(a => a.live)).toEqual([true, true]);

        await putNote(ctx, body('witness-gen2'));
        let crashed = false;
        installFaultHook(async point => {
          if (point === 'generation:member') {
            crashed = true;
            throw new OperationError('revision_conflict', 'Simulated crash before retire member', 'Retry.');
          }
        });
        try {
          await extract(engine, [{ title: 'Fresh replacement witness' }]).catch(() => undefined);
          await drain(engine);
        } finally {
          installFaultHook(undefined);
        }
        expect(crashed).toBe(true);
        const created = (await atomsFor(engine)).find(a => a.slug.includes('fresh-replacement-witness'))!;
        expect(created.live).toBe(true);

        // Simulate the replacement atom disappearing before pending retires run.
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw("UPDATE pages SET deleted_at=now() WHERE source_id='default' AND slug=$1", [created.slug]);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        // Resuming pending retires MUST refuse because the live generation has no live replacement witness.
        await extract(engine, [{ title: 'Fresh replacement witness' }]).catch(() => undefined);
        await drain(engine);
        const after = await atomsFor(engine);
        for (const old of g1) {
          expect(after.find(a => a.slug === old.slug)).toMatchObject({ live: true, retired_by: null });
        }
      }, { databaseUrl });
    }, 240_000);

    test('A2: unrelated wildcard withdrawal + edited prose retires nothing on empty rescan; genuine withdrawal stamps extract-atoms', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const withdrawnClaim = 'Acme-example withdrawn pricing claim canarywithdrawn10922';
        const retainedClaim = 'Acme-example retained pricing claim canaryretained10922';
        const proseV1 = '---\ntype: note\ntitle: Acme example pricing\n---\n\n'
          + 'The team documented canaryprose10922 for the launch review. '
          + 'Every rollout review tracks outcomes and preserves verified notes across iterations. '.repeat(6)
          + '\n\n' + renderFactsTable([fact(1, withdrawnClaim), fact(2, retainedClaim)]);
        await putNote(ctx, proseV1);

        expect((await extract(engine, [
          { title: 'Prose decision', source_quote: 'canaryprose10922' },
          { title: 'Withdrawn fact atom', source_quote: 'canarywithdrawn10922' },
          { title: 'Retained fact atom', source_quote: 'canaryretained10922' },
        ])).status).toBe('ok');
        const g1 = await atomsFor(engine);
        expect(g1.length).toBe(3);
        expect(g1.every(a => a.live)).toBe(true);

        // Record an UNRELATED source-wide ('*') withdrawal strictly newer than Gen 1's scan and edit the prose so canaryprose10922 is rephrased.
        await engine.executeRaw(
          "INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, withdrawn_at) VALUES('default','world','*',gbrain_fact_fingerprint($1), now() + interval '1 second')",
          ['Unrelated claim from a completely different page'],
        );
        const proseV2 = '---\ntype: note\ntitle: Acme example pricing\n---\n\n'
          + 'The team documented rephrased rollout reviews and tracks every decision carefully. '.repeat(6)
          + '\n\n' + renderFactsTable([fact(1, withdrawnClaim), fact(2, retainedClaim)]);
        await putNote(ctx, proseV2);

        // Empty rescan MUST keep ALL 3 atoms live (neither prose edit nor unrelated '*' withdrawal withdrew any claim on this page).
        expect((await extract(engine, [])).status).toBe('ok');
        const afterUnrelated = await atomsFor(engine);
        expect(afterUnrelated.every(a => a.live && a.retired_by === null)).toBe(true);

        // Now genuinely withdraw withdrawnClaim on NOTE; empty rescan MUST retire ONLY the withdrawn atom,
        // and stamp retired_by='extract-atoms' (NOT 'managed-reextract') so atoms-restore never revives it.
        await engine.executeRaw(
          "INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, withdrawn_at) VALUES('default','world',$1,gbrain_fact_fingerprint($2), now() + interval '2 seconds')",
          [NOTE, withdrawnClaim],
        );
        expect((await extract(engine, [])).status).toBe('ok');
        const afterGenuine = await atomsFor(engine);
        const withdrawnAtom = afterGenuine.find(a => a.slug.includes('withdrawn-fact-atom'))!;
        const proseAtom = afterGenuine.find(a => a.slug.includes('prose-decision'))!;
        const retainedAtom = afterGenuine.find(a => a.slug.includes('retained-fact-atom'))!;
        expect(withdrawnAtom).toMatchObject({ live: false, retired_by: 'extract-atoms' });
        expect(proseAtom).toMatchObject({ live: true, retired_by: null });
        expect(retainedAtom).toMatchObject({ live: true, retired_by: null });

        const preview = await atomsRestoreRepair.plan(engine, { brain_id: 'brain', source_ids: ['default'] }, null, { apply: false });
        expect(preview.listing).toEqual([]);
      }, { databaseUrl });
    }, 240_000);

    test('A3: renamed non-private managed page keeps old atoms live if new publication fails, and stamps extract-atoms once published', async () => {
      await managedBrain(async ({ engine, ctx, root }) => {
        const oldSlug = 'notes/acme-example-before-rename';
        const newSlug = 'notes/acme-example-after-rename';
        await putNote(ctx, body('before-rename'), oldSlug);
        expect((await extract(engine, [
          { title: 'Old slug rule one' },
          { title: 'Old slug rule two' },
        ], oldSlug)).status).toBe('ok');
        const oldAtoms = await atomsFor(engine, oldSlug);
        expect(oldAtoms.length).toBe(2);
        expect(oldAtoms.every(a => a.live)).toBe(true);

        // Rename to another world slug (both DB row and canonical worktree file) and edit content so extraction runs on the new slug.
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          expect(await renamePageOntoSlug(engine, { sourceId: 'default', oldSlug, newSlug, to: newSlug + '.md' })).toBe('renamed');
          renameSync(join(root, oldSlug + '.md'), join(root, newSlug + '.md'));
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
        await putNote(ctx, body('after-rename-edited'), newSlug);

        // Fault the new-slug atom create so publication fails.
        let faulted = false;
        installFaultHook(async (point, detail) => {
          if (faulted || point !== 'consumer:preparing' || !detail.writeId) return;
          const [row] = await engine.executeRaw<{ slug: string; kind: string | null }>(
            "SELECT slug, intent->>'kind' AS kind FROM persistence_requests WHERE id=$1::uuid",
            [detail.writeId],
          );
          if (row?.kind !== 'managed_atom_page' || !row.slug.includes('new-slug-rule')) return;
          faulted = true;
          throw new OperationError('revision_conflict', 'Injected failure publishing renamed-slug atom', 'Retry.');
        });
        try {
          await extract(engine, [{ title: 'New slug rule' }], newSlug).catch(() => undefined);
          await drain(engine);
        } finally {
          installFaultHook(undefined);
        }
        expect(faulted).toBe(true);

        // Old-slug atoms MUST remain live because the new publication failed!
        const oldAfterFail = await atomsFor(engine, oldSlug);
        expect(oldAfterFail.every(a => a.live && a.retired_by === null)).toBe(true);

        // Next edit & succeeding publication on newSlug now retires old-slug atoms with retired_by='extract-atoms' (not 'managed-reextract').
        await putNote(ctx, body('after-rename-retry'), newSlug);
        expect((await extract(engine, [{ title: 'New slug rule' }], newSlug)).status).toBe('ok');
        const newAtoms = await atomsFor(engine, newSlug);
        expect(newAtoms.some(a => a.live)).toBe(true);
        const oldAfterSuccess = await atomsFor(engine, oldSlug);
        expect(oldAfterSuccess.every(a => !a.live && a.retired_by === 'extract-atoms')).toBe(true);
        const preview = await atomsRestoreRepair.plan(engine, { brain_id: 'brain', source_ids: ['default'] }, null, { apply: false });
        expect(preview.listing).toEqual([]);
      }, { databaseUrl });
    }, 240_000);

    test('A4: same-hash re-extraction superseded by a live generation is marked replaced=true, restorable=false', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const claim = 'Acme-example same-hash withdrawal trigger canary10922';
        await putNote(ctx, body('same-hash') + '\n' + renderFactsTable([fact(1, claim)]));
        expect((await extract(engine, [{ title: 'Old same hash title' }])).status).toBe('ok');
        const g1 = await atomsFor(engine);
        expect(g1.length).toBe(1);
        const oldSlug = g1[0]!.slug;
        const hash1 = g1[0]!.source_hash;

        // Re-offer the EXACT SAME content_hash via a world withdrawal, and emit a different atom title.
        await engine.executeRaw(
          "INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES('default','world',$1,gbrain_fact_fingerprint($2))",
          [NOTE, claim],
        );
        expect((await extract(engine, [{ title: 'New same hash title' }])).status).toBe('ok');
        const after = await atomsFor(engine);
        const oldAtom = after.find(a => a.slug === oldSlug)!;
        const newAtom = after.find(a => a.slug !== oldSlug)!;
        expect(oldAtom).toMatchObject({ live: false, retired_by: 'managed-reextract', source_hash: hash1 });
        expect(newAtom).toMatchObject({ live: true, source_hash: hash1 });

        // atomRetirementsSql MUST see the live generation replacement even though source_hash is identical!
        const rows = await engine.executeRaw<{ slug: string; replaced: boolean; restorable: boolean }>(
          `SELECT slug, replaced, restorable FROM (${atomRetirementsSql("p.source_id='default'")}) c WHERE slug=$1`,
          [oldSlug],
        );
        expect(rows).toEqual([{ slug: oldSlug, replaced: true, restorable: false }]);

        const preview = await atomsRestoreRepair.plan(engine, { brain_id: 'brain', source_ids: ['default'] }, null, { apply: false });
        expect(preview.listing).toEqual([]);
        const doctor = await atomRetirementsRestorableCheck(engine, ['default']);
        expect(doctor.status).toBe('ok');
        expect(doctor.details?.count).toBe(0);
      }, { databaseUrl });
    }, 240_000);

    test('B1: doctor atom_retirements_restorable matches atoms-restore (legacy + ledger-covered), propagates budget errors, and marks stale last-known', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const originLegacy = 'notes/acme-example-origin-legacy';
        const originLedger = 'notes/acme-example-origin-ledger';
        await putNote(ctx, body('origin-legacy'), originLegacy);
        await putNote(ctx, body('origin-ledger'), originLedger);

        // Seed 2 legacy retired atoms (no ledger row) and 3 ledger-covered retired atoms (with a live
        // derived_generations row whose active replacement is absent — matching the #10922 157 vs 9,967 gap).
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          const seedRetiredAtom = async (slug: string, originSlug: string, hash: string) => {
            await engine.putPage(slug, {
              type: 'atom',
              title: slug,
              compiled_truth: 'Retired atom content.',
              timeline: '',
              frontmatter: {
                source_slug: originSlug,
                source_hash: hash,
                managed_extraction: 'true',
                retired_by: 'managed-reextract',
                retired_at: '2026-11-27T10:00:00Z',
              },
            }, { sourceId: 'default' });
            await engine.executeRaw(
              "UPDATE pages SET deleted_at='2026-11-27T10:00:00Z'::timestamptz WHERE source_id='default' AND slug=$1",
              [slug],
            );
          };

          await seedRetiredAtom('atoms/legacy-atom-1', originLegacy, 'aaaaaaaaaaaaaaaa');
          await seedRetiredAtom('atoms/legacy-atom-2', originLegacy, 'aaaaaaaaaaaaaaaa');
          await seedRetiredAtom('atoms/ledger-atom-1', originLedger, 'bbbbbbbbbbbbbbbb');
          await seedRetiredAtom('atoms/ledger-atom-2', originLedger, 'bbbbbbbbbbbbbbbb');
          await seedRetiredAtom('atoms/ledger-atom-3', originLedger, 'bbbbbbbbbbbbbbbb');

          const [gen] = await engine.executeRaw<{ id: number }>(
            `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash, completeness)
              VALUES ('default', 'atom', $1, 1, 'live', 'op-10922-ledger', 'hash-10922', '{"complete":true,"managed":true}'::jsonb)
              RETURNING id`,
            ['source_slug:' + originLedger],
          );
          for (const slug of ['atoms/ledger-atom-1', 'atoms/ledger-atom-2', 'atoms/ledger-atom-3']) {
            await engine.executeRaw(
              `INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
                VALUES ($1, $2, 'id-10922', 'retired', false)`,
              [gen!.id, slug],
            );
          }

          // Case 1: Mixed legacy (2) + ledger-covered (3) = 5 total across 2 origins.
          const preview = await atomsRestoreRepair.plan(engine, { brain_id: 'brain', source_ids: ['default'] }, null, { apply: false });
          expect(preview.listing?.length).toBe(5);

          const doctor = await atomRetirementsRestorableCheck(engine, ['default']);
          expect(doctor.status).toBe('warn');
          expect(doctor.details?.count).toBe(5);
          expect(doctor.details?.origins).toBe(2);
          expect(doctor.details?.ledger_covered).toBe(3);

          const derivedRows = await listRestorableAtomRetirements((sql, params) => engine.executeRaw(sql, params), ['default']);
          expect(derivedRows.length).toBe(1);
          expect(Number(derivedRows[0]!.count)).toBe(5);
          expect(Number(derivedRows[0]!.origins)).toBe(2);

          // Case 2: Only ledger-covered retirements (0 legacy, 3 ledger-covered) MUST still warn (never status: 'ok').
          await engine.executeRaw("DELETE FROM pages WHERE source_id='default' AND slug IN ('atoms/legacy-atom-1','atoms/legacy-atom-2')");
          const ledgerOnlyDoctor = await atomRetirementsRestorableCheck(engine, ['default']);
          expect(ledgerOnlyDoctor.status).toBe('warn');
          expect(ledgerOnlyDoctor.details?.count).toBe(3);
          expect(ledgerOnlyDoctor.details?.origins).toBe(1);
          expect(ledgerOnlyDoctor.details?.ledger_covered).toBe(3);

          // Case 3: StatementDeadlineError propagates so doctor registry handles budget expiry cleanly.
          const deadlineEngine = new Proxy(engine, {
            get(target, prop, receiver) {
              // The Rust trunk's check reads through typed store members instead of executeRaw; the deadline must propagate from either path.
              if (prop === 'executeRaw' || prop === 'listRestorableAtomRetirements' || prop === 'countLedgerCoveredAtomRetirements') {
                return async () => { throw new StatementDeadlineError(15_000); };
              }
              const v = Reflect.get(target, prop, receiver);
              return typeof v === 'function' ? v.bind(target) : v;
            },
          });
          await expect(atomRetirementsRestorableCheck(deadlineEngine, ['default'])).rejects.toBeInstanceOf(StatementDeadlineError);

          // Case 4: Budget-expired last-known replay marks exact=false and states counts may be stale.
          const cached = lastKnownCheck(ledgerOnlyDoctor, '2026-11-27T10:00:00Z', 'budget', Date.parse('2026-11-27T12:00:00Z'));
          expect(cached.details?.exact).toBe(false);
          expect(cached.message).toContain("not finished within this run's budget");
          expect(cached.message).toContain('stale');
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
      }, { databaseUrl });
    }, 240_000);

    test('A1c: blocked pending retirement never bricks source extraction or burns retry ID while sibling overwrite is failing', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const otherSlug = 'notes/acme-example-other-page';
        const thirdSlug = 'notes/acme-example-third-page';
        await putNote(ctx, body('v1'));
        expect((await extract(engine, [{ title: 'Alpha rule' }, { title: 'Beta rule' }])).status).toBe('ok');
        const g1 = await atomsFor(engine);
        const alphaSlug = g1.find(a => a.slug.includes('alpha'))!.slug;
        const betaSlug = g1.find(a => a.slug.includes('beta'))!.slug;

        await putNote(ctx, body('v2-blocked-resume'));
        // Fault alpha's overwrite twice (run 1 + run 2 resume) via coordinator hook, then clear for run 3.
        let alphaFaultsRemaining = 2;
        installFaultHook(async (point, detail) => {
          if (alphaFaultsRemaining <= 0 || point !== 'consumer:preparing' || !detail.writeId) return;
          const [row] = await engine.executeRaw<{ slug: string; kind: string | null; phase: string | null }>(
            "SELECT slug, intent->>'kind' AS kind, intent->>'phase' AS phase FROM persistence_requests WHERE id=$1::uuid",
            [detail.writeId],
          );
          if (row?.kind !== 'managed_atom_page' || row.phase !== 'overwrite' || row.slug !== alphaSlug) return;
          alphaFaultsRemaining--;
          throw new OperationError('revision_conflict', `Injected overwrite failure on ${row.slug}`, 'Retry.');
        });
        try {
          await extract(engine, [{ title: 'Alpha rule', body: 'Updated alpha v2.' }]).catch(() => undefined);
          await drain(engine);
          expect((await atomsFor(engine)).find(a => a.slug === betaSlug)?.live).toBe(true);
          const [{ count: betaReqsBefore }] = await engine.executeRaw<{ count: number }>(
            "SELECT count(*)::int AS count FROM persistence_requests WHERE source_id='default' AND slug=$1 AND intent->>'kind'='managed_atom_delete'",
            [betaSlug],
          );

          // Run 2: alpha faults a second time; resumeManagedGenerationMembers MUST NOT throw or burn beta's retry ID,
          // and another page in the same source MUST still extract cleanly!
          await putNote(ctx, body('other-v1'), otherSlug);
          const res2 = await extract(engine, [{ title: 'Other page rule' }], otherSlug);
          expect(res2.status).toBe('ok');
          expect((await atomsFor(engine, otherSlug)).some(a => a.live)).toBe(true);
          expect((await atomsFor(engine)).find(a => a.slug === betaSlug)?.live).toBe(true);
          const [{ count: betaReqsAfterBlocked }] = await engine.executeRaw<{ count: number }>(
            "SELECT count(*)::int AS count FROM persistence_requests WHERE source_id='default' AND slug=$1 AND intent->>'kind'='managed_atom_delete'",
            [betaSlug],
          );
          expect(betaReqsAfterBlocked).toBe(betaReqsBefore);
        } finally {
          installFaultHook(undefined);
        }

        // Run 3: fault is cleared; resumeManagedGenerationMembers settles alpha AND retires beta cleanly!
        const res3 = await runPhaseExtractAtoms(engine, { sourceId: 'default', _pages: [], _transcripts: [], _chat: stubChat([]).chat });
        expect(['ok', 'skipped']).toContain(res3.status);
        const finalAtoms = await atomsFor(engine);
        expect(finalAtoms.find(a => a.slug === alphaSlug)?.live).toBe(true);
        expect(finalAtoms.find(a => a.slug === betaSlug)?.live).toBe(false);

        // Also prove deleting a replacement witness on one origin never bricks extraction of a third page.
        await putNote(ctx, body('other-v2'), otherSlug);
        installFaultHook(async point => {
          if (point === 'generation:member') throw new OperationError('revision_conflict', 'Stop before retire', 'Retry.');
        });
        try {
          await extract(engine, [{ title: 'Other fresh witness' }], otherSlug).catch(() => undefined);
          await drain(engine);
        } finally {
          installFaultHook(undefined);
        }
        const otherWitness = (await atomsFor(engine, otherSlug)).find(a => a.slug.includes('other-fresh-witness'))!;
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw("UPDATE pages SET deleted_at=now() WHERE source_id='default' AND slug=$1", [otherWitness.slug]);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
        await putNote(ctx, body('third-v1'), thirdSlug);
        const res4 = await extract(engine, [{ title: 'Third page unaffected' }], thirdSlug);
        expect(res4.status).toBe('ok');
        expect((await atomsFor(engine, thirdSlug)).some(a => a.live)).toBe(true);
        // Old atom of otherSlug stayed live because its witness was gone.
        expect((await atomsFor(engine, otherSlug)).find(a => a.slug.includes('other-page-rule'))?.live).toBe(true);
      }, { databaseUrl });
    }, 240_000);

    test('A2b: withdrawn fact removed >5 edits ago still retires substring quote via history; pre-atom withdrawal never retires newer atom', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        // Part 1: partial substring quote (does NOT hash directly to the full claim) retired via page_versions after 6 edits.
        const claim = 'Acme-example withdrew this full claim with extra context canary10922';
        const subQuote = 'withdrew this full claim';
        await putNote(ctx, body('withdrawn-removed') + '\n' + renderFactsTable([fact(1, claim)]));
        expect((await extract(engine, [{ title: 'Fact-backed atom', source_quote: subQuote }])).status).toBe('ok');
        const before = await atomsFor(engine);
        expect(before.length).toBe(1);
        expect(before[0]!.live).toBe(true);

        await engine.executeRaw(
          "INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES('default','world',$1,gbrain_fact_fingerprint($2))",
          [NOTE, claim],
        );
        for (let edit = 1; edit <= 6; edit++) await putNote(ctx, body(`withdrawn-removed-edit-${edit}`));
        expect((await extract(engine, [])).status).toBe('ok');

        const after = await atomsFor(engine);
        expect(after[0]!.live).toBe(false);
        expect(after[0]!.retired_by).toBe('extract-atoms');

        // Part 2: per-atom cutoff when no tombstoned scan exists: Atom A (Jan 1), B's claim withdrawn Jan 2,
        // Atom B (Jan 3), A's claim withdrawn Jan 4 -> ONLY A retires, B MUST stay live!
        const cutoffNote = 'notes/acme-example-per-atom-cutoff';
        const claimA = 'Acme-example claim alpha cutoff10922';
        const claimB = 'Acme-example claim beta cutoff10922';
        await putNote(ctx, body('cutoff-init'));
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.putPage(cutoffNote, {
            type: 'note', title: 'Cutoff Note', compiled_truth: 'Plain body after edits.', timeline: '', frontmatter: { visibility: 'world' },
          }, { sourceId: 'default' });
          const [noteRow] = await engine.executeRaw<{ id: number; knowledge_revision: string; content_hash: string }>(
            "SELECT id, knowledge_revision::text, content_hash FROM pages WHERE source_id='default' AND slug=$1", [cutoffNote],
          );
          const [srcRow] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text FROM sources WHERE id='default'");
          await engine.putPage('atoms/cutoff-a', {
            type: 'atom', title: 'Atom A', compiled_truth: 'A.', timeline: '',
            frontmatter: { source_slug: cutoffNote, managed_extraction: 'true', source_quote_verified: 'true', source_quote: claimA },
          }, { sourceId: 'default' });
          await engine.putPage('atoms/cutoff-b', {
            type: 'atom', title: 'Atom B', compiled_truth: 'B.', timeline: '',
            frontmatter: { source_slug: cutoffNote, managed_extraction: 'true', source_quote_verified: 'true', source_quote: claimB },
          }, { sourceId: 'default' });
          await engine.executeRaw("UPDATE pages SET updated_at='2026-01-01T00:00:00Z'::timestamptz WHERE source_id='default' AND slug='atoms/cutoff-a'");
          await engine.executeRaw("UPDATE pages SET updated_at='2026-01-03T00:00:00Z'::timestamptz WHERE source_id='default' AND slug='atoms/cutoff-b'");
          await engine.executeRaw(
            "INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, withdrawn_at) VALUES('default','world',$1,gbrain_fact_fingerprint($2),'2026-01-02T00:00:00Z'::timestamptz)",
            [cutoffNote, claimB],
          );
          await engine.executeRaw(
            "INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, withdrawn_at) VALUES('default','world',$1,gbrain_fact_fingerprint($2),'2026-01-04T00:00:00Z'::timestamptz)",
            [cutoffNote, claimA],
          );
          const { withdrawnQuoteAtoms } = await import('../../src/core/cycle/extract-atoms-page-state.ts');
          const retiredSlugs = await withdrawnQuoteAtoms(
            engine,
            'default',
            {
              slug: cutoffNote,
              content: 'Plain body after edits.',
              contentHash: noteRow!.content_hash,
              identity: { pageId: Number(noteRow!.id), sourceIncarnation: srcRow!.incarnation, revision: noteRow!.knowledge_revision },
            },
            'Plain body after edits.',
            true,
          );
          expect(retiredSlugs).toEqual(['atoms/cutoff-a']);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
      }, { databaseUrl });
    }, 240_000);

    test('A3b: private rename still retires old world atoms even if new publish throws; non-private rename refuses if new witness is deleted', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        // Part 1: Private rename must retire old world atoms BEFORE publish (fail-closed privacy, GST-4061).
        const privOld = 'notes/acme-example-priv-old';
        const privNew = 'notes/acme-example-priv-new';
        await putNote(ctx, body('priv-rename'), privOld);
        expect((await extract(engine, [{ title: 'Old world priv rule' }], privOld)).status).toBe('ok');
        expect((await atomsFor(engine, privOld)).every(a => a.live)).toBe(true);

        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw(
            `UPDATE pages SET slug=$1, frontmatter=jsonb_set(COALESCE(frontmatter,'{}'::jsonb),'{visibility}','"private"'::jsonb) WHERE source_id='default' AND slug=$2`,
            [privNew, privOld],
          );
          await engine.executeRaw(
            "INSERT INTO slug_rename_history(source_id, old_slug, new_slug) VALUES('default', $1, $2)",
            [privOld, privNew],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        let faultedPrivate = false;
        installFaultHook(async (point, detail) => {
          if (faultedPrivate || point !== 'consumer:preparing' || !detail.writeId) return;
          const [row] = await engine.executeRaw<{ slug: string; kind: string | null }>(
            "SELECT slug, intent->>'kind' AS kind FROM persistence_requests WHERE id=$1::uuid",
            [detail.writeId],
          );
          if (row?.kind !== 'managed_atom_page' || !row.slug.includes('new-priv-rule')) return;
          faultedPrivate = true;
          throw new OperationError('revision_conflict', 'Simulated private publish failure', 'Retry.');
        });
        try {
          await extract(engine, [{ title: 'New priv rule' }], privNew).catch(() => undefined);
          await drain(engine);
        } finally {
          installFaultHook(undefined);
        }
        expect(faultedPrivate).toBe(true);
        // Old world atoms MUST already be retired even though the new publish threw!
        const privOldAfter = await atomsFor(engine, privOld);
        expect(privOldAfter.every(a => !a.live && a.retired_by === 'extract-atoms')).toBe(true);

        // Part 2: Non-private rename refuses old-slug retirement if the new-slug replacement atom was deleted before old-slug delete prepares.
        const worldOld = 'notes/acme-example-world-old';
        const worldNew = 'notes/acme-example-world-new';
        await putNote(ctx, body('world-rename'), worldOld);
        expect((await extract(engine, [{ title: 'Old world keep rule' }], worldOld)).status).toBe('ok');
        const oldWorldSlug = (await atomsFor(engine, worldOld))[0]!.slug;

        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw("UPDATE pages SET slug=$1 WHERE source_id='default' AND slug=$2", [worldNew, worldOld]);
          await engine.executeRaw(
            "INSERT INTO slug_rename_history(source_id, old_slug, new_slug) VALUES('default', $1, $2)",
            [worldOld, worldNew],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        // Intercept just before the old-slug managed_atom_delete prepares and soft-delete the new-slug replacement atom!
        let wipedNewWitness = false;
        installFaultHook(async (point, detail) => {
          if (wipedNewWitness || point !== 'consumer:preparing' || !detail.writeId) return;
          const [row] = await engine.executeRaw<{ slug: string; kind: string | null }>(
            "SELECT slug, intent->>'kind' AS kind FROM persistence_requests WHERE id=$1::uuid",
            [detail.writeId],
          );
          if (row?.kind !== 'managed_atom_delete' || row.slug !== oldWorldSlug) return;
          const newLive = await engine.executeRaw<{ slug: string }>(
            "SELECT slug FROM pages WHERE source_id='default' AND type='atom' AND deleted_at IS NULL AND frontmatter->>'source_slug'=$1",
            [worldNew],
          );
          if (!newLive.length) return;
          wipedNewWitness = true;
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          try {
            await engine.executeRaw("UPDATE pages SET deleted_at=now() WHERE source_id='default' AND slug=$1", [newLive[0]!.slug]);
          } finally {
            await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          }
        });
        try {
          const res = await extract(engine, [{ title: 'New world witness rule' }], worldNew);
          expect(res.status).toBe('ok');
        } finally {
          installFaultHook(undefined);
        }
        expect(wipedNewWitness).toBe(true);
        // Old world atom MUST remain live because the new-slug replacement atom was gone!
        expect((await atomsFor(engine, worldOld)).find(a => a.slug === oldWorldSlug)?.live).toBe(true);
      }, { databaseUrl });
    }, 240_000);

    test('A4b: 3-generation same-hash chain stays replaced=true; cross-origin slug reuse stays replaced=false', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const originA = 'notes/acme-example-chain-a';
        const originB = 'notes/acme-example-chain-b';
        await putNote(ctx, body('chain-a'), originA);
        await putNote(ctx, body('chain-b'), originB);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.putPage('atoms/chain-old', {
            type: 'atom', title: 'Chain Old', compiled_truth: 'Old.', timeline: '',
            frontmatter: { source_slug: originA, source_hash: 'cccccccccccccccc', managed_extraction: 'true', retired_by: 'managed-reextract', retired_at: '2026-11-27T10:00:00Z' },
          }, { sourceId: 'default' });
          await engine.executeRaw("UPDATE pages SET deleted_at='2026-11-27T10:00:00Z'::timestamptz WHERE source_id='default' AND slug='atoms/chain-old'");
          await engine.putPage('atoms/chain-new', {
            type: 'atom', title: 'Chain New', compiled_truth: 'New.', timeline: '',
            frontmatter: { source_slug: originA, source_hash: 'cccccccccccccccc', managed_extraction: 'true' },
          }, { sourceId: 'default' });

          // G2 (superseded) retired chain-old and published chain-new; G3 (live) kept chain-new.
          const [g2] = await engine.executeRaw<{ id: number }>(
            `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash, completeness)
              VALUES ('default', 'atom', $1, 2, 'superseded', 'op-g2', 'h2', '{}'::jsonb) RETURNING id`,
            ['source_slug:' + originA],
          );
          await engine.executeRaw(
            `INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
              VALUES ($1, 'atoms/chain-old', 'id1', 'retired', false), ($1, 'atoms/chain-new', 'id2', 'published', false)`,
            [g2!.id],
          );
          const [g3] = await engine.executeRaw<{ id: number }>(
            `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash, completeness)
              VALUES ('default', 'atom', $1, 3, 'live', 'op-g3', 'h3', '{}'::jsonb) RETURNING id`,
            ['source_slug:' + originA],
          );
          await engine.executeRaw(
            `INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
              VALUES ($1, 'atoms/chain-new', 'id2', 'kept', false)`,
            [g3!.id],
          );

          // 3-gen chain: chain-old MUST be replaced=true, restorable=false while chain-new is settled and live for originA!
          const chainRows = await engine.executeRaw<{ replaced: boolean; restorable: boolean }>(
            `SELECT replaced, restorable FROM (${atomRetirementsSql("p.source_id='default'")}) c WHERE slug='atoms/chain-old'`,
          );
          expect(chainRows).toEqual([{ replaced: true, restorable: false }]);

          // An unsettled pending overwrite (pending=true) MUST NOT mark chain-old as replaced!
          await engine.executeRaw("UPDATE derived_generation_items SET pending=true WHERE generation_id=$1 AND item_key='atoms/chain-new'", [g3!.id]);
          const pendingRows = await engine.executeRaw<{ replaced: boolean; restorable: boolean }>(
            `SELECT replaced, restorable FROM (${atomRetirementsSql("p.source_id='default'")}) c WHERE slug='atoms/chain-old'`,
          );
          expect(pendingRows).toEqual([{ replaced: false, restorable: true }]);
          await engine.executeRaw("UPDATE derived_generation_items SET pending=false WHERE generation_id=$1 AND item_key='atoms/chain-new'", [g3!.id]);

          // Now reassign atoms/chain-new's source_slug to originB (cross-origin slug reuse!):
          // chain-old MUST become replaced=false, restorable=true because originA has no live replacement!
          await engine.executeRaw(
            "UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{source_slug}',to_jsonb($1::text)) WHERE source_id='default' AND slug='atoms/chain-new'",
            [originB],
          );
          const reusedRows = await engine.executeRaw<{ replaced: boolean; restorable: boolean }>(
            `SELECT replaced, restorable FROM (${atomRetirementsSql("p.source_id='default'")}) c WHERE slug='atoms/chain-old'`,
          );
          expect(reusedRows).toEqual([{ replaced: false, restorable: true }]);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
      }, { databaseUrl });
    }, 240_000);

    test('A5: transcript replacement readiness verifies source_path matches the transcript origin', async () => {
      await managedBrain(async ({ engine }) => {
        const { writeFileSync, mkdtempSync, rmSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const tDir = mkdtempSync(join(tmpdir(), 'gbrain-h6-transcript-'));
        try {
        const tFile = join(tDir, '2026-12-02-standup.txt');
        const tContent1 = 'Speaker A: Always keep transcript replacement atoms bound to source_path v1.';
        writeFileSync(tFile, tContent1);
        const tHash1 = (await import('node:crypto')).createHash('sha256').update(tContent1).digest('hex');

        const runTranscript = (content: string, contentHash: string, atoms: Array<{ title: string; body?: string }>) =>
          runPhaseExtractAtoms(engine, {
            sourceId: 'default',
            _pages: [],
            _transcripts: [{ filePath: tFile, content, contentHash, root: { path: tDir, label: 'corpus' } }],
            _chat: stubChat(atoms).chat,
          });

        expect((await runTranscript(tContent1, tHash1, [{ title: 'Transcript baseline rule' }])).status).toBe('ok');
        const g1 = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id='default' AND type='atom' AND deleted_at IS NULL AND frontmatter->>'source_path'=$1",
          [tFile],
        );
        expect(g1.length).toBe(1);
        const oldSlug = g1[0]!.slug;

        // Update transcript and stop before the retire member runs.
        const tContent2 = 'Speaker A: Updated transcript content v2 for source_path verification.';
        writeFileSync(tFile, tContent2);
        const tHash2 = (await import('node:crypto')).createHash('sha256').update(tContent2).digest('hex');
        installFaultHook(async point => {
          if (point === 'generation:member') throw new OperationError('revision_conflict', 'Stop before transcript retire', 'Retry.');
        });
        try {
          await runTranscript(tContent2, tHash2, [{ title: 'Transcript replacement rule' }]).catch(() => undefined);
          await drain(engine);
        } finally {
          installFaultHook(undefined);
        }
        const newLive = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id='default' AND type='atom' AND deleted_at IS NULL AND frontmatter->>'source_path'=$1 AND slug<>$2",
          [tFile, oldSlug],
        );
        expect(newLive.length).toBe(1);

        // Reassign the replacement atom's source_path to a DIFFERENT transcript before resuming pending retire!
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw(
            "UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{source_path}',to_jsonb($1::text)) WHERE source_id='default' AND slug=$2",
            ['/other/unrelated-transcript.txt', newLive[0]!.slug],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        // Resuming pending members MUST refuse to retire oldSlug because the replacement atom no longer matches tFile!
        await runPhaseExtractAtoms(engine, { sourceId: 'default', _pages: [], _transcripts: [], _chat: stubChat([]).chat });
        const stillLive = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id='default' AND slug=$1 AND deleted_at IS NULL",
          [oldSlug],
        );
        expect(stillLive.length).toBe(1);
        } finally {
          rmSync(tDir, { recursive: true, force: true });
        }
      }, { databaseUrl });
    }, 240_000);

    test('B2 (#10968): set-based atomRetirementsSql avoids SubPlans and quadratic pre-ANALYZE joins with mixed verdicts at scale', async () => {
      await managedBrain(async ({ engine }) => {
        // Seed 100 origins with mixed verdicts so scale tests catch both false-restorable and false-replaced:
        //   1..60:   120 same-hash retired atoms replaced via live successor generation (600 live atoms)
        //   61..75:   30 retired atoms replaced by differing live hash (150 live atoms)
        //   76..90:   15 restorable retired atoms (no live atoms)
        //   91..100:  10 older-generation + 10 latest restorable retired atoms (no live atoms)
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter)
            SELECT 'default', 'notes/scale-origin-' || i, 'Scale Origin ' || i, 'note', 'body', '{}'::jsonb
            FROM generate_series(1, 100) i
          `);
          // 600 live atoms for origins 1..60 (same hash as retired -> requires ledger_replaced)
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter)
            SELECT 'default', 'atoms/scale-live-' || i, 'Live ' || i, 'atom', 'body',
              jsonb_build_object(
                'source_slug', 'notes/scale-origin-' || (((i - 1) % 60) + 1),
                'source_hash', 'same-hash-' || (((i - 1) % 60) + 1)
              )
            FROM generate_series(1, 600) i
          `);
          // 150 live atoms for origins 61..75 (differing hash -> hash_replaced)
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter)
            SELECT 'default', 'atoms/scale-hash-live-' || i, 'HashLive ' || i, 'atom', 'body',
              jsonb_build_object(
                'source_slug', 'notes/scale-origin-' || (60 + ((i - 1) % 15) + 1),
                'source_hash', 'new-hash-' || (60 + ((i - 1) % 15) + 1)
              )
            FROM generate_series(1, 150) i
          `);
          // 120 ledger-replaced retired atoms (origins 1..60, same hash)
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at)
            SELECT 'default', 'atoms/scale-retired-' || i, 'Retired ' || i, 'atom', 'body',
              jsonb_build_object(
                'source_slug', 'notes/scale-origin-' || (((i - 1) % 60) + 1),
                'source_hash', 'same-hash-' || (((i - 1) % 60) + 1),
                'retired_by', 'managed-reextract',
                'retired_at', '2026-12-01T00:00:00Z'
              ),
              now() - interval '1 day'
            FROM generate_series(1, 120) i
          `);
          // 30 hash-replaced retired atoms (origins 61..75, old hash)
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at)
            SELECT 'default', 'atoms/scale-hash-retired-' || i, 'HashRetired ' || i, 'atom', 'body',
              jsonb_build_object(
                'source_slug', 'notes/scale-origin-' || (60 + ((i - 1) % 15) + 1),
                'source_hash', 'old-hash-' || (60 + ((i - 1) % 15) + 1),
                'retired_by', 'managed-reextract',
                'retired_at', '2026-12-01T00:00:00Z'
              ),
              now() - interval '1 day'
            FROM generate_series(1, 30) i
          `);
          // 15 restorable retired atoms (origins 76..90, no live atoms)
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at)
            SELECT 'default', 'atoms/scale-restorable-' || i, 'Restorable ' || i, 'atom', 'body',
              jsonb_build_object(
                'source_slug', 'notes/scale-origin-' || (75 + i),
                'source_hash', 'rest-hash-' || i,
                'retired_by', 'managed-reextract',
                'retired_at', '2026-12-01T00:00:00Z'
              ),
              now() - interval '1 day'
            FROM generate_series(1, 15) i
          `);
          // 10 older-generation + 10 latest restorable retired atoms (origins 91..100)
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at)
            SELECT 'default', 'atoms/scale-older-' || i, 'Older ' || i, 'atom', 'body',
              jsonb_build_object(
                'source_slug', 'notes/scale-origin-' || (90 + i),
                'source_hash', 'older-hash-' || i,
                'retired_by', 'managed-reextract',
                'retired_at', '2026-11-01T00:00:00Z'
              ),
              now() - interval '2 days'
            FROM generate_series(1, 10) i
          `);
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at)
            SELECT 'default', 'atoms/scale-latest-' || i, 'Latest ' || i, 'atom', 'body',
              jsonb_build_object(
                'source_slug', 'notes/scale-origin-' || (90 + i),
                'source_hash', 'latest-hash-' || i,
                'retired_by', 'managed-reextract',
                'retired_at', '2026-12-01T00:00:00Z'
              ),
              now() - interval '1 day'
            FROM generate_series(1, 10) i
          `);
          // Superseded gen 1 + live gen 2 for origins 1..60
          await engine.executeRaw(`
            INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash)
            SELECT 'default', 'atom', 'notes/scale-origin-' || i, 1, 'superseded', 'op-s1-' || i, 'hs1-' || i
            FROM generate_series(1, 60) i
          `);
          await engine.executeRaw(`
            INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash)
            SELECT 'default', 'atom', 'notes/scale-origin-' || i, 2, 'live', 'op-s2-' || i, 'hs2-' || i
            FROM generate_series(1, 60) i
          `);
          await engine.executeRaw(`
            INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
            SELECT g.id, 'atoms/scale-retired-' || i, 'ih-r-' || i, 'retired', false
            FROM generate_series(1, 120) i
            JOIN derived_generations g ON g.source_id='default' AND g.kind='atom'
              AND g.owner_key='notes/scale-origin-' || (((i - 1) % 60) + 1) AND g.generation=2
          `);
          await engine.executeRaw(`
            INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
            SELECT g.id, 'atoms/scale-old-' || i, 'ih-o-' || i, 'retired', false
            FROM generate_series(1, 600) i
            JOIN derived_generations g ON g.source_id='default' AND g.kind='atom'
              AND g.owner_key='notes/scale-origin-' || (((i - 1) % 60) + 1) AND g.generation=1
          `);
          await engine.executeRaw(`
            INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
            SELECT g.id, 'atoms/scale-live-' || i, 'ih-l-' || i, 'published', false
            FROM generate_series(1, 600) i
            JOIN derived_generations g ON g.source_id='default' AND g.kind='atom'
              AND g.owner_key='notes/scale-origin-' || (((i - 1) % 60) + 1) AND g.generation=2
          `);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        // Check EXPLAIN (ANALYZE, FORMAT JSON) BEFORE ANALYZE to catch stale-stats quadratic loops (#10968).
        const walkPlan = (node: unknown, stats: { subPlans: string[]; anyArrayFilters: string[]; maxLoops: number; maxJoinRemoved: number }) => {
          if (!node || typeof node !== 'object') return;
          const rec = node as Record<string, unknown>;
          if (typeof rec['Subplan Name'] === 'string' && rec['Subplan Name'].startsWith('SubPlan')) {
            stats.subPlans.push(rec['Subplan Name']);
          }
          if (typeof rec.Filter === 'string' && /ANY\s*\(\s*(?:\$(?:[2-9]|[1-9]\d+)|\(InitPlan\b)/.test(rec.Filter)) {
            stats.anyArrayFilters.push(rec.Filter);
          }
          if (typeof rec['Actual Loops'] === 'number') {
            stats.maxLoops = Math.max(stats.maxLoops, rec['Actual Loops']);
          }
          if (typeof rec['Rows Removed by Join Filter'] === 'number') {
            stats.maxJoinRemoved = Math.max(stats.maxJoinRemoved, rec['Rows Removed by Join Filter']);
          }
          if (Array.isArray(rec.Plans)) {
            for (const child of rec.Plans) walkPlan(child, stats);
          }
        };
        const generatedSql = atomRetirementsSql('p.source_id=ANY($1::text[])');
        expect(generatedSql).not.toMatch(/=\s*ANY\s*\(\s*ARRAY\s*\(\s*SELECT\b/i);
        const keptSql = `
          SELECT count(*) FILTER (WHERE NOT origin_live)::int AS origin_gone,
                 count(*) FILTER (WHERE origin_live AND replaced)::int AS replaced,
                 count(*) FILTER (WHERE origin_live AND NOT replaced AND NOT latest)::int AS older_generation
            FROM (${generatedSql}) kept`;

        for (const phase of ['pre-analyze', 'post-analyze'] as const) {
          if (phase === 'post-analyze') await engine.executeRaw('ANALYZE');
          const explained = await engine.executeRaw<{ 'QUERY PLAN': unknown }>('EXPLAIN (ANALYZE, FORMAT JSON) ' + keptSql, [['default']]);
          const planRoot = Array.isArray(explained[0]?.['QUERY PLAN']) ? explained[0]!['QUERY PLAN'][0] : explained[0]?.['QUERY PLAN'];
          const stats = { subPlans: [] as string[], anyArrayFilters: [] as string[], maxLoops: 0, maxJoinRemoved: 0 };
          walkPlan((planRoot as { Plan?: unknown })?.Plan, stats);
          expect(stats.subPlans).toEqual([]);
          expect(stats.anyArrayFilters).toEqual([]);
          // Join-free CTE plan executes every node at most once with zero join-filter rejections.
          expect(stats.maxLoops).toBe(1);
          expect(stats.maxJoinRemoved).toBe(0);
        }

        const preview = await atomsRestoreRepair.plan(engine, { brain_id: 'b', source_ids: ['default'] }, null, { apply: false });
        expect(preview.items.length).toBe(25);
        expect(preview.residuals).toMatchObject({ restorable: 25, origins: 25, origin_gone: 0, replaced: 150, older_generation: 10 });

        const check = await atomRetirementsRestorableCheck(engine, ['default']);
        expect(check.status).toBe('warn');
        expect((check.details as { count: number; origins: number }).count).toBe(25);
        expect((check.details as { count: number; origins: number }).origins).toBe(25);

        const derived = await listRestorableAtomRetirements((sql, params) => engine.executeRaw(sql, params), ['default']);
        expect(derived.length).toBe(1);
        expect(derived[0]!.count).toBe(25);
        expect(derived[0]!.origins).toBe(25);
      }, { databaseUrl });
    }, 120_000);

    test('B3 (#10968): set-based CTE edge cases (empty retired, null-only origin, mixed live hashes, empty hash, multi-source isolation)', async () => {
      await managedBrain(async ({ engine }) => {
        // 0. Empty retired set: all jsonb_object_agg maps coalesce cleanly without error.
        expect(await engine.executeRaw(`SELECT * FROM (${atomRetirementsSql('p.source_id=ANY($1::text[])')}) c`, [['default']])).toEqual([]);
        expect((await atomRetirementsRestorableCheck(engine, ['default'])).status).toBe('ok');
        expect(await listRestorableAtomRetirements((sql, params) => engine.executeRaw(sql, params), ['default'])).toEqual([]);

        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
        await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('source-b', 'source-b', '/tmp/source-b') ON CONFLICT DO NOTHING`);
        // Live origin pages in default and source-b
        await engine.executeRaw(`
          INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter) VALUES
            ('default', 'notes/mixed-origin', 'Mixed', 'note', 'body', '{}'::jsonb),
            ('default', 'notes/empty-hash-origin', 'EmptyHash', 'note', 'body', '{}'::jsonb),
            ('default', 'notes/iso-origin', 'Iso', 'note', 'body', '{}'::jsonb),
            ('source-b', 'notes/iso-origin', 'Iso B', 'note', 'body', '{}'::jsonb)
        `);
        // 1. Null-origin-only retired atom (with a live ledger generation retiring it) — tested alone first so
        //    every origin/live map sees an empty set while retired_slug_set and gen_map are non-empty.
        await engine.executeRaw(`
          INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at)
          VALUES ('default', 'atoms/null-origin', 'Null Origin', 'atom', 'body',
            '{"retired_by":"managed-reextract","retired_at":"2026-12-01T00:00:00Z","source_hash":"h-null"}'::jsonb, now() - interval '1 day')
        `);
        await engine.executeRaw(`
          INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash)
          VALUES ('default', 'atom', 'notes/null-owner', 1, 'live', 'op-null', 'h-null')
        `);
        await engine.executeRaw(`
          INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
          SELECT id, 'atoms/null-origin', 'ih-null', 'retired', false FROM derived_generations WHERE owner_key='notes/null-owner'
        `);
        const nullOnlyRows = await engine.executeRaw<{
          slug: string; origin_live: boolean; replaced: boolean; latest: boolean; restorable: boolean; ledger_generation: number | null;
        }>(`SELECT slug, origin_live, replaced, latest, restorable, ledger_generation FROM (${atomRetirementsSql('p.source_id=ANY($1::text[])')}) c`, [['default']]);
        expect(nullOnlyRows.length).toBe(1);
        expect(nullOnlyRows[0]).toMatchObject({ slug: 'atoms/null-origin', origin_live: false, replaced: false, latest: false, restorable: false });
        expect(nullOnlyRows[0]!.ledger_generation).not.toBeNull();

        // 2. Mixed live hashes: one matches r.hash ('h-same'), one differs ('h-other') -> replaced=true
        await engine.executeRaw(`
          INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at) VALUES
            ('default', 'atoms/mixed-retired', 'Mixed Retired', 'atom', 'body',
              '{"source_slug":"notes/mixed-origin","source_hash":"h-same","retired_by":"managed-reextract","retired_at":"2026-12-01T00:00:00Z"}'::jsonb, now() - interval '1 day'),
            ('default', 'atoms/mixed-live-same', 'Live Same', 'atom', 'body',
              '{"source_slug":"notes/mixed-origin","source_hash":"h-same"}'::jsonb, NULL),
            ('default', 'atoms/mixed-live-other', 'Live Other', 'atom', 'body',
              '{"source_slug":"notes/mixed-origin","source_hash":"h-other"}'::jsonb, NULL)
        `);

        // 3. Empty string source_hash matching empty live hash -> NOT hash-replaced
        await engine.executeRaw(`
          INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at) VALUES
            ('default', 'atoms/empty-retired', 'Empty Retired', 'atom', 'body',
              '{"source_slug":"notes/empty-hash-origin","source_hash":"","retired_by":"managed-reextract","retired_at":"2026-12-01T00:00:00Z"}'::jsonb, now() - interval '1 day'),
            ('default', 'atoms/empty-live', 'Empty Live', 'atom', 'body',
              '{"source_slug":"notes/empty-hash-origin","source_hash":""}'::jsonb, NULL)
        `);

        // 4. Multi-source isolation: live atom in source-b with different hash must NOT mark default retired atom as replaced
        await engine.executeRaw(`
          INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at) VALUES
            ('default', 'atoms/iso-retired', 'Iso Retired', 'atom', 'body',
              '{"source_slug":"notes/iso-origin","source_hash":"h-a","retired_by":"managed-reextract","retired_at":"2026-12-01T00:00:00Z"}'::jsonb, now() - interval '1 day'),
            ('source-b', 'atoms/iso-live-b', 'Iso Live B', 'atom', 'body',
              '{"source_slug":"notes/iso-origin","source_hash":"h-b"}'::jsonb, NULL)
        `);

        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const rows = await engine.executeRaw<{
          slug: string; origin_live: boolean; replaced: boolean; latest: boolean; restorable: boolean; ledger_generation: number | null;
        }>(`SELECT slug, origin_live, replaced, latest, restorable, ledger_generation FROM (${atomRetirementsSql('p.source_id=ANY($1::text[])')}) c ORDER BY slug`, [['default', 'source-b']]);
        const bySlug = Object.fromEntries(rows.map(r => [r.slug, r]));

        expect(bySlug['atoms/null-origin']).toMatchObject({ origin_live: false, replaced: false, latest: false, restorable: false });
        expect(bySlug['atoms/null-origin']!.ledger_generation).not.toBeNull();
        expect(bySlug['atoms/mixed-retired']).toMatchObject({ origin_live: true, replaced: true, latest: true, restorable: false });
        expect(bySlug['atoms/empty-retired']).toMatchObject({ origin_live: true, replaced: false, latest: true, restorable: true });
        expect(bySlug['atoms/iso-retired']).toMatchObject({ origin_live: true, replaced: false, latest: true, restorable: true });
      }, { databaseUrl });
    }, 120_000);

    test('B4 (#10968): single-atom apply recheck parity on non-string source_slug and 64/65 adaptive branch boundary', async () => {
      await managedBrain(async ({ engine }) => {
        const findThresholdBranchLoops = (planRoot: unknown): { small?: number; bulk?: number } => {
          const out: { small?: number; bulk?: number } = {};
          const walk = (n: unknown) => {
            if (!n || typeof n !== 'object') return;
            const rec = n as Record<string, unknown>;
            if (rec['Node Type'] === 'Result' && typeof rec['One-Time Filter'] === 'string' && Array.isArray(rec.Plans)) {
              const otf = rec['One-Time Filter'];
              const outer = (rec.Plans as Array<Record<string, unknown>>).find(c => c['Parent Relationship'] === 'Outer');
              if (outer && typeof outer['Actual Loops'] === 'number') {
                if (otf.includes('<= 64')) out.small = outer['Actual Loops'];
                else if (otf.includes('> 64')) out.bulk = outer['Actual Loops'];
              }
            }
            if (Array.isArray(rec.Plans)) for (const child of rec.Plans) walk(child);
          };
          walk((planRoot as { Plan?: unknown })?.Plan);
          return out;
        };

        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          // (a) Numeric vs string source_slug ('123' vs 123) with same-hash ledger successor:
          //     preview (source_id=ANY) and single-atom apply recheck (atomOriginScopeSql) MUST both classify replaced=true, restorable=false,
          //     and single-atom recheck MUST execute small (indexed) while short-circuiting bulk (loops=0).
          await engine.executeRaw(`INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter) VALUES ('default', '123', 'Origin 123', 'note', 'body', '{}'::jsonb)`);
          const [retNum] = await engine.executeRaw<{ id: number }>(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at)
            VALUES ('default', 'atoms/num-old', 'Num Old', 'atom', 'body',
              '{"source_slug":"123","source_hash":"h-num","retired_by":"managed-reextract","retired_at":"2026-12-01T00:00:00Z"}'::jsonb,
              now() - interval '1 day')
            RETURNING id
          `);
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter)
            VALUES ('default', 'atoms/num-new', 'Num New', 'atom', 'body', '{"source_slug":123,"source_hash":"h-num"}'::jsonb)
          `);
          const [gNum] = await engine.executeRaw<{ id: number }>(`
            INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash)
            VALUES ('default', 'atom', 'source_slug:123', 1, 'live', 'op-num-123', 'ish-num-123')
            RETURNING id
          `);
          await engine.executeRaw(`
            INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
            VALUES ($1, 'atoms/num-old', 'ih1', 'retired', false), ($1, 'atoms/num-new', 'ih2', 'published', false)
          `, [gNum!.id]);

          const previewNum = await engine.executeRaw<{ replaced: boolean; restorable: boolean }>(
            `SELECT replaced, restorable FROM (${atomRetirementsSql('p.source_id=ANY($1::text[])')}) c WHERE c.id=$2::bigint`,
            [['default'], retNum!.id],
          );
          const recheckScope = `p.source_id=ANY($1::text[]) AND ${atomOriginScopeSql('$2::bigint')}`;
          const recheckNum = await engine.executeRaw<{ replaced: boolean; restorable: boolean }>(
            `SELECT replaced, restorable FROM (${atomRetirementsSql(recheckScope)}) c WHERE c.id=$2::bigint`,
            [['default'], retNum!.id],
          );
          expect(previewNum).toEqual([{ replaced: true, restorable: false }]);
          expect(recheckNum).toEqual([{ replaced: true, restorable: false }]);

          const explainedRecheck = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(
            `EXPLAIN (ANALYZE, FORMAT JSON) SELECT replaced, restorable FROM (${atomRetirementsSql(recheckScope)}) c WHERE c.id=$2::bigint`,
            [['default'], retNum!.id],
          );
          const recheckPlan = Array.isArray(explainedRecheck[0]?.['QUERY PLAN']) ? explainedRecheck[0]!['QUERY PLAN'][0] : explainedRecheck[0]?.['QUERY PLAN'];
          const recheckLoops = findThresholdBranchLoops(recheckPlan);
          expect(recheckLoops.small).toBe(1);
          expect(recheckLoops.bulk).toBe(0);

          // (b) Adaptive threshold boundary: 64 retired rows uses small (bulk loops=0); 65 retired rows switches to bulk (small loops=0).
          // Note: atoms/num-old is already 1 retired row, so adding 63 more reaches exactly 64.
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter)
            SELECT 'default', 'notes/b-' || i, 'B' || i, 'note', 'body', '{}'::jsonb FROM generate_series(1, 64) i
          `);
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter)
            SELECT 'default', 'atoms/blive-' || i, 'BL' || i, 'atom', 'body',
              jsonb_build_object('source_slug', 'notes/b-' || i, 'source_hash', 'hb-' || i)
            FROM generate_series(1, 64) i
          `);
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at)
            SELECT 'default', 'atoms/bret-' || i, 'BR' || i, 'atom', 'body',
              jsonb_build_object('source_slug', 'notes/b-' || i, 'source_hash', 'hb-' || i, 'retired_by', 'managed-reextract', 'retired_at', '2026-12-01T00:00:00Z'),
              now() - interval '1 day'
            FROM generate_series(1, 63) i
          `);
          await engine.executeRaw(`
            INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash)
            SELECT 'default', 'atom', 'notes/b-' || i, 1, 'live', 'op-b-' || i, 'ish-b-' || i FROM generate_series(1, 64) i
          `);
          await engine.executeRaw(`
            INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
            SELECT g.id, 'atoms/bret-' || i, 'ih-br-' || i, 'retired', false
            FROM generate_series(1, 64) i
            JOIN derived_generations g ON g.source_id='default' AND g.kind='atom' AND g.owner_key='notes/b-' || i
          `);
          await engine.executeRaw(`
            INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action, pending)
            SELECT g.id, 'atoms/blive-' || i, 'ih-bl-' || i, 'published', false
            FROM generate_series(1, 64) i
            JOIN derived_generations g ON g.source_id='default' AND g.kind='atom' AND g.owner_key='notes/b-' || i
          `);

          const countSql = `SELECT count(*)::int AS total, count(*) FILTER (WHERE replaced)::int AS replaced, count(*) FILTER (WHERE restorable)::int AS restorable FROM (${atomRetirementsSql('p.source_id=ANY($1::text[])')}) c`;
          const [res64] = await engine.executeRaw<{ total: number; replaced: number; restorable: number }>(countSql, [['default']]);
          expect(res64).toEqual({ total: 64, replaced: 64, restorable: 0 });
          const exp64 = await engine.executeRaw<{ 'QUERY PLAN': unknown }>('EXPLAIN (ANALYZE, FORMAT JSON) ' + countSql, [['default']]);
          const plan64 = Array.isArray(exp64[0]?.['QUERY PLAN']) ? exp64[0]!['QUERY PLAN'][0] : exp64[0]?.['QUERY PLAN'];
          const loops64 = findThresholdBranchLoops(plan64);
          expect(loops64.small).toBe(1);
          expect(loops64.bulk).toBe(0);

          // Insert 65th retired atom -> crosses threshold into bulk (small loops=0, bulk loops=1).
          await engine.executeRaw(`
            INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter, deleted_at)
            VALUES ('default', 'atoms/bret-64', 'BR64', 'atom', 'body',
              '{"source_slug":"notes/b-64","source_hash":"hb-64","retired_by":"managed-reextract","retired_at":"2026-12-01T00:00:00Z"}'::jsonb,
              now() - interval '1 day')
          `);
          const [res65] = await engine.executeRaw<{ total: number; replaced: number; restorable: number }>(countSql, [['default']]);
          expect(res65).toEqual({ total: 65, replaced: 65, restorable: 0 });
          const exp65 = await engine.executeRaw<{ 'QUERY PLAN': unknown }>('EXPLAIN (ANALYZE, FORMAT JSON) ' + countSql, [['default']]);
          const plan65 = Array.isArray(exp65[0]?.['QUERY PLAN']) ? exp65[0]!['QUERY PLAN'][0] : exp65[0]?.['QUERY PLAN'];
          const loops65 = findThresholdBranchLoops(plan65);
          expect(loops65.small).toBe(0);
          expect(loops65.bulk).toBe(1);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
      }, { databaseUrl });
    }, 120_000);
  });
}

