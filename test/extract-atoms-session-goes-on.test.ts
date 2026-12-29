/**
 * A saved session longer than the input cap is read on from where the last extraction stopped, as a page is, and not from
 * its first characters every night. Fails when a night reads the head again, new text is never read, a failed night's text
 * is passed over, a rewritten session is not read from its head, or the weekly checkpoint purge forgets the place.
 * Managed writes on and off. PGLite; Postgres when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { ChatOpts, ChatResult } from '../src/core/ai/gateway.ts';
import { sessionCorpusFileName } from '../src/core/context/corpus-segments.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { ATOMS_TRANSCRIPT_READ_OP, purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday'];
const RECALL = '<gbrain_recall>An old fact.</gbrain_recall>\n';
const turns = (day: string) => [{ role: 'user' as const, text: `${day === 'Monday' ? RECALL : ''}What did we learn on ${day}?` },
  { role: 'assistant' as const, text: `The idea of ${day} is to measure first. ${`We walked the ${day} plan again. `.repeat(1_200)}` }];

for (const backend of testBackends()) for (const managed of [true, false]) describe(`a long saved session goes on [${backend}, managed writes ${managed ? 'on' : 'off'}]`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (name: string, run: (engine: BrainEngine, night: (days: string[], fails?: boolean, change?: (text: string) => string) => Promise<string>) => Promise<void>) => test(name, () => managedBrain(async ({ engine, root }) => {
    if (!managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    const filePath = join(root, sessionCorpusFileName('session-example', 'default'));
    /** One night over the session as saved so far; answers what the model was given. */
    const night = async (days: string[], fails = false, change = (text: string) => text) => {
      const content = change(toCorpusText(days.flatMap(turns)));
      writeFileSync(filePath, content);
      const asked: string[] = [];
      const result = await runPhaseExtractAtoms(engine, { sourceId: 'default', _pages: [], _transcripts: [{ filePath, content, contentHash: sha256(content) }],
        _chat: async (opts: ChatOpts) => {
          const read = String(opts.messages[0]!.content);
          asked.push(read);
          const atoms = DAYS.filter(day => read.includes(`The idea of ${day} is`)).map(day => ({ title: `Idea of ${day}`, atom_type: 'insight', body: `On ${day}: measure first.`, source_quote: `The idea of ${day} is to measure first.` }));
          const text = fails ? 'no answer' : JSON.stringify({ atoms });
          return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
            model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' } as ChatResult;
        } });
      expect([asked.length > 0, result.details.atoms_extracted]).toEqual([true, fails ? 0 : expect.any(Number)]);
      return asked[0]!;
    };
    await run(engine, night);
  }, { databaseUrl }), 180_000);
  const read = (text: string) => DAYS.filter(day => text.includes(`The idea of ${day} is`));

  brain('each night reads the new day only, and every idea is saved', async (engine, night) => {
    expect(read(await night(DAYS.slice(0, 1)))).toEqual(['Monday']);
    for (let n = 2; n <= DAYS.length; n++) {
      if (n === 3) {
        await engine.executeRaw("UPDATE op_checkpoints SET updated_at=now() - interval '30 days' WHERE op=$1", [ATOMS_TRANSCRIPT_READ_OP]);
        await purgeStaleCheckpoints(engine);
      }
      const text = await night(DAYS.slice(0, n));
      expect(read(text)).toEqual([DAYS[n - 1]!]);
      expect(text).not.toContain('An old fact');
    }
    const atoms = await engine.executeRaw<{ title: string }>("SELECT title FROM pages WHERE type='atom' AND deleted_at IS NULL ORDER BY title");
    expect(atoms.map(atom => atom.title)).toEqual(DAYS.map(day => `Idea of ${day}`).sort());
  });

  brain('what a night did not get to is read with the next text, also when the session was long already or its start changed', async (_engine, night) => {
    expect(read(await night(DAYS.slice(0, 2)))).toEqual(['Monday', 'Tuesday']);
    const next = await night(DAYS.slice(0, 2), false, text => `${text}One more word.\n`);
    expect(next).toContain('We walked the Tuesday plan again');
    expect(next).toContain('One more word.');
    expect(next).not.toContain('We walked the Monday plan again');
    const changed = (text: string) => text.replace('learn on Monday', 'learn that Monday');
    expect(await night(DAYS.slice(0, 2), false, changed)).toContain('We walked the Monday plan again');
    expect(await night(DAYS.slice(0, 2), false, text => `${changed(text)}One more word.\n`)).toContain('We walked the Tuesday plan again');
  });

  brain('a night that failed is read again, and a session whose start changed is read from its head', async (_engine, night) => {
    await night(DAYS.slice(0, 1));
    expect(read(await night(DAYS.slice(0, 2), true))).toEqual(['Tuesday']);
    expect(read(await night(DAYS.slice(0, 2)))).toEqual(['Tuesday']);
    expect(read(await night(DAYS.slice(0, 3), false, text => text.replace('learn on Monday', 'learn that Monday')))[0]).toBe('Monday');
  });
});
