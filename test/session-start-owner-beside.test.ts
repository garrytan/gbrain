/**
 * #14919: the owner's session start waits for one pack, not for two.
 *
 * 1. Protects: a session start with private notes reads its pack a second time as any other reader, to tell whether it
 *    shows a private note. Where the engine has several connections that second read runs beside the first; on one with
 *    a single connection it comes after it, so that it never takes the owner's time. Both answer alike, and the
 *    session counts as private exactly when the owner's pack shows what the other reader's does not.
 * 2. Fails when: the second read waits for the owner's pack again (a session start over a remote database then takes
 *    twice as long), or either order changes the pack or misses a private note.
 * 3. Seams: the serve's real context_pack handler; the engine's reads are held at the engine, and told apart by the
 *    reader they are made for. Made-up names only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { currentCallerAccess } from '../src/core/search/private-visibility.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) {
  describe(`the owner's session start (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let session = 0;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
      const put = (title: string, body: string, fm: string[] = []) => importFromContent(engine, `people/${title.toLowerCase().replace(' ', '-')}`,
        ['---', 'type: person', `title: ${title}`, ...fm, '---', '', body].join('\n'), { sourceId: 'default', noEmbed: true });
      await put('Dana Example', 'Dana Example runs the harbor project.');
      await put('Pat Example', 'Pat Example keeps the canaryprivatepage ledger.', ['visibility: private']);
    }, 180_000);
    afterAll(async () => { await close?.(); });
    beforeEach(() => { __resetHotMemoryCacheForTests(); });

    /** The engine, noting for whom each card lookup is made; `hold` keeps the owner's back. */
    function watched(capabilities: BrainEngine['capabilities'], readers: string[], hold?: (reader: string) => Promise<void>): BrainEngine {
      return new Proxy(engine, {
        get(target, prop) {
          if (prop === 'capabilities') return capabilities;
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop !== 'resolveAliases') return value.bind(target);
          return async (...args: unknown[]) => {
            const reader = currentCallerAccess().owner ? 'owner' : 'other';
            readers.push(reader);
            await hold?.(reader);
            return value.apply(target, args);
          };
        },
      });
    }
    const pooled = () => new Set([...engine.capabilities!].filter((c) => c !== 'single_owner')) as BrainEngine['capabilities'];
    const single = () => new Set([...engine.capabilities!, 'single_owner']) as BrainEngine['capabilities'];
    const start = (on: BrainEngine, entities: string[]) => makeContextPackIpcHandler(on, 'default', { firstSessionLane: 'owner', deadlineMs: 30_000 })({
      kind: 'context_pack', protocol: 2, secret: 's', sessionId: `beside-${kind}-${++session}`, entities, trigger: 'session-start:startup', ownSession: {},
    } as never);

    test('with several connections the other reader\'s pack is read while the owner\'s is', async () => {
      const readers: string[] = [];
      let seenOther = () => {};
      const other = new Promise<void>((resolve) => { seenOther = resolve; });
      let meanwhile = 'nothing';
      const pack = await start(watched(pooled(), readers, async (reader) => {
        if (reader === 'other') seenOther();
        else meanwhile = await Promise.race([other.then(() => 'the other pack'), Bun.sleep(3_000).then(() => 'nothing')]);
      }), ['Dana Example']);
      expect(meanwhile).toBe('the other pack');
      expect(readers.sort()).toEqual(['other', 'owner']);
      expect(pack!.text).toContain('runs the harbor project');
    }, 30_000);

    test('with a single connection it comes after the owner\'s', async () => {
      const readers: string[] = [];
      await start(watched(single(), readers), ['Dana Example', 'Pat Example']);
      expect(readers).toEqual(['owner', 'owner', 'other', 'other']);
    }, 30_000);

    test('either way the pack is the same, and private only with a private note in it', async () => {
      for (const [entities, isPrivate] of [[['Dana Example'], false], [['Dana Example', 'Pat Example'], true]] as const) {
        const packs = [];
        for (const capabilities of [pooled(), single()]) packs.push(await start(watched(capabilities, []), [...entities]));
        expect(packs[0]!.text).toBe(packs[1]!.text);
        expect(packs[0]!.text.includes('canaryprivatepage')).toBe(isPrivate);
        expect(packs.map((p) => p!.privateNotes)).toEqual([isPrivate, isPrivate]);
      }
    }, 60_000);
  });
}
