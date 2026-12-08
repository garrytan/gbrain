/**
 * The edges of a managed failback that two independent reviews found open (src/core/engine-swap/managed-failback.ts,
 * failback.ts, src/core/engine-sql/managed-failback-sql.ts): a verify that read nothing, unfinished work the drain check
 * missed, page ids that differ between the engines, the order of the relations' foreign keys, a skill request whose
 * worktree changed owner epoch, a plan that changed once the content was copied, a managed brain that reads as unmanaged,
 * a stop in the last check, the identity timestamp in another time zone, row security on the old primary, the switch
 * checked first, and a run stranded after the config moved back.
 *
 * Authoring gate (docs/TESTING.md): (1) protects the old primary from a managed copy that is wrong but reads as done, and
 * the record from a stop it does not name. (2) Each scenario fails on the build before its fix: the copy reports
 * success with a row left behind or keyed to the wrong page, the plan and the run disagree, the copy stops on a
 * foreign key or the request trigger, the plan treats a managed brain as unmanaged, the config stays on the old engine
 * after a failed last check, the identity check refuses a brain that did not change, or a stranded run skips the route
 * and plan checks. (3) test/engine-swap-managed-failback*.test.ts cover the copy, its refusals and its detail; this file
 * covers what they did not reach. (4) Seam: the stand-in Rust engine of test/helpers/managed-failback-world.ts; the row
 * security scenario logs in to Postgres as a role it creates.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { primaryFenced } from '../src/core/engine-swap/fence.ts';
import { readSwapRecord, REAL_FS, type SwapFs } from '../src/core/engine-swap/record.ts';
import { planFailback, runFailback, type FailbackDeps } from '../src/core/engine-swap/failback.ts';
import * as failback from '../src/core/engine-swap/failback.ts';
import { failbackRecordPath, runEngineFailback } from '../src/commands/engine-swap-failback.ts';
import { managedUnavailable, withFailbackWrite } from '../src/core/engine-swap/managed-failback.ts';
import { swapRefusal } from '../src/core/engine-swap/refusals.ts';
import { readBrainIdentityText } from '../src/core/engine-sql/managed-failback-sql.ts';
import { isoTimestamp } from '../src/core/persistence/graduation-digest.ts';
import { readHeldPages } from '../src/core/persistence/held-reads.ts';
import { withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { subprocessProber } from '../src/core/engine-swap/route.ts';
import { readBrainRef } from '../src/core/brain-ref.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { HOST, openFailbackWorld, RUN, type FailbackArm, type FailbackWorld } from './helpers/failback-world.ts';
import { arms, expectManagedEqual, inHome, managedSnapshot, rejection, runPlanned, scenario } from './helpers/managed-failback-checks.ts';
import { execProtocol2, execReplica, insertRequest, prepareManaged, REQ, rustManaged, sqlManagedExport, WT, writeManagedAfterSwap } from './helpers/managed-failback-world.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const configEngine = (w: FailbackWorld): string => (JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')) as { engine: string }).engine;

/** The plan and the run refuse with `reason`, the message names `word`, and nothing reached the primary. */
async function expectRefused(w: FailbackWorld, reason: string, word: string): Promise<void> {
  const before = await managedSnapshot(w.primary);
  const planned = await rejection(inHome(w, () => planFailback(w.deps)));
  expect({ reason: planned.reason, named: planned.message.includes(word) }).toEqual({ reason, named: true });
  const ran = await rejection(inHome(w, () => runFailback(w.deps, 'anyhash')));
  expect({ reason: ran.reason, named: ran.message.includes(word) }).toEqual({ reason, named: true });
  expect(await managedSnapshot(w.primary)).toEqual(before);
  expect(readSwapRecord(w.deps.recordPath)!.failback).toBeUndefined();
  expect(await primaryFenced(w.primary, RUN)).toBe(true);
}

/** A managed world whose rows get `extra` before the fence goes up (both engines writable then). */
function scenarioWith(arm: FailbackArm, name: string, extra: (w: { primary: BrainEngine; rust: BrainEngine }) => Promise<void>,
  body: (w: FailbackWorld) => Promise<void>, over: (w: { primary: BrainEngine; rust: BrainEngine }) => Partial<FailbackDeps> = () => ({})): void {
  test(name, async () => {
    const w = await openFailbackWorld(arm, e => ({ managedExport: sqlManagedExport(e.rust), hostId: HOST, managedSwitchEnv: '1', ...over(e) } as Partial<FailbackDeps>),
      async e => { await prepareManaged(e); await extra(e); });
    try { await body(w); } finally { await w.close(); }
  }, 240_000);
}

