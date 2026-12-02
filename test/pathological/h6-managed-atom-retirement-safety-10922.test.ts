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
import { atomRetirementsSql } from '../../src/core/persistence/atom-retirement-hold.ts';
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
              if (prop === 'executeRaw') {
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
  });
}
