/**
 * #13131: builds from 0.60.817.0 to 0.60.894.0 left out what a person typed after a slash command and still marked the
 * session file as read, so retention deleted the only copy of that text gbrain had. A finished file stays until every
 * such text is known to have been read. PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { ensureCorpusSpoolDir, gcCorpusTurnFiles, segmentFileName, segmentHash, sessionCorpusFileName } from '../src/core/context/corpus-segments.ts';
import { corpusFileStat, retireCorpusFile, retireCorpusTurns, type CorpusProgress } from '../src/core/context/corpus-windows.ts';
import { parseCorpusTurns } from '../src/core/context/corpus-turns.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(120_000);

const DAY = 86_400_000;
const NOTE = 'Alice Example moved to Acme Example as finance lead in March.';
const command = (name: string, args: string) =>
  `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`;
const session = (...said: string[]) => toCorpusText(said.flatMap((text) => [{ role: 'user' as const, text }, { role: 'assistant' as const, text: `I looked at the calendar for item ${text.length}.` }]));
const KEYED: CapabilityReport = { embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed' };

let dir: string;
let spool: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-command-text-')); spool = ensureCorpusSpoolDir(dir); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const progressOf = (full: string) => JSON.parse(readFileSync(full + '.progress', 'utf8')) as CorpusProgress;
/** The file as a build that dropped the text left it: the same records, without the mark that the text was read. */
function asReadByAnOlderBuild(full: string): void {
  const progress = progressOf(full);
  writeFileSync(full + '.progress', JSON.stringify({ ...progress, turns: progress.turns.map(({ start, end, sha256 }) => ({ start, end, sha256 })) }) + '\n');
}
function finishedByHand(name: string, text: string, ingestedAt = '2026-12-10T10:00:00.000Z'): string {
  const full = join(spool, name);
  writeFileSync(full, text);
  const progress: CorpusProgress = { version: 1, generation: 1, turns: parseCorpusTurns(text).map(({ start, end, sha256 }) => ({ start, end, sha256 })), continuation: null,
    windows_done: 1, finished: corpusFileStat(statSync(full)), totals: { inserted: 0, duplicate: 0, superseded: 0 }, entity_slugs: [], lease: null };
  writeFileSync(full + '.progress', JSON.stringify(progress) + '\n');
  writeFileSync(full + '.ingested', JSON.stringify({ ingested_at: ingestedAt, facts_inserted: 0, facts_duplicate: 0 }) + '\n');
  return full;
}
const keptAfterRetention = (full: string) => { gcCorpusTurnFiles(spool, 30 * DAY, Date.now() + 400 * DAY); return existsSync(full); };

describe('retention of a file read without the text typed after a slash command', () => {
  test('stays, and one with nothing typed after the command goes', () => {
    const note = finishedByHand('note.txt', session(command('note', NOTE)));
    const clear = finishedByHand('clear.txt', session(command('clear', ''), 'What is next?'));
    const quoted = finishedByHand('quoted.txt', session(`What does ${command('note', NOTE)} mean?`));
    expect([keptAfterRetention(note), existsSync(clear), existsSync(quoted)]).toEqual([true, false, false]);
  });

  test('stays without a progress record, and goes when it was finished before any build dropped the text', () => {
    const adopted = finishedByHand('adopted.txt', session(command('note', NOTE)));
    rmSync(adopted + '.progress');
    const before = finishedByHand('before.txt', session(command('note', NOTE)), '2026-12-06T10:00:00.000Z');
    expect([keptAfterRetention(adopted), existsSync(before)]).toEqual([true, false]);
  });

  test('stays when capture went off after an older build read it, whatever that build recorded', async () => {
    const retired = finishedByHand('retired.txt', session(command('note', NOTE)));
    await retireCorpusFile(retired);
    // Nothing but the command: the older build made no model call, so no window counts as done.
    const nothingSent = finishedByHand('nothing-sent.txt', session(command('note', NOTE)));
    writeFileSync(nothingSent + '.progress', JSON.stringify({ ...progressOf(nothingSent), windows_done: 0 }) + '\n');
    await retireCorpusFile(nothingSent);
    // Capture off and on again before the next sweep: the turns are retired without a skip reason.
    const offAndOn = finishedByHand('off-and-on.txt', session(command('note', NOTE)));
    await retireCorpusTurns(offAndOn, parseCorpusTurns(readFileSync(offAndOn, 'utf8')).map((t) => t.sha256));
    expect([keptAfterRetention(retired), existsSync(nothingSent), existsSync(offAndOn)]).toEqual([true, true, true]);
  });

  test('a file captured while capture was off goes when nothing was typed after a command', async () => {
    const off = join(spool, 'off.txt');
    writeFileSync(off, session(command('clear', ''), 'What is next?'));
    await retireCorpusFile(off);
    expect(keptAfterRetention(off)).toBe(false);
  });
});

for (const backend of testBackends()) {
  describe(`a sweep of this build (${backend})`, () => {
    let engine: BrainEngine;
    let close = async () => {};
    let sent: string[];
    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
    });
    afterAll(() => close());
    beforeEach(async () => {
      sent = [];
      await engine.setConfig('dream.synthesize.session_corpus_dir', dir);
      __setChatTransportForTests(async (request): Promise<ChatResult> => {
        sent.push(String(request.messages[0]?.content ?? ''));
        return { text: '{"facts":[]}', blocks: [], stopReason: 'end', model: 'anthropic:test-stub', providerId: 'anthropic',
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
      });
    });
    afterEach(() => __setChatTransportForTests(null));
    const sweep = () => runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 60_000, batchLimit: 20 });
    const sessionFile = () => join(spool, sessionCorpusFileName('s1', 'default'));

    test('reads the text, and the file goes at retention', async () => {
      writeFileSync(sessionFile(), session(command('note', NOTE)));
      await sweep();
      expect(sent.join('\n')).toContain(NOTE);
      expect(keptAfterRetention(sessionFile())).toBe(false);
    });

    test('does not count the text an older build dropped as read when the session goes on', async () => {
      writeFileSync(sessionFile(), session(command('note', NOTE)));
      await sweep();
      asReadByAnOlderBuild(sessionFile());
      rmSync(sessionFile() + '.ingested');
      writeFileSync(sessionFile(), session(command('note', NOTE), command('note', 'Charlie Example starts in May.')));
      sent = [];
      await sweep();
      expect(sent.join('\n')).toContain('Charlie Example');
      expect(sent.join('\n')).not.toContain(NOTE);
      expect(keptAfterRetention(sessionFile())).toBe(true);
    });

    for (const [title, older, kept] of [['an older build dropped the text there', true, true], ['this build read the text there', false, false]] as const) {
      test(`a segment whose start came from the session file: ${title}`, async () => {
        writeFileSync(sessionFile(), session(command('note', NOTE)));
        await sweep();
        if (older) asReadByAnOlderBuild(sessionFile());
        const text = session(command('note', NOTE), 'What is next?');
        const segment = join(spool, segmentFileName('s1', segmentHash(text), 'default'));
        writeFileSync(segment, text);
        sent = [];
        await sweep();
        expect(sent.join('\n')).toContain('What is next?');
        expect(sent.join('\n')).not.toContain(NOTE);
        expect(keptAfterRetention(segment)).toBe(kept);
      });
    }
  });
}