const NOTE = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body.`, timeline: '' });

/** A stop after the config moved back to the old engine and before the record says `switched`. */
const stopBeforeSwitched = (st: { armed: boolean }): SwapFs => ({ ...REAL_FS, write: (fd, data) => {
  if (st.armed && typeof data === 'string' && JSON.parse(data).failback?.state === 'switched') { st.armed = false; throw new Error('stopped'); }
  REAL_FS.write(fd, data);
} });

const pageId = async (engine: BrainEngine, slug: string): Promise<string> =>
  (await engine.executeRaw<{ id: string }>(`SELECT id::text AS id FROM pages WHERE slug = $1 AND source_id = 'work-example'`, [slug]))[0]!.id;

for (const arm of arms) {
  describe(`managed failback edges, ${arm.name} primary`, () => {
    scenario(arm, 'E: only the owner plans complete content and a rejected member gains no private read', async w => {
      await withFailbackWrite(w.primary, RUN, ['default'], tx => tx.putPage('notes/owner-only-old', NOTE('Private old page')));
      const original = w.deps.primary.getPage;
      let reads = 0;
      w.deps.primary.getPage = (async (...args: Parameters<typeof original>) => { reads++; return original.apply(w.deps.primary, args); }) as typeof original;
      try {
        const error = await rejection(withCallerAccess({ owner: false, identity: ['member:other-example'], hidePrivate: true }, () => planFailback(w.deps)));
        expect(error.code).toBe('permission_denied');
        expect(reads).toBe(0);
        expect(JSON.stringify(error)).not.toContain('Private old page');
        const plan = await inHome(w, () => planFailback(w.deps));
        expect(plan.managed).toBeDefined();
        expect(plan.pages.removed).toBe(1);
      } finally { w.deps.primary.getPage = original; }
    });
    scenario(arm, 'A: content changed after confirmation cannot become the copied snapshot', async w => {
      const plan = await inHome(w, () => planFailback(w.deps));
      let injected = false;
      w.deps.progress = line => { if (line === 'engine failback: planned') injected = true; };
      // save() is synchronous: inject at the next primary read after the planned record instead.
      const read = w.rust.listAllPageRefs;
      w.rust.listAllPageRefs = (async (...args: Parameters<typeof read>) => {
        if (injected) { await w.rust.putPage('notes/after-confirmation', NOTE('Unconfirmed write')); injected = false; }
        return read.apply(w.rust, args);
      }) as typeof read;
      try {
        expect((await rejection(inHome(w, () => runFailback(w.deps, plan.plan_hash)))).code).toBe('preview_changed');
        expect(configEngine(w)).toBe('rust');
        expect(await primaryFenced(w.primary, RUN)).toBe(true);
      } finally { w.rust.listAllPageRefs = read; }
    });
    scenario(arm, 'A: managed rows changed after confirmation cannot become a new copy baseline', async w => {
      const plan = await inHome(w, () => planFailback(w.deps));
      let inject = false;
      const read = w.deps.managedExport!;
      w.deps.progress = line => { if (line === 'engine failback: planned') inject = true; };
      w.deps.managedExport = async (relation, cursor, limit) => {
        if (inject) { inject = false; await execReplica(w.rust, 'UPDATE persistence_counters SET lifetime_ids = lifetime_ids + 1'); }
        return read(relation, cursor, limit);
      };
      expect((await rejection(inHome(w, () => runFailback(w.deps, plan.plan_hash)))).code).toBe('preview_changed');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    });
    // C1 / N1: the verify must read the primary even when the export holds no row of a relation.
    scenario(arm, 'C1: a relation emptied on the Rust engine after the copy fails the verify', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      w.deps.beforeVerify = () => execReplica(w.rust, 'DELETE FROM sync_wanted_markers');
      const error = await rejection(runPlanned(w));
      expect(error.message).toContain('failback_managed_mismatch');
      expect(error.message).toContain('sync_wanted_markers');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    });

    // C2 / N7: unfinished work the graduation blockers do not list.
    scenario(arm, 'C2: a queued effect on the Rust engine refuses managed_not_drained', async w => {
      await insertRequest(w.rust, REQ(5), 'notes/effect-queued', WT(1));
      await execReplica(w.rust, `INSERT INTO persistence_effects (request_id, kind, data, state, source_id)
        SELECT id, 'git', '{"path": "c.md"}'::jsonb, 'queued', 'work-example' FROM persistence_requests WHERE request_id = $1::uuid`, [REQ(5)]);
      await expectRefused(w, 'failback_unavailable', 'managed_not_drained');
    });
    for (const state of ['queued', 'running', 'failed']) {
      scenario(arm, `C2: a ${state} effect without recovery still refuses managed_not_drained`, async w => {
        await execReplica(w.rust, `UPDATE persistence_effects SET state = $1, recovery = NULL`, [state]);
        await expectRefused(w, 'failback_unavailable', 'managed_not_drained');
      });
    }
    for (const state of ['draining', 'fenced', 'merged', 'syncing', 'recovery_required']) {
      scenario(arm, `C2: a ${state} worktree refresh refuses managed_not_drained`, async w => {
        await execReplica(w.rust, `UPDATE persistence_worktree_refreshes SET state = $1, completed_at = NULL WHERE id = $2::uuid`, [state, WT(8)]);
        await expectRefused(w, 'failback_unavailable', 'managed_not_drained');
      });
    }

    // C3: a sync hold and an import provenance record name a page id; page ids differ between the engines.
    scenario(arm, 'C3: a sync hold and an import provenance record follow their page to its old-primary id', async w => {
      await w.rust.putPage('people/z-private', NOTE('Private'), { sourceId: 'work-example' });
      await w.rust.putPage('notes/a-public', NOTE('Public'), { sourceId: 'work-example' });
      const rustZ = await pageId(w.rust, 'people/z-private');
      const [{ inc }] = await w.rust.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = 'work-example'`) as [{ inc: string }];
      const hold = `work-example:${inc}:people/z-private.md`;
      await execReplica(w.rust, `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('sync-hold', $1, $2::text::jsonb)`,
        [hold, JSON.stringify([{ version: 1, source_id: 'work-example', incarnation: inc, path: 'people/z-private.md', source_path: 'people/z-private.md',
          slug: 'people/z-private', page_id: Number(rustZ), code: 'file_drift', message: 'held' }])]);
      const provenance = `work-example:${inc}:${rustZ}`;
      await execReplica(w.rust, `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('sync-import-provenance', $1, $2::text::jsonb)`,
        [provenance, JSON.stringify([{ source_id: 'work-example', incarnation: inc, page_id: Number(rustZ), origin: 'disk', raw_sha256: 'ab'.repeat(32) }])]);
      await execReplica(w.rust, `INSERT INTO op_checkpoint_paths (op, fingerprint, path) VALUES ('sync-import-provenance', $1, 'people/z-private.md')`, [provenance]);
      await rustManaged(w.rust);
      expect((await runPlanned(w)).failback!.state).toBe('succeeded');
      const primaryZ = await pageId(w.primary, 'people/z-private');
      expect(primaryZ).not.toBe(rustZ);
      const primaryPublic = await pageId(w.primary, 'notes/a-public');
      expect(primaryPublic).toBe(rustZ);
      const visibleHolds = await readHeldPages(w.primary, [Number(primaryPublic), Number(primaryZ)]);
      expect(visibleHolds.has(Number(primaryPublic))).toBe(false);
      expect(visibleHolds.get(Number(primaryZ))?.record.path).toBe('people/z-private.md');
      const holds = await w.primary.executeRaw<{ page_id: string }>(`SELECT completed_keys->0->>'page_id' AS page_id FROM op_checkpoints WHERE op = 'sync-hold' AND fingerprint = $1`, [hold]);
      expect(holds.map(h => h.page_id)).toEqual([primaryZ]);
      const records = await w.primary.executeRaw<{ fingerprint: string; page_id: string }>(
        `SELECT fingerprint, completed_keys->0->>'page_id' AS page_id FROM op_checkpoints WHERE op = 'sync-import-provenance' ORDER BY fingerprint`);
      expect(records.map(r => [r.fingerprint, r.page_id])).toEqual([[`work-example:${inc}:${primaryZ}`, primaryZ]]);
      const paths = await w.primary.executeRaw<{ fingerprint: string }>(`SELECT fingerprint FROM op_checkpoint_paths WHERE op = 'sync-import-provenance'`);
      expect(paths.map(p => p.fingerprint)).toEqual([`work-example:${inc}:${primaryZ}`]);
    });

    // C11 / N9: both additional source-bearing relations must be checked, within the export cap.
    for (const relation of ['persistence_effects', 'persistence_topology_changes']) {
      scenario(arm, `C11: a changed source incarnation in ${relation} refuses before copying`, async w => {
        await execReplica(w.rust, `UPDATE ${relation} SET source_incarnation = gen_random_uuid()`);
        await expectRefused(w, 'failback_unavailable', 'managed_source_identity');
      });
    }
    scenario(arm, 'C11: source validation stops at the cap instead of reading the whole export', async w => {
      const original = w.deps.managedExport!;
      let requests = 0;
      w.deps.managedMaxRows = 2;
      w.deps.managedPageSize = 1;
      w.deps.managedExport = async (relation, after, limit) => {
        if (relation !== 'persistence_requests') return original(relation, after, limit);
        requests++;
        if (requests > 4) throw new Error('source validation read beyond the bounded reproduction');
        return { rows: [{ source_id: 'work-example', source_incarnation: (await w.rust.readSourceMembership('work-example'))!.incarnation }], next: String(requests) };
      };
      const error = await rejection(inHome(w, () => planFailback(w.deps)));
      expect(error.message).toContain('managed_unbounded');
      expect(requests).toBe(3);
    });

    scenario(arm, 'N11: missing host identity refuses before a store call can parse a UUID', async w => {
      const error = await rejection(inHome(w, () => planFailback({ ...w.deps, hostId: undefined })));
      expect(error.message).toContain('managed_not_drained');
      expect(error.message).toContain('no host id');
    });
    scenario(arm, 'N11: a nullable primary cutoff accepts the stable cutoff exported by Rust', async w => {
      await withFailbackWrite(w.primary, RUN, ['work-example'], tx => tx.executeRaw('UPDATE persistence_brain SET writer_version_cutoff = NULL'));
      const plan = await inHome(w, () => planFailback(w.deps));
      expect(plan.managed!.export_digest).toHaveLength(16);
    });
    scenario(arm, 'N11: malformed quoted Postgres arrays refuse without a parser loop', async w => {
      const read = w.deps.managedExport!;
      w.deps.managedExport = async (relation, cursor, limit) => {
        const page = await read(relation, cursor, limit);
        return relation === 'persistence_worktrees'
          ? { ...page, rows: page.rows.map(row => ({ ...row, source_scope: '{"unterminated}' })) } : page;
      };
      expect((await rejection(inHome(w, () => planFailback(w.deps)))).message).toContain('managed_export_unserved');
    });
    scenario(arm, 'N11: a changed managed relation during its second copy pass records failback_mismatch', async w => {
      const plan = await inHome(w, () => planFailback(w.deps));
      const read = w.deps.managedExport!;
      let copying = false;
      let passes = 0;
      w.deps.progress = text => { if (text.includes('managed persistence_worktrees copied')) copying = true; };
      w.deps.managedExport = async (relation, cursor, limit) => {
        const page = await read(relation, cursor, limit);
        if (copying && relation === 'persistence_counters' && !cursor && ++passes === 1) {
          return { ...page, rows: page.rows.map(row => ({ ...row, lifetime_ids: String(Number(row.lifetime_ids) + 1) })) };
        }
        return page;
      };
      const error = await rejection(inHome(w, () => runFailback(w.deps, plan.plan_hash)));
      expect(error.reason).toBe('failback_mismatch');
      expect(readSwapRecord(w.deps.recordPath)!.failback!.error!.reason).toBe('failback_mismatch');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    });
    scenario(arm, 'C12: composite checkpoint keys containing the old separator remain distinct and delete cleanly', async w => {
      for (const [op, fingerprint] of [['part\u0001two', 'three'], ['part', 'two\u0001three']]) {
        await withGraduationRun(w.primary, RUN, tx => tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, '[]'::jsonb)`, [op, fingerprint]));
      }
      await rustManaged(w.rust);
      expect((await runPlanned(w)).failback!.state).toBe('succeeded');
      await expectManagedEqual(w.primary, w.rust);
    });

    // C4: a request deferred by a refresh the Rust engine finished after the swap.
    scenario(arm, 'C4: a request that names a refresh is copied after the refresh', async w => {
      await execReplica(w.rust, `INSERT INTO persistence_worktree_refreshes (id, worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref, completed_at)
        VALUES ($1::uuid, $2::uuid, ARRAY['work-example'], $1::uuid, 1, 1, 'completed', 'cccc', 'dddd', 'origin/main', now())`, [WT(11), WT(1)]);
      await insertRequest(w.rust, REQ(6), 'notes/deferred', WT(1));
      await execReplica(w.rust, 'UPDATE persistence_requests SET deferred_refresh_id = $1::uuid WHERE request_id = $2::uuid', [WT(11), REQ(6)]);
      await rustManaged(w.rust);
      expect((await runPlanned(w)).failback!.state).toBe('succeeded');
      await expectManagedEqual(w.primary, w.rust);
    });
    scenario(arm, 'C4: extra requests are deleted before their referenced refresh', async w => {
      await withFailbackWrite(w.primary, RUN, ['work-example'], tx => tx.executeRaw(
        'UPDATE persistence_requests SET deferred_refresh_id = $1::uuid WHERE request_id = $2::uuid', [WT(8), REQ(1)]));
      await execReplica(w.rust, 'DELETE FROM persistence_effects WHERE request_id = (SELECT id FROM persistence_requests WHERE request_id = $1::uuid)', [REQ(1)]);
      await execReplica(w.rust, 'DELETE FROM persistence_requests WHERE request_id = $1::uuid', [REQ(1)]);
      await execReplica(w.rust, 'DELETE FROM persistence_worktree_refreshes WHERE id = $1::uuid', [WT(8)]);
      await rustManaged(w.rust);
      expect((await runPlanned(w)).failback!.state).toBe('succeeded');
      await expectManagedEqual(w.primary, w.rust);
    });

    // C5: a skill request carried back while its worktree's owner epoch changed on the Rust engine.
    scenarioWith(arm, 'C5: a skill request is copied when its worktree changed owner epoch on the Rust engine', async e => {
      for (const engine of [e.primary, e.rust]) {
        await execReplica(engine, 'UPDATE persistence_brain SET writer_protocol_floor = 2, skill_bundles_enabled = true WHERE singleton = 1');
        await execReplica(engine, `INSERT INTO persistence_writer_protocols (worktree_id, host_id, owner_epoch, protocol_version)
          SELECT id, owner_host_id, owner_epoch, 2 FROM persistence_worktrees WHERE id = $1::uuid`, [WT(1)]);
      }
    }, async w => {
      await execReplica(w.rust, `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest,
          authority, intent_bytes, terminal_reservation, intent, worktree_id, state, outcome, completed_at, target_kind, protocol_version)
        VALUES ('local_cli', 'managed-failback', $1::uuid, 'put_skill', 'work-example', (SELECT incarnation FROM sources WHERE id = 'work-example'), 'skills/example', $1::text,
          '{}'::jsonb, 0, 0, '{"n": 1}'::jsonb, $2::uuid, 'committed', '{"ok": true}'::jsonb, now(), 'skill_bundle', 2)`, [REQ(7), WT(1)]);
      await execReplica(w.rust, 'UPDATE persistence_worktrees SET owner_epoch = owner_epoch + 1 WHERE id = $1::uuid', [WT(1)]);
      await rustManaged(w.rust);
      expect((await runPlanned(w)).failback!.state).toBe('succeeded');
      const rows = await w.primary.executeRaw<{ same: boolean }>(`SELECT p.owner_epoch = w.owner_epoch AS same FROM persistence_writer_protocols p
        JOIN persistence_worktrees w ON w.id = p.worktree_id AND w.owner_host_id = p.host_id WHERE w.id = $1::uuid`, [WT(1)]);
      expect(rows.map(r => r.same)).toEqual([true]);
    });

    scenarioWith(arm, 'C5: a skill request survives a worktree that later starts draining', async e => {
      for (const engine of [e.primary, e.rust]) {
        await execReplica(engine, 'UPDATE persistence_brain SET writer_protocol_floor = 2, skill_bundles_enabled = true WHERE singleton = 1');
        await execReplica(engine, `INSERT INTO persistence_writer_protocols (worktree_id, host_id, owner_epoch, protocol_version)
          SELECT id, owner_host_id, owner_epoch, 2 FROM persistence_worktrees WHERE id = $1::uuid`, [WT(1)]);
      }
    }, async w => {
      await execReplica(w.rust, `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest,
          authority, intent_bytes, terminal_reservation, intent, worktree_id, state, outcome, completed_at, target_kind, protocol_version)
        VALUES ('local_cli', 'managed-failback', $1::uuid, 'put_skill', 'work-example', (SELECT incarnation FROM sources WHERE id = 'work-example'), 'skills/example', $1::text,
          '{}'::jsonb, 0, 0, '{"n": 1}'::jsonb, $2::uuid, 'committed', '{"ok": true}'::jsonb, now(), 'skill_bundle', 2)`, [REQ(7), WT(1)]);
      for (const [offset, state] of ['failed', 'conflict', 'cancelled'].entries()) {
        await execReplica(w.rust, `INSERT INTO persistence_requests
          (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority,
           intent_bytes, terminal_reservation, intent, worktree_id, state, target_kind, protocol_version)
          SELECT principal_kind, principal_id, $1::uuid, operation, source_id, source_incarnation, slug, digest, authority,
            intent_bytes, terminal_reservation, intent, worktree_id, $2, target_kind, protocol_version
          FROM persistence_requests WHERE request_id = $3::uuid`, [REQ(20 + offset), state, REQ(7)]);
      }
      await execReplica(w.rust, `UPDATE persistence_worktrees SET state = 'draining' WHERE id = $1::uuid`, [WT(1)]);
      await rustManaged(w.rust);
      expect((await runPlanned(w)).failback!.state).toBe('succeeded');
      await expectManagedEqual(w.primary, w.rust);
    });

    scenario(arm, 'C5: new and running skill work on a draining worktree still refuses', async w => {
      await execReplica(w.rust, `UPDATE persistence_brain SET writer_protocol_floor = 2, skill_bundles_enabled = true WHERE singleton = 1`);
      await execReplica(w.rust, `INSERT INTO persistence_writer_protocols (worktree_id, host_id, owner_epoch, protocol_version)
        SELECT id, owner_host_id, owner_epoch, 2 FROM persistence_worktrees WHERE id = $1::uuid`, [WT(1)]);
      const insert = (tx: BrainEngine, state: string, id: string) => tx.executeRaw(`INSERT INTO persistence_requests
        (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority,
         intent_bytes, terminal_reservation, intent, worktree_id, state, target_kind, protocol_version)
        VALUES ('local_cli', 'managed-failback', $1::uuid, 'put_skill', 'work-example',
          (SELECT incarnation FROM sources WHERE id = 'work-example'), 'skills/example', 'd', '{}'::jsonb,
          0, 0, '{}'::jsonb, $2::uuid, $3, 'skill_bundle', 2)`, [id, WT(1), state]);
      await w.rust.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('gbrain.persistence_protocol','2',true)`);
        await insert(tx, 'queued', REQ(8));
      });
      await execReplica(w.rust, `UPDATE persistence_worktrees SET state = 'draining' WHERE id = $1::uuid`, [WT(1)]);
      for (const state of ['queued', 'running']) {
        await expect(w.rust.transaction(async tx => {
          await tx.executeRaw(`SELECT set_config('gbrain.persistence_protocol','2',true)`);
          await insert(tx, state, REQ(9));
        })).rejects.toThrow('canonical owner capability');
      }
      await expect(w.rust.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('gbrain.persistence_protocol','2',true)`);
        await tx.executeRaw(`UPDATE persistence_requests SET state = 'running' WHERE request_id = $1::uuid`, [REQ(8)]);
      })).rejects.toThrow('canonical owner capability');
    });

    // C6 / N5: the plan counts and digests what the run writes, whatever the old primary holds before the copy.
    scenario(arm, 'C6: a request naming a page made on the Rust engine: the plan and the run both keep its page id', async w => {
      await writeManagedAfterSwap(w.rust);
      await w.rust.putPage('notes/request-page', NOTE('Request page'), { sourceId: 'work-example' });
      await rustManaged(w.rust);
      await execProtocol2(w.rust, `UPDATE persistence_requests SET slug = 'notes/request-page', page_id = (SELECT id FROM pages WHERE source_id = 'work-example' AND slug = 'notes/request-page') WHERE request_id = $1::uuid`, [REQ(1)]);
      await execProtocol2(w.rust, 'UPDATE persistence_requests SET page_id = 5001 WHERE request_id = $1::uuid', [REQ(2)]);
      const plan = await inHome(w, () => planFailback(w.deps));
      expect(plan.managed!.losses.request_page_id_cleared).toBe(1);
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.managed!.page_ids_cleared).toBe(1);
      const rows = await w.primary.executeRaw<{ page_id: string | null }>('SELECT page_id::text AS page_id FROM persistence_requests WHERE request_id = $1::uuid', [REQ(1)]);
      expect(rows.map(r => r.page_id)).toEqual([await pageId(w.primary, 'notes/request-page')]);
    });
    scenario(arm, 'C6: a request naming a page deleted on the Rust engine: the plan and the run both clear its page id', async w => {
      await w.rust.putPage('notes/request-page', NOTE('Request page'), { sourceId: 'work-example' });
      await withFailbackWrite(w.primary, RUN, ['work-example'], tx => tx.putPage('notes/request-page', NOTE('Request page'), { sourceId: 'work-example' }));
      const requestPage = (await w.rust.getPage('notes/request-page', { sourceId: 'work-example' }))!.id;
      await w.rust.deletePage('notes/request-page', { sourceId: 'work-example' });
      await rustManaged(w.rust);
      await execProtocol2(w.rust, `UPDATE persistence_requests SET slug = 'notes/request-page', page_id = $2 WHERE request_id = $1::uuid`, [REQ(1), requestPage]);
      const plan = await inHome(w, () => planFailback(w.deps));
      expect(plan.managed!.losses.request_page_id_cleared).toBe(1);
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.managed!.page_ids_cleared).toBe(1);
      const rows = await w.primary.executeRaw<{ page_id: string | null }>('SELECT page_id::text AS page_id FROM persistence_requests WHERE request_id = $1::uuid', [REQ(1)]);
      expect(rows.map(r => r.page_id)).toEqual([null]);
    });
    scenario(arm, 'C6: the export digest of the plan does not change once the content was copied', async w => {
      await writeManagedAfterSwap(w.rust);
      await w.rust.putPage('notes/request-page', NOTE('Request page'), { sourceId: 'work-example' });
      await rustManaged(w.rust);
      await execProtocol2(w.rust, `UPDATE persistence_requests SET slug = 'notes/request-page', page_id = (SELECT id FROM pages WHERE source_id = 'work-example' AND slug = 'notes/request-page') WHERE request_id = $1::uuid`, [REQ(1)]);
      const plan = await inHome(w, () => planFailback(w.deps));
      w.deps.progress = line => { if (/^engine failback: managed .* copied$/.test(line)) throw new Error('stopped_after_copy'); };
      await rejection(inHome(w, () => runFailback(w.deps, plan.plan_hash)));
      w.deps.progress = undefined;
      const again = await inHome(w, () => planFailback(w.deps));
      expect(again.managed!.export_digest).toBe(plan.managed!.export_digest);
      expect(again.managed!.losses.request_page_id_cleared).toBe(plan.managed!.losses.request_page_id_cleared);
    });
    scenario(arm, 'C6: the export digest stays stable after only one of two new pages reaches the primary', async w => {
      for (const slug of ['notes/a-partial', 'notes/z-partial']) await w.rust.putPage(slug, NOTE(slug), { sourceId: 'work-example' });
      await rustManaged(w.rust);
      await execProtocol2(w.rust, `UPDATE persistence_requests SET slug = 'notes/a-partial', page_id = (SELECT id FROM pages WHERE source_id = 'work-example' AND slug = 'notes/a-partial') WHERE request_id = $1::uuid`, [REQ(1)]);
      const plan = await inHome(w, () => planFailback(w.deps));
      const put = w.primary.putPage;
      w.primary.putPage = (async function (this: BrainEngine, ...args: Parameters<typeof put>) {
        if (args[0] === 'notes/z-partial') throw new Error('stop_partial_content');
        return put.apply(this, args);
      }) as typeof put;
      try {
        expect((await rejection(inHome(w, () => runFailback(w.deps, plan.plan_hash)))).reason).toBe('failback_unavailable');
      } finally { w.primary.putPage = put; }
      expect(await w.primary.getPage('notes/a-partial', { sourceId: 'work-example' })).not.toBeNull();
      expect(await w.primary.getPage('notes/z-partial', { sourceId: 'work-example' })).toBeNull();
      const again = await inHome(w, () => planFailback(w.deps));
      expect(again.managed!.export_digest).toBe(plan.managed!.export_digest);
      expect(again.managed!.losses).toEqual(plan.managed!.losses);
    });

    // C7: a managed brain whose mode record reads unmanaged on both engines is still managed.
    test('C7: a managed binding on the Rust engine makes the failback managed even when both mode records read unmanaged', async () => {
      const w = await openFailbackWorld(arm, e => ({ managedExport: sqlManagedExport(e.rust), hostId: HOST, managedSwitchEnv: '' } as Partial<FailbackDeps>));
      try {
        await execReplica(w.rust, `INSERT INTO persistence_worktrees (id, owner_host_id, state) VALUES ($1::uuid, $2::uuid, 'active')`, [WT(1), HOST]);
        await execReplica(w.rust, `INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id) SELECT id, incarnation, $1::uuid FROM sources WHERE id = 'default'`, [WT(1)]);
        await execReplica(w.rust, 'UPDATE persistence_brain SET enabled = false, mode_epoch = 3 WHERE singleton = 1');
        const planned = await rejection(inHome(w, () => planFailback(w.deps)));
        expect(planned.reason).toBe('managed_storage');
        const ran = await rejection(inHome(w, () => runFailback(w.deps, 'anyhash')));
        expect(ran.reason).toBe('managed_storage');
        expect(await primaryFenced(w.primary, RUN)).toBe(true);
      } finally { await w.close(); }
    }, 240_000);

    test('C7: paused managed history without current bindings still requires the managed switch', async () => {
      const w = await openFailbackWorld(arm, e => ({ managedExport: sqlManagedExport(e.rust), hostId: HOST, managedSwitchEnv: '' } as Partial<FailbackDeps>));
      try {
        await execReplica(w.rust, 'UPDATE persistence_brain SET enabled = false, mode_epoch = 3 WHERE singleton = 1');
        for (const run of [() => planFailback(w.deps), () => runFailback(w.deps, 'anyhash')]) {
          const error = await rejection(inHome<unknown>(w, run));
          expect(error.reason).toBe('managed_storage');
        }
        expect(readSwapRecord(w.deps.recordPath)!.failback).toBeUndefined();
        expect(await primaryFenced(w.primary, RUN)).toBe(true);
      } finally { await w.close(); }
    }, 240_000);

    // C8 / N6: a stop in the last check, after the config moved back.
    scenario(arm, 'C8: a content read that fails in the last check moves the config back to Rust and records the stop', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const list = w.rust.listAllPageRefs.bind(w.rust);
      w.rust.listAllPageRefs = (async (...args: Parameters<BrainEngine['listAllPageRefs']>) => {
        if (configEngine(w) === arm.previous.engine) throw new Error('late_read_failed: the Rust engine did not list its pages');
        return list(...args);
      }) as BrainEngine['listAllPageRefs'];
      await rejection(runPlanned(w));
      expect(configEngine(w)).toBe('rust');
      const failback = readSwapRecord(w.deps.recordPath)!.failback!;
      expect([failback.state, failback.error?.code]).toEqual(['copied', 'late_read_failed']);
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    });
    scenario(arm, 'C8: a typed managed refusal in the last check is recorded on disk', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const exp = w.deps.managedExport!;
      w.deps.managedExport = async (relation, after, limit) => {
        if (configEngine(w) === arm.previous.engine) throw managedUnavailable('managed_unbounded', `${relation} grew in the last check.`);
        return exp(relation, after, limit);
      };
      await rejection(runPlanned(w));
      expect(configEngine(w)).toBe('rust');
      const failback = readSwapRecord(w.deps.recordPath)!.failback!;
      expect([failback.state, failback.error?.code]).toEqual(['copied', 'managed_unbounded']);
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    });

    // N3: the identity timestamp read in the session's time zone and date style.
    scenario(arm, 'N3: the old primary\'s writer version cutoff reads the same in any session time zone', async w => {
      await withGraduationRun(w.primary, RUN, async tx => {
        await tx.executeRaw("SET LOCAL session_replication_role = 'replica'");
        await tx.executeRaw(`UPDATE persistence_brain SET writer_version_cutoff = '2026-01-02T03:04:05.123456Z'::timestamptz WHERE singleton = 1`);
      });
      const text = await w.primary.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL TimeZone = 'America/Los_Angeles'`);
        await tx.executeRaw(`SET LOCAL DateStyle = 'SQL, DMY'`);
        return readBrainIdentityText(tx);
      });
      expect(isoTimestamp(text.writer_version_cutoff!)).toBe('2026-01-02T03:04:05.123456Z');
    });
    scenario(arm, 'N3: an old primary with no writer version cutoff is not refused for the Rust store\'s cutoff', async w => {
      await withGraduationRun(w.primary, RUN, async tx => {
        await tx.executeRaw("SET LOCAL session_replication_role = 'replica'");
        await tx.executeRaw('UPDATE persistence_brain SET writer_version_cutoff = NULL WHERE singleton = 1');
      });
      await rustManaged(w.rust);
      expect((await runPlanned(w)).failback!.state).toBe('succeeded');
    });

    // N8: the switch is checked before failback reads either engine's content.
    scenario(arm, 'N8: with the switch off, failback refuses managed_storage before it reads the content', async w => {
      w.deps.managedSwitchEnv = '';
      w.rust.listAllPageRefs = (async () => { throw new Error('content_read: the switch is off, failback must not read the content'); }) as BrainEngine['listAllPageRefs'];
      expect((await rejection(inHome(w, () => planFailback(w.deps)))).reason).toBe('managed_storage');
      expect((await rejection(inHome(w, () => runFailback(w.deps, 'anyhash')))).reason).toBe('managed_storage');
    });

    // N10 / C10: a run stranded after the config moved back still checks the route and the plan it was given.
    const stranded = { armed: false };
    const strand = async (w: FailbackWorld): Promise<string> => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      stranded.armed = true;
      const error = await rejection(inHome(w, () => runFailback(w.deps, plan.plan_hash)));
      expect(error.code).toBe('permission_denied');
      expect(error.message).not.toContain('stopped');
      expect([readSwapRecord(w.deps.recordPath)!.failback!.state, configEngine(w)]).toEqual(['verified', arm.previous.engine]);
      return plan.plan_hash;
    };
    scenario(arm, 'N10: a stranded run refuses when the route is overridden, and moves the config back to Rust', async w => {
      const hash = await strand(w);
      w.deps.routeCheck = () => swapRefusal('route_override', 'something still selects the current engine: variable DATABASE_URL.', 'Unset it.');
      expect((await rejection(inHome(w, () => runFailback(w.deps, hash)))).reason).toBe('route_override');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    }, () => ({ fs: stopBeforeSwitched(stranded) }));
    scenario(arm, 'N10: a stranded run refuses a plan hash it was not given', async w => {
      await strand(w);
      expect((await rejection(inHome(w, () => runFailback(w.deps, 'not-the-plan')))).code).toBe('preview_changed');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    }, () => ({ fs: stopBeforeSwitched(stranded) }));
    scenario(arm, 'C: a stranded run with a newly active writer restores the Rust route', async w => {
      const hash = await strand(w);
      w.deps.writers = async () => 'example writer';
      expect((await rejection(inHome(w, () => runFailback(w.deps, hash)))).reason).toBe('brain_in_use');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      expect(readSwapRecord(w.deps.recordPath)!.failback!.error!.reason).toBe('brain_in_use');
    }, () => ({ fs: stopBeforeSwitched(stranded) }));
    scenario(arm, 'B: a stranded run refuses a replacement confirmation hash', async w => {
      const saved = await strand(w);
      await execReplica(w.rust, 'UPDATE persistence_counters SET lifetime_ids = lifetime_ids + 1');
      const preview = await inHome(w, () => planFailback(w.deps));
      expect(preview.plan_hash).toBe(saved);
      expect((await rejection(inHome(w, () => runFailback(w.deps, `${saved}-replacement`)))).code).toBe('preview_changed');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    }, () => ({ fs: stopBeforeSwitched(stranded) }));
    if (arm.previous.engine === 'postgres') scenario(arm, 'B: a stranded Postgres config without a database URL proves no destination identity', async w => {
      await strand(w);
      const path = join(w.home, '.gbrain', 'config.json');
      const config = JSON.parse(readFileSync(path, 'utf8'));
      delete config.database_url;
      writeFileSync(path, JSON.stringify(config));
      expect(await inHome(w, async () => failback.strandedAfterRestore(readSwapRecord(w.deps.recordPath)!))).toBe(false);
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    }, () => ({ fs: stopBeforeSwitched(stranded) }));
    if (arm.previous.engine === 'postgres') scenario(arm, 'B: a fresh process proves the original Postgres destination', async w => {
      w.deps.prober = subprocessProber([process.execPath, join(process.cwd(), 'src/cli.ts')], {
        PATH: process.env.PATH, HOME: w.home, GBRAIN_HOME: w.home, TMPDIR: '/var/tmp',
      });
      const plan = await inHome(w, () => planFailback(w.deps));
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
      expect(done.failback!.probe!.brain_ref).toBe(await readBrainRef(w.primary));
    });
    if (arm.previous.engine === 'postgres') scenario(arm, 'B: a fresh process connected to another Postgres brain cannot prove the failback destination', async w => {
      const other = await isolatedPersistencePostgres(URL_!, 'instance', 2, { collation: 'en_US' });
      try {
        const path = join(w.home, '.gbrain', 'config.json');
        w.deps.beforeProbe = async () => {
          const config = JSON.parse(readFileSync(path, 'utf8'));
          writeFileSync(path, JSON.stringify({ ...config, engine: 'postgres', database_url: other.databaseUrl }));
        };
        const probe = subprocessProber([process.execPath, join(process.cwd(), 'src/cli.ts')], {
          PATH: process.env.PATH, HOME: w.home, GBRAIN_HOME: w.home, TMPDIR: '/var/tmp',
        });
        w.deps.prober = async () => {
          const result = await probe();
          expect(result.ok).toBe(true);
          expect(await readBrainRef(other.engine)).not.toBe(await readBrainRef(w.primary));
          return result;
        };
        const plan = await inHome(w, () => planFailback(w.deps));
        expect((await rejection(inHome(w, () => runFailback(w.deps, plan.plan_hash)))).reason).toBe('verification_incomplete');
        expect(readSwapRecord(w.deps.recordPath)!.failback!.state).not.toBe('succeeded');
      } finally { await other.close(); }
    });
    if (arm.previous.engine === 'pglite') scenario(arm, 'C10: a plain CLI rerun restores Rust when a late request prevents planning', async w => {
      const hash = await strand(w);
      await execReplica(w.rust, `UPDATE persistence_requests SET state = 'queued' WHERE request_id = $1::uuid`, [REQ(1)]);
      // The shared world uses a readable test key; the CLI discovers records by the real config-derived key.
      const discovered = await inHome(w, async () => failbackRecordPath(JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8'))));
      expect(discovered).not.toBeNull();
      mkdirSync(dirname(discovered!), { recursive: true });
      writeFileSync(discovered!, readFileSync(w.deps.recordPath));
      const error = await rejection(inHome(w, () => runEngineFailback(
        { to: arm.previous.engine, plan: false, json: false, yes: true, expect: hash, resume: false },
        { out() {}, err() {}, envNames: [], services: [] },
        { openPrimary: async () => w.primary, openRust: async () => w.rust, keepOpen: true,
          managedExport: sqlManagedExport, primaryInUse: async () => null, prober: w.deps.prober })));
      expect(error.message).toContain('failback_managed_mismatch');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    }, () => ({ fs: stopBeforeSwitched(stranded) }));
    if (arm.previous.engine === 'postgres') scenario(arm, 'C10: stranded recovery rejects a config naming another Postgres database', async w => {
      await strand(w);
      const path = join(w.home, '.gbrain', 'config.json');
      const config = JSON.parse(readFileSync(path, 'utf8'));
      config.database_url = 'postgresql://localhost/other-example';
      writeFileSync(path, JSON.stringify(config));
      expect(await inHome(w, async () => failback.strandedAfterRestore?.(readSwapRecord(w.deps.recordPath)!))).toBe(false);
      expect((await rejection(inHome(w, () => runFailback(w.deps, 'unused')))).reason).toBe('failback_unavailable');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    }, () => ({ fs: stopBeforeSwitched(stranded) }));
  });
}

