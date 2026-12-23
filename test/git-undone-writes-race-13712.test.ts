/**
 * #13712, on a git-canonical source: a write nobody undid stays when a sync or another write runs beside it. Fails when
 * a sync that picked its commit before the write takes the page back, also for a page the write closed.
 * PGLite; Postgres too when DATABASE_URL is set. Synthetic content only.
 */
import { describe, expect, test } from 'bun:test';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { testBackends } from './helpers/test-backends.ts';
import { AGENT, closed, closing, FILE, type Label, LABELS, NEXT, note, other } from './helpers/undone-writes.ts';

for (const backend of testBackends()) describe(`a write a commit undid (${backend})`, () => {
  describe('an edit that closed the page', () => {
    for (const label of Object.keys(LABELS) as Label[]) test(`stays closed when nobody undid it, before and after a sync saw it (${label})`, () => closing(backend, label, async ({ root, git, sync, put, close, stays }) => {
      expect(await close()).toBe('committed');
      await stays();
      for (const full of [false, false, true]) { await sync(full); await stays(); }
      other(root, git, NEXT);
      await sync(); await stays();
      expect(await put(closed(label, NEXT))).toBe('committed');
      await stays(NEXT);
      await sync(); await sync(true); await stays(NEXT);
    }), 180_000);

    for (const label of Object.keys(LABELS) as Label[]) test(`stays closed when a sync or a second write runs beside it (${label})`, () => closing(backend, label, async ({ root, git, sync, put, close, stays, text }) => {
      const at: string[] = [];
      for (const [k, point] of (['sync:round_start', 'sync:level_read', 'sync:batch_entries', 'sync:after_freeze'] as const).entries()) {
        other(root, git, `Other ${k}.`);
        const body = `The shed is red ${k}.`;
        let wrote: string | null = null;
        installFaultHook(async reached => { if (reached === point && wrote === null) { wrote = ''; wrote = await put(closed(label, body)); at.push(point); } });
        try { await sync(); } finally { installFaultHook(undefined); }
        expect({ point, wrote: wrote as string | null }).toEqual({ point, wrote: 'committed' });
        await stays(body);
        await sync(); await stays(body);
      }
      expect(at).toHaveLength(4);
      for (let k = 0; k < 4; k++) {
        const [state] = await Promise.all([put(closed(label, `Round ${k}.`)), sync(), sync(k % 2 === 1).catch(() => 'busy')]);
        expect(state).toBe('committed');
        await stays(`Round ${k}.`);
      }
      const states = await Promise.all([close(), put(closed(label, NEXT)), sync()]);
      expect(states.slice(0, 2)).toContain('committed');
      const last = await text() === NEXT ? NEXT : AGENT;
      await stays(last); await sync(); await sync(true); await stays(last);
    }), 240_000);

    for (const label of Object.keys(LABELS) as Label[]) for (const touched of [false, true]) test(`stays closed when a sync starts at the same moment (${label}${touched ? ', and somebody has the file open' : ''})`, () => closing(backend, label, async ({ engine, root, git, sync, put, close, stays, holds }) => {
      other(root, git, NEXT);
      let armed = false, ask!: () => void;
      const seen: string[] = [];
      // The edit runs outside the sync's own async context, as another caller's does.
      const wrote = new Promise<void>(resolve => { ask = resolve; }).then(close).then(state => { if (touched) appendFileSync(join(root, FILE), '\nA line nobody committed.\n'); return state; });
      const method = engine.kind === 'postgres' ? 'transaction' : 'executeRaw', read = engine[method] as (...args: unknown[]) => Promise<unknown>;
      Object.assign(engine, { [method]: async function (this: unknown, ...args: unknown[]) {
        if (armed && /RoundSnapshot/.test(new Error().stack ?? '')) { armed = false; ask(); await wrote; }
        return read.apply(this, args);
      } });
      installFaultHook(async point => {
        const wasClosed = git('log', '--format=%s', '-1').startsWith('gbrain');
        if (point === 'sync:round_start') armed ||= !wasClosed;
        // Not only at the end: no round of the pass may open the page.
        if (wasClosed && /^sync:(round_start|level_read|batch_entries|after_freeze)$/.test(point)) { seen.push(point); await stays(); }
      });
      try { expect(await sync()).toBe('synced'); } finally { installFaultHook(undefined); Object.assign(engine, { [method]: read }); }
      ask();
      expect({ armed, wrote: await wrote, seen: seen.length > 0 }).toEqual({ armed: false, wrote: 'committed', seen: true });
      await stays(); await sync(); await sync(true); await stays();
      expect(await holds()).toEqual([]);
      if (touched) { if (label === 'readable_by: [member:alice-example]') git('checkout', '-q', '--', FILE); else rmSync(join(root, FILE)); }
      expect(await put(closed(label, NEXT))).toBe('committed');
      await stays(NEXT);
    }), 180_000);

    for (const label of ['visibility: private', 'readable_by: [member:alice-example]'] as const) for (const touched of [false, true]) test(`stays closed when a commit takes the older file from an index left behind (${label}${touched ? ', the file edited since' : ''})`, () => closing(backend, label, async ({ root, git, sync, close, stays, holds, heldUntilRemoved }) => {
      const old = git('rev-parse', `HEAD:${FILE}`);
      expect(await close()).toBe('committed');
      await sync();
      git('update-index', '--add', '--cacheinfo', `100644,${old},${FILE}`);
      writeFileSync(join(root, 'notes/other.md'), note(NEXT)); git('add', 'notes/other.md'); git('commit', '-qm', 'other');
      expect(git('rev-parse', `HEAD:${FILE}`)).toBe(old);
      if (touched) writeFileSync(join(root, FILE), closed(label).replaceAll('\n', '\r\n'));
      await sync(); await stays();
      await sync(true); await stays();
      if (label === 'visibility: private') await heldUntilRemoved(); else expect(await holds()).toEqual([]);
    }), 180_000);
  });
});
