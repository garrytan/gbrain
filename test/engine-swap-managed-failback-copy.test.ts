/**
 * The copy of a managed failback in detail (src/core/engine-swap/managed-failback.ts, failback.ts,
 * docs/guides/engine-swap.md#failback): the guard, the order, the plan, a stop at every step, deletes, page ids, sequences.
 *
 * Authoring gate (docs/TESTING.md): (1) protects the old primary's writer guard and the order that makes a stopped copy safe:
 * the mode record last, authority moved only after both engines agree, a rerun that finishes after a stop at any step.
 * (2) Fails when a trigger is disabled or the session turns replica, when the mode record is written before the other
 * relations, when a difference found at verify moves authority or leaves the fence up wrongly, when a rerun after a stop
 * does not end equal, when a row the Rust engine deleted stays, when a page id is carried over unchecked, or when a sequence
 * stays behind the carried rows. (3) test/engine-swap-managed-failback.test.ts covers the whole copy and
 * test/engine-swap-managed-failback-refusals.test.ts the refusals. (4) Seam: the stand-in Rust engine of
 * test/helpers/managed-failback-world.ts; a stop is an error thrown from a dependency the run calls.
 */
import { describe, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { primaryFenced } from '../src/core/engine-swap/fence.ts';
import { readSwapRecord, REAL_FS } from '../src/core/engine-swap/record.ts';
import { planFailback, runFailback, verifyFailback, type FailbackDeps } from '../src/core/engine-swap/failback.ts';
import { renderFailbackPlan } from '../src/commands/engine-swap-failback.ts';
import { readGraduationRow, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { RUN, writeAfterSwap, type FailbackWorld } from './helpers/failback-world.ts';
import { arms, expectManagedEqual, guardTriggers, inHome, rejection, runPlanned, scenario } from './helpers/managed-failback-checks.ts';
import { execProtocol2, insertRequest, MANAGED_RELATIONS, REQ, rustManaged, WT, writeManagedAfterSwap } from './helpers/managed-failback-world.ts';

const configEngine = (w: FailbackWorld): string => (JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')) as { engine: string }).engine;

/** The managed relations, in the order the copy writes them (the mode record is written after them). */
const COPY_ORDER = MANAGED_RELATIONS.filter(r => r !== 'persistence_brain');

for (const arm of arms) {
  describe(`managed failback copy, ${arm.name} primary`, () => {
    scenario(arm, 'T2: the guard stays on while the copy runs and after it', async w => {
      await writeAfterSwap(w.rust);
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const triggers = await guardTriggers(w.primary);
      const seen: Array<{ role: string; triggers: { total: number; enabled: number } }> = [];
      w.deps.beforeVerify = async () => {
        const [role] = await w.primary.executeRaw<{ role: string }>("SELECT current_setting('session_replication_role') AS role");
        seen.push({ role: role!.role, triggers: await guardTriggers(w.primary) });
      };
      await runPlanned(w);
      expect(seen).toEqual([{ role: 'origin', triggers }]);
      await expectManagedEqual(w.primary, w.rust);
      expect(await guardTriggers(w.primary)).toEqual(triggers);
      const pages = await w.primary.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages');
      const refused = await rejection(w.primary.putPage('notes/plain-write', { type: 'note', title: 'plain', compiled_truth: 'x', timeline: '' }));
      expect(refused.message).toContain('writer_coordinator_required');
      expect(await w.primary.executeRaw('SELECT count(*)::int AS n FROM pages')).toEqual(pages);
      const [scope] = await w.primary.executeRaw<{ v: string | null }>("SELECT current_setting('gbrain.write_sources', true) AS v");
      expect(scope!.v ?? '').toBe('');
    });

    scenario(arm, 'T3: the mode record is written after every other relation and last in the record', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const lines: string[] = [];
      const modeBefore = await w.primary.executeRaw('SELECT enabled, mode_epoch::text AS e, activated_at::text AS a FROM persistence_brain');
      let modeAtVerify: unknown = null;
      w.deps.progress = line => lines.push(line);
      w.deps.beforeVerify = async () => { modeAtVerify = await w.primary.executeRaw('SELECT enabled, mode_epoch::text AS e, activated_at::text AS a FROM persistence_brain'); };
      const done = await runPlanned(w);
      expect(modeAtVerify).toEqual(modeBefore);
      const copied = lines.filter(l => l.startsWith('engine failback: managed ')).map(l => l.split(' ')[3]);
      expect(copied).toEqual([...COPY_ORDER]);
      expect(lines.indexOf('engine failback: copied')).toBeGreaterThan(lines.lastIndexOf(`engine failback: managed ${COPY_ORDER[COPY_ORDER.length - 1]} copied`));
      const [rustMode] = await w.rust.executeRaw<{ e: string }>('SELECT mode_epoch::text AS e FROM persistence_brain');
      expect(done.failback!.managed!.mode!.mode_epoch).toBe(rustMode!.e);
      expect(done.failback!.managed!.relations.map(r => r.relation)).toEqual([...COPY_ORDER]);
      expect(await w.primary.executeRaw('SELECT mode_epoch::text AS e FROM persistence_brain')).toEqual([{ e: rustMode!.e }]);
    });

    const paused = { armed: false };
    scenario(arm, 'T3: a stop in the managed copy leaves the swap-time mode, and the rerun writes the paused mode of the Rust engine', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust, false);
      const modeSql = 'SELECT enabled, mode_epoch::text AS e FROM persistence_brain';
      const swapTime = await w.primary.executeRaw<{ enabled: boolean; e: string }>(modeSql);
      const [onRust] = await w.rust.executeRaw<{ enabled: boolean; e: string }>(modeSql);
      expect(onRust!.enabled).toBe(false);
      expect(swapTime).not.toEqual([onRust]);
      paused.armed = true;
      await rejection(runPlanned(w));
      expect(paused.armed).toBe(false);
      expect(await w.primary.executeRaw(modeSql)).toEqual(swapTime);
      const done = await runPlanned(w);
      expect(done.failback!.state).toBe('succeeded');
      expect(await w.primary.executeRaw(modeSql)).toEqual([onRust]);
      await expectManagedEqual(w.primary, w.rust);
    }, () => ({ progress: line => {
      if (paused.armed && line === `engine failback: managed ${COPY_ORDER[COPY_ORDER.length - 1]} copied`) { paused.armed = false; throw new Error('stopped'); }
    } }));

    // T4: a stop at each step; a fresh plan and run (or --resume once switched) ends equal.
    const stops: Array<{ name: string; over: (st: { armed: boolean }, w: { primary: BrainEngine; rust: BrainEngine }) => Partial<FailbackDeps>; resume?: true; window?: true }> = [
      { name: 'after save planned', over: st => ({ progress: line => { if (st.armed && line === 'engine failback: planned') { st.armed = false; throw new Error('stopped'); } } }) },
      { name: 'inside the content copy', over: (st, w) => {
        // The write transaction inherits this method, so the real one must run on the engine that calls it.
        const put = w.primary.putPage;
        w.primary.putPage = (async function (this: BrainEngine, ...args: Parameters<typeof put>) {
          if (st.armed) { st.armed = false; throw new Error('stopped'); }
          return put.apply(this, args);
        }) as typeof put;
        return {};
      } },
      ...COPY_ORDER.map(relation => ({ name: `after the managed ${relation}`,
        over: (st: { armed: boolean }) => ({ progress: (line: string) => { if (st.armed && line === `engine failback: managed ${relation} copied`) { st.armed = false; throw new Error('stopped'); } } }) })),
      { name: 'after save copied', over: st => ({ progress: line => { if (st.armed && line === 'engine failback: copied') { st.armed = false; throw new Error('stopped'); } } }) },
      { name: 'after the mode write', over: st => {
        let writes = 0;
        return { fs: { ...REAL_FS, write: (fd, data) => { if (st.armed && ++writes === 3) { st.armed = false; throw new Error('stopped'); } REAL_FS.write(fd, data); } } };
      } },
      { name: 'after save verified', over: st => ({ progress: line => { if (st.armed && line === 'engine failback: verified') { st.armed = false; throw new Error('stopped'); } } }) },
      // The config already names the old engine (restoreAuthority ran), but the record still says `verified`.
      { name: 'after restoreAuthority, before save switched', resume: true, over: st => ({ fs: { ...REAL_FS, write: (fd, data) => {
        if (st.armed && typeof data === 'string' && JSON.parse(data).failback?.state === 'switched') { st.armed = false; throw new Error('stopped'); }
        REAL_FS.write(fd, data);
      } } }) },
      // The same window, finished by a plain plan and run instead of --resume.
      { name: 'after restoreAuthority, before save switched (plain rerun)', window: true, over: st => ({ fs: { ...REAL_FS, write: (fd, data) => {
        if (st.armed && typeof data === 'string' && JSON.parse(data).failback?.state === 'switched') { st.armed = false; throw new Error('stopped'); }
        REAL_FS.write(fd, data);
      } } }) },
      { name: 'after save switched', resume: true, over: st => ({ progress: line => { if (st.armed && line === 'engine failback: switched') { st.armed = false; throw new Error('stopped'); } } }) },
      { name: 'after the release', resume: true, over: st => ({ beforeProbe: async () => { if (st.armed) { st.armed = false; throw new Error('stopped'); } } }) },
    ];
    for (const stop of stops) {
      const st = { armed: false };
      scenario(arm, `T4: a stop ${stop.name} is finished by a rerun`, async w => {
        await writeAfterSwap(w.rust);
        await writeManagedAfterSwap(w.rust);
        await rustManaged(w.rust);
        const triggers = await guardTriggers(w.primary);
        st.armed = true;
        await rejection(runPlanned(w));
        expect(st.armed).toBe(false);
        const stopped = readSwapRecord(w.deps.recordPath)!;
        // Until the run switched, the Rust engine has authority and the old primary stays fenced.
        if (!stop.resume && !stop.window) expect([configEngine(w), await primaryFenced(w.primary, RUN)]).toEqual(['rust', true]);
        if (stop.window) expect([configEngine(w), await primaryFenced(w.primary, RUN)]).toEqual([arm.previous.engine, true]);
        if (stop.window) {
          const recovery = await inHome(w, () => planFailback(w.deps));
          expect(recovery.plan_hash).toBe(stopped.failback!.plan_hash);
        }
        const done = stop.resume ? await inHome(w, () => runFailback(w.deps, stopped.failback!.plan_hash)) : await runPlanned(w);
        expect(done.failback!.state).toBe('succeeded');
        expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
        await expectManagedEqual(w.primary, w.rust);
        expect(await guardTriggers(w.primary)).toEqual(triggers);
        expect(await primaryFenced(w.primary, RUN)).toBe(false);
        expect(configEngine(w)).toBe(arm.previous.engine);
      }, (w) => stop.over(st, w));
    }

    scenario(arm, 'T5: a managed difference at verify names its relation, keeps the Rust engine and tells the rerun apart', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const st = { armed: true };
      w.deps.beforeVerify = async () => {
        if (!st.armed) return;
        st.armed = false;
        await execProtocol2(w.rust, `UPDATE persistence_requests SET outcome = '{"ok": false}'::jsonb WHERE request_id = $1::uuid`, [REQ(2)]);
      };
      const error = await rejection(runPlanned(w));
      expect(error.message).toContain('failback_managed_mismatch');
      expect(error.message).toContain('persistence_requests');
      expect(error.message).toContain('failback_mismatch');
      const failback = readSwapRecord(w.deps.recordPath)!.failback!;
      expect({ state: failback.state, code: failback.error?.code, reason: failback.error?.reason, ok: failback.verify?.ok }).toEqual(
        { state: 'copied', code: 'failback_managed_mismatch', reason: 'failback_mismatch', ok: false });
      expect(configEngine(w)).toBe('rust');
      expect((await readGraduationRow(w.primary))!.state).toBe('cutover');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
      const mode = await w.primary.executeRaw<{ e: string }>('SELECT mode_epoch::text AS e FROM persistence_brain');
      const [rustMode] = await w.rust.executeRaw<{ e: string }>('SELECT mode_epoch::text AS e FROM persistence_brain');
      expect(mode[0]!.e).not.toBe(rustMode!.e);
      expect((await runPlanned(w)).failback!.state).toBe('succeeded');
      await expectManagedEqual(w.primary, w.rust);
    });

    scenario(arm, 'T5: a managed difference after the switch undoes the switch', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      // The Rust engine takes a managed write once authority has moved to the old engine: the config names it.
      let touched = false;
      const exp = w.deps.managedExport!;
      w.deps.managedExport = async (relation, after, limit) => {
        if (!touched && configEngine(w) === arm.previous.engine) {
          touched = true;
          await execProtocol2(w.rust, `UPDATE persistence_requests SET outcome = '{"ok": false}'::jsonb WHERE request_id = $1::uuid`, [REQ(2)]);
        }
        return exp(relation, after, limit);
      };
      const error = await rejection(runPlanned(w));
      expect(error.message).toContain('failback_managed_mismatch');
      expect(error.message).toContain('the switch was undone');
      expect(configEngine(w)).toBe('rust');
      const failback = readSwapRecord(w.deps.recordPath)!.failback!;
      expect({ state: failback.state, code: failback.error?.code }).toEqual({ state: 'copied', code: 'failback_managed_mismatch' });
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    });

    scenario(arm, 'T9: rows the Rust engine deleted are deleted on the primary, children first', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      await execProtocol2(w.rust, 'DELETE FROM persistence_effects WHERE request_id IN (SELECT id FROM persistence_requests WHERE request_id = $1::uuid)', [REQ(1)]);
      await execProtocol2(w.rust, 'DELETE FROM persistence_requests WHERE request_id = $1::uuid', [REQ(1)]);
      await w.rust.executeRaw('DELETE FROM op_checkpoint_paths');
      await w.rust.executeRaw('DELETE FROM op_checkpoints');
      await w.rust.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1::uuid', [WT(2)]);
      await w.rust.executeRaw('DELETE FROM persistence_local_writers');
      const done = await runPlanned(w);
      expect(done.failback!.state).toBe('succeeded');
      await expectManagedEqual(w.primary, w.rust);
      expect(await w.primary.executeRaw('SELECT count(*)::int AS n FROM persistence_requests WHERE request_id = $1::uuid', [REQ(1)])).toEqual([{ n: 0 }]);
      expect(await w.primary.executeRaw('SELECT count(*)::int AS n FROM persistence_worktrees WHERE id = $1::uuid', [WT(2)])).toEqual([{ n: 0 }]);
    });

    scenario(arm, 'T9: a worktree the Rust engine deleted that a protocol row names is refused by name', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      await w.rust.executeRaw('DELETE FROM persistence_worktrees WHERE id = $1::uuid', [WT(2)]);
      await withGraduationRun(w.primary, RUN, async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw('INSERT INTO persistence_writer_protocols (worktree_id, host_id, owner_epoch, protocol_version) VALUES ($1::uuid, $2::uuid, 1, 2)', [WT(2), WT(77)]);
      });
      const error = await rejection(runPlanned(w));
      expect(error.message).toContain('persistence_writer_protocols_worktree_id_fkey');
      expect(error.message).toContain('the managed copy stopped with');
      const failback = readSwapRecord(w.deps.recordPath)!.failback!;
      expect(failback.error?.reason).toBe('failback_unavailable');
      expect(failback.error?.code).toBe('23503');
      expect(configEngine(w)).toBe('rust');
      expect(await primaryFenced(w.primary, RUN)).toBe(true);
    });

    scenario(arm, 'T10: a request page id is the primary\'s page id, or null when the page is not there, and the plan counts the null', async w => {
      await writeManagedAfterSwap(w.rust);
      // The page is made on the Rust engine after the swap; the copy writes it, so the request keeps the primary's id for it.
      const body = { type: 'note' as const, title: 'request page', compiled_truth: 'The page a request names.', timeline: '' };
      await w.rust.putPage('notes/request-page', body, { sourceId: 'work-example' });
      await rustManaged(w.rust);
      const original = (await w.rust.getPage('notes/request-page', { sourceId: 'work-example' }))!.id;
      await execProtocol2(w.rust, `UPDATE persistence_requests SET slug = 'notes/request-page', page_id = $2 WHERE request_id = $1::uuid`, [REQ(1), original]);
      await execProtocol2(w.rust, 'UPDATE persistence_requests SET page_id = 5001 WHERE request_id = $1::uuid', [REQ(2)]);
      const plan = await inHome(w, () => planFailback(w.deps));
      expect(plan.managed!.losses.request_page_id_cleared).toBe(1);
      expect(renderFailbackPlan(plan)).toContain('request_page_id_cleared: 1');
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.managed!.page_ids_cleared).toBe(1);
      const [page] = await w.primary.executeRaw<{ id: string }>(`SELECT id::text AS id FROM pages WHERE slug = 'notes/request-page'`);
      const rows = await w.primary.executeRaw<{ request_id: string; page_id: string | null }>('SELECT request_id::text AS request_id, page_id::text AS page_id FROM persistence_requests ORDER BY sequence');
      expect(rows.map(r => [r.request_id, r.page_id])).toEqual([[REQ(1), page!.id], [REQ(2), null]]);
      await expectManagedEqual(w.primary, w.rust);
    });

    scenario(arm, 'T11: both id sequences continue after the carried rows', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      await execProtocol2(w.rust, 'UPDATE persistence_requests SET sequence = 50 WHERE request_id = $1::uuid', [REQ(2)]);
      await execProtocol2(w.rust, 'UPDATE persistence_effects SET id = 500 WHERE request_id IN (SELECT id FROM persistence_requests WHERE request_id = $1::uuid)', [REQ(2)]);
      const done = await runPlanned(w);
      expect(done.failback!.state).toBe('succeeded');
      const [seq] = await w.primary.executeRaw<{ a: string; b: string }>("SELECT nextval('persistence_requests_sequence_seq')::text AS a, nextval('persistence_effects_id_seq')::text AS b");
      expect([Number(seq!.a) > 50, Number(seq!.b) > 500]).toEqual([true, true]);
      await expectManagedEqual(w.primary, w.rust);
    });

    scenario(arm, 'the export read in pages of one row carries the same rows', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      await insertRequest(w.rust, REQ(3), 'notes/third', WT(1));
      const done = await runPlanned(w);
      expect(done.failback!.state).toBe('succeeded');
      await expectManagedEqual(w.primary, w.rust);
    }, () => ({ managedPageSize: 1 }));

    scenario(arm, 'T12: the managed plan lists what is carried, what is not and the losses; the hash follows the export', async w => {
      await writeAfterSwap(w.rust);
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const plan = await inHome(w, () => planFailback(w.deps));
      const again = await inHome(w, () => planFailback(w.deps));
      expect(again.plan_hash).toBe(plan.plan_hash);
      expect(plan.managed!.carried).toEqual([...MANAGED_RELATIONS]);
      expect(plan.managed!.not_carried.map(n => n.relation)).toEqual(['persistence_consumers', 'persistence_writer_protocols']);
      expect(plan.managed!.known_limits.length).toBeGreaterThan(0);
      expect(typeof plan.managed!.losses.request_page_id_cleared).toBe('number');
      for (const relation of MANAGED_RELATIONS) expect(plan.losses.not_carried_tables).not.toContain(relation);
      expect(plan.losses.not_carried_tables).toContain('persistence_consumers');
      expect(plan.losses.not_carried_tables).toContain('persistence_writer_protocols');
      const text = renderFailbackPlan(plan);
      expect(text).toContain('Managed mode: 13 managed relation(s)');
      expect(text).toContain('Managed relation not copied back: persistence_consumers');
      expect(text).toContain('Managed known limit: sync_wanted_markers.job_id');
      await w.rust.executeRaw(`UPDATE persistence_counters SET lifetime_ids = 9 WHERE key = 'brain'`);
      expect((await inHome(w, () => planFailback(w.deps))).plan_hash).not.toBe(plan.plan_hash);
    });
  });
}