// N4: row security on the old primary hides a row from the failback's login; failback must not read that as absence.
const URL_ = process.env.DATABASE_URL;
if (URL_) {
  describe('managed failback edges, Postgres primary under row security', () => {
    for (const content of [false, true]) test(content ? 'E: content planning must not hide an old-primary-only page' : 'N4: a row hidden by a policy stops the copy instead of surviving it', async () => {
      const captured: { url: string } = { url: '' };
      const arm: FailbackArm = { name: 'Postgres', previous: { key: 'managed-failback-rls', engine: 'postgres', database_path: '' },
        open: async () => { const r = await isolatedPersistencePostgres(URL_, 'instance', 4, { collation: 'icu-en-US' }); captured.url = r.databaseUrl; return { engine: r.engine, close: r.close }; } };
      const w = await openFailbackWorld(arm, e => ({ managedExport: sqlManagedExport(e.rust), hostId: HOST, managedSwitchEnv: '1' } as Partial<FailbackDeps>), prepareManaged);
      const role = `failback_rls_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const login = new PostgresEngine();
      try {
        if (content) await withFailbackWrite(w.primary, RUN, ['default'], tx => tx.putPage('notes/hidden-old-only', NOTE('Private old page')));
        await w.primary.executeRaw(`CREATE ROLE ${role} LOGIN PASSWORD 'failback-rls' NOSUPERUSER NOBYPASSRLS`);
        for (const sql of [`GRANT USAGE ON SCHEMA public TO ${role}`, `GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`,
          `GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}`, `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${role}`,
          // The schema turns row security on for many tables (the graduation row among them), so this login would stop
          // at the graduation check. Only the one policy below may hide anything.
          `DO $$ DECLARE t text; BEGIN FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND c.relrowsecurity LOOP
            EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t); END LOOP; END $$`,
          ...(content ? ['ALTER TABLE pages ENABLE ROW LEVEL SECURITY', `CREATE POLICY hide_old_page ON pages USING (slug <> 'notes/hidden-old-only')`]
            : ['ALTER TABLE sync_wanted_markers ENABLE ROW LEVEL SECURITY', `CREATE POLICY hide_default ON sync_wanted_markers USING (source_id <> 'default')`])]) {
          await w.primary.executeRaw(sql);
        }
        const url = new URL(captured.url);
        url.username = role;
        url.password = 'failback-rls';
        await login.connect({ database_url: url.toString(), poolSize: 2 });
        w.deps.primary = login;
        await writeManagedAfterSwap(w.rust);
        await rustManaged(w.rust);
        if (content) {
          const logs: string[] = [];
          w.deps.progress = line => logs.push(line);
          let closed = 0;
          const ownerDeps = { ...w.deps, openOwnerPrimary: async () => ({ engine: w.primary, close: async () => { closed++; } }) };
          let opened = false;
          const denied = await rejection(withCallerAccess({ owner: false, identity: ['member:other-example'] }, () => planFailback({
            ...ownerDeps, openOwnerPrimary: async () => { opened = true; return { engine: w.primary, close: async () => {} }; },
          })));
          expect(denied.code).toBe('permission_denied');
          expect(opened).toBe(false);
          expect(await login.getPage('notes/hidden-old-only')).toBeNull();
          const noOwner = await rejection(inHome(w, () => planFailback(w.deps)));
          expect(noOwner.code).toBe('permission_denied');
          const missing = await rejection(inHome(w, () => planFailback({ ...w.deps,
            openOwnerPrimary: async () => { throw new Error('Private old page'); },
          })));
          expect(missing.code).toBe('permission_denied');
          expect(missing.message).not.toContain('Private old page');
          const badOwner = await rejection(inHome(w, () => planFailback({ ...w.deps,
            openOwnerPrimary: async () => ({ engine: login, close: async () => { closed++; } }),
          })));
          expect(badOwner.code).toBe('permission_denied');
          w.deps.openOwnerPrimary = ownerDeps.openOwnerPrimary;
          const plan = await inHome(w, () => planFailback(w.deps));
          // The hidden old-only page must participate in the content image, not survive an apparent equality.
          expect(plan.pages.removed).toBe(1);
          const get = w.primary.getPage;
          w.primary.getPage = async () => { throw new Error('Private old page'); };
          try {
            const error = await rejection(inHome(w, () => planFailback(w.deps)));
            expect(JSON.stringify(error) + error.message + logs.join('')).not.toContain('Private old page');
          } finally { w.primary.getPage = get; }
          expect(closed).toBe(3);
          const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
          expect(done.failback!.state).toBe('succeeded');
          expect(JSON.stringify(done) + logs.join('')).not.toContain('Private old page');
          expect(await login.getPage('notes/hidden-old-only')).toBeNull();
          return;
        }
        const error = await rejection(runPlanned(w));
        // The stop is the policy itself (row security off on a role without BYPASSRLS), not a later difference.
        expect(String((error as Error).message)).toContain('database-owner credential');
        expect(configEngine(w)).toBe('rust');
        expect(await primaryFenced(w.primary, RUN)).toBe(true);
      } finally {
        await login.disconnect().catch(() => undefined);
        await w.primary.executeRaw(`DROP OWNED BY ${role}`).catch(() => undefined);
        await w.primary.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
        await w.close();
      }
    }, 240_000);
  });
}
