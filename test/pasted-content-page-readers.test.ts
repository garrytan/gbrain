/**
 * #13335: text pasted into a Claude Code prompt is someone else's words (#5812). The saved session page keeps it, tags
 * included; every step that learns from the page must read it through pasted-turns.ts, so a paste never becomes the
 * user's event, take, fact or atom, and what the user typed after a long paste is read. Dream synthesis keeps the paste
 * as a source of ideas (#5812) but never as the user's words.
 *
 * Protects: each reader of a saved session page (chronicle, propose_takes, conversation facts, extract_atoms), on
 * inline, split and segmented pages; the synthesis prompt and its quote check.
 * Fails when: a reader hands a paste to its model or extractor, a long paste hides the user's words after it, or an event or
 * atom goes away because the paste's removal hid its text.
 * Seams: injected judge, extractors and chat; pages are rendered and imported as `gbrain transcripts ingest` does.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { ChatOpts, ChatResult } from '../src/core/ai/gateway.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { runChronicleExtract, type ChronicleJudge } from '../src/core/chronicle/extract-events.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { runPhaseProposeTakes } from '../src/core/cycle/propose-takes.ts';
import { __testing as synthesizeTesting } from '../src/core/cycle/synthesize.ts';
import { groundSource, verifyBody } from '../src/core/cycle/synthesize-verify.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';
import { LINKS_FENCE_BEGIN, LINKS_FENCE_END } from '../src/core/links-fence.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { isSegmentedPage } from '../src/core/page-body/page-shape.ts';
import { truthLead } from '../src/core/page-body/segment-blocks.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { carryInWindow, pasteCarriedInto, readTypedPage, pastedSpans, pastedTextRule, typedLead, typedPageText } from '../src/core/transcripts/pasted-turns.ts';
import { parseConversation } from '../src/core/conversation-parser/parse.ts';
import { splitIntoSegments, keepQuietClaimsForMessages, ownerHasSurvivingTextInSegment } from '../src/core/facts/conversation-windows.ts';
import { renderSessionParts } from '../src/core/transcripts/render.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

type Turn = { role: 'user' | 'assistant'; text: string; /** The next turn carries this one's minute. */ sameMinute?: boolean };
const TODAY = new Date().toISOString().slice(0, 10);
const PASTED = `On ${TODAY} I signed the lease for the Harbor Street office. I predict rents fall by half next year.`;
const OWN = `On ${TODAY} I moved the weekly sync to Tuesdays. I predict the beta ships in March.`;
const clock = (minute: number) => `(${TODAY} 9:0${minute} AM)`;
const paste = (body: string, id = '2830') => `<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">`;
const longPaste = (chars: number) => paste(`${PASTED}\n`.repeat(Math.ceil(chars / (PASTED.length + 1))).trimEnd());
/** `own` after a paste that quotes a table's end marker, between a begin and end marker the user typed. */
const quotedAround = (chars: number, own: string, { begin = `\`${FACTS_FENCE_BEGIN}\``, end = `\`${FACTS_FENCE_END}\``, after = ` It ends with ${end}.`, pasted = '' }: { begin?: string; end?: string; after?: string; pasted?: string } = {}) =>
  `A table starts with ${begin}. ${paste(`Its end is ${end}.\n${pasted}${`${PASTED}\n`.repeat(Math.ceil(chars / PASTED.length))}`)} ${own}.${after}`;
/** What makes the typed markers around a paste meet once it is gone, a table of its own shape in the paste included. */
const meeting = (own: string) => ({
  'two quoted table markers around a paste': {},
  'two quoted markers around a paste that holds the same table': { pasted: `\`${FACTS_FENCE_BEGIN}\`.   ${own}. It ends with \`${FACTS_FENCE_END}\`.\n` },
  'two links markers around a paste': { begin: LINKS_FENCE_BEGIN, end: LINKS_FENCE_END },
});
const reply: Turn = { role: 'assistant', text: 'Noted, thanks for the update on that.' };

for (const backend of testBackends()) describe(`[${backend}] a paste in a saved session page`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let n = 0;

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    } else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('chronicle.auto_settle_seconds', '0');
  }, 180_000);
  afterAll(() => close());

  /** One session's page(s) in a source of its own, so each reader sees only this test's pages. */
  async function saved(turns: Turn[], opts: { partBytes?: number } = {}) {
    const sourceId = `paste-${++n}`;
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
    const { parts } = renderSessionParts({
      session: {
        meta: { harness: 'claude-code', sessionId: `session-${n}`, ownerBasis: 'session_user' },
        messages: turns.map((turn, i) => ({ ...turn, timestamp: new Date(Date.parse(`${TODAY}T00:00:00.000Z`) + (turns[i - 1]?.sameMinute ? i - 1 : i) * 60_000).toISOString() })),
      },
      redactionCount: 0, imperativesFlagged: 0,
    }, { sourcePath: '', partTargetBytes: opts.partBytes ?? 20_000_000, layout: opts.partBytes ? 'split' : 'single', owner: { member: null } });
    for (const part of parts) {
      await importFromContent(engine, part.slug, part.content, { noEmbed: true, sourceId, ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code' });
    }
    return { sourceId, slugs: parts.map(part => part.slug) };
  }

  /** What every inline-page reader hands its model for one saved session, joined over its pages. */
  const readers: Record<string, (page: { sourceId: string; slugs: string[] }) => Promise<string>> = {
    async chronicle({ sourceId, slugs }) {
      const given: string[] = [];
      const judge: ChronicleJudge = async input => { given.push(input.body); return { events: [] }; };
      for (const slug of slugs) await runChronicleExtract(engine, { slug, sourceId, judge });
      return given.join('\n');
    },
    async propose_takes({ sourceId }) {
      const given: string[] = [];
      await runPhaseProposeTakes({ engine, sourceId, remote: false } as never, { extractor: async input => { given.push(input.pageBody); return []; } });
      return given.join('\n');
    },
    async conversation_facts({ sourceId, slugs }) {
      const given: string[] = [];
      for (const slug of slugs) {
        await runExtractConversationFactsCore(engine, { sourceId, slug, noEmbed: true, sleepMs: 0, extractor: async input => { given.push(input.turnText); return []; } });
      }
      return given.join('\n');
    },
    async extract_atoms({ sourceId }) {
      const given: string[] = [];
      const text = '{"atoms":[]}';
      const chat = async (opts: ChatOpts) => {
        given.push(String(opts.messages[0]?.content ?? ''));
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' } as ChatResult;
      };
      await runPhaseExtractAtoms(engine, { sourceId, _transcripts: [], _chat: chat });
      return given.join('\n');
    },
  };

  for (const [name, read] of Object.entries(readers)) {
    test(`${name}: reads what the user typed around a paste, never the paste; the page keeps both`, async () => {
      const page = await saved([
        { role: 'user', text: `Here is the email I got:\n${longPaste(600)}\n${OWN}` },
        { role: 'assistant', text: `${reply.text} A paste is stored as <pasted_content id="6">like this</pasted_content id="6">.` },
        { role: 'user', text: longPaste(300) },
        reply,
      ]);
      const given = await read(page);
      expect(given).toContain('Here is the email I got:');
      expect(given).toContain(OWN);
      expect(given).toContain('<pasted_content id="6">like this</pasted_content id="6">');
      expect(given).not.toContain('Harbor Street');
      const stored = (await engine.getPage(page.slugs[0]!, { sourceId: page.sourceId }))!;
      expect(stored.compiled_truth).toContain('Harbor Street');
      expect(stored.compiled_truth).toContain('<pasted_content id="2830">');
      expect((await engine.searchKeyword('Harbor Street lease', { sourceId: page.sourceId })).map(hit => hit.slug)).toContain(page.slugs[0]!);
    });

    test(`${name}: what the user typed after a long paste is read`, async () => {
      const given = await read(await saved([{ role: 'user', text: `${longPaste(60_000)}\n${OWN}` }, reply]));
      expect(given).toContain(OWN);
      expect(given).not.toContain('Harbor Street');
    });

    test(`${name}: an unclosed paste ends with its message`, async () => {
      const given = await read(await saved([{ role: 'user', text: `Keep this: <pasted_content id="5">\n${`${PASTED}\n`.repeat(6)}`, sameMinute: true }, { role: 'user', text: OWN }, reply]));
      expect(given).toContain('Keep this:');
      expect(given).toContain(OWN);
      expect(given).toContain(reply.text);
      expect(given).not.toContain('Harbor Street');
    });

    test(`${name}: a paste a split session spread over whole part pages`, async () => {
      const page = await saved([{ role: 'user', text: `Forwarding this. ${longPaste(140_000)}\n${OWN}` }, reply], { partBytes: 45_000 });
      expect(page.slugs.length).toBeGreaterThan(3);
      const given = await read(page);
      expect(given).toContain(OWN);
      expect(given).not.toContain('Harbor Street');
    });
  }

  test('no event, take or fact of a paste is recorded as the user\'s', async () => {
    await engine.setConfig('chronicle.activated_at', new Date().toISOString());
    const { sourceId, slugs } = await saved([{ role: 'user', text: `${longPaste(14_000)}\n${OWN}` }, reply]);
    const sentences = (text: string, re: RegExp) => [...new Set(text.match(re) ?? [])];
    await runPhaseChronicle(engine, { judge: async input => ({ events: sentences(input.body, /On \d{4}-\d\d-\d\d I [^.]+/g).map(what => ({ when: TODAY, who: [], what, kind: 'event' })) }) });
    await runPhaseProposeTakes({ engine, sourceId, remote: false } as never, { extractor: async input => sentences(input.pageBody, /I predict [^.]+/g)
      .map(claim_text => ({ claim_text, kind: 'bet' as const, holder: 'people/alice-example', weight: 0.6 })) });
    await runExtractConversationFactsCore(engine, { sourceId, slug: slugs[0]!, noEmbed: true, sleepMs: 0, extractor: async input => sentences(input.turnText, /I (?:signed|moved) [^.]+/g)
      .map(fact => ({ fact, kind: 'event', entity_slug: null, confidence: 1, notability: 'high', source: 'x', attributed_to: 'user' }) as never) });
    const events = await engine.executeRaw<{ what: string }>("SELECT frontmatter->'event'->>'what' AS what FROM pages WHERE source_id=$1 AND type='event' AND deleted_at IS NULL", [sourceId]);
    expect(events.map(row => row.what)).toEqual([`On ${TODAY} I moved the weekly sync to Tuesdays`]);
    expect((await engine.executeRaw<{ c: string }>('SELECT claim_text AS c FROM take_proposals WHERE source_id=$1 AND claim_text LIKE $2', [sourceId, 'I predict%'])).map(row => row.c)).toEqual(['I predict the beta ships in March']);
    expect((await engine.executeRaw<{ f: string }>("SELECT fact AS f FROM facts WHERE source_id=$1 AND fact NOT LIKE 'EXTRACTION%'", [sourceId])).map(row => row.f)).toEqual(['I moved the weekly sync to Tuesdays']);
  });

  test('--force withdraws the facts an earlier release recorded from a paste and keeps what the user typed', async () => {
    const { sourceId, slugs } = await saved([{ role: 'user', text: `${longPaste(600)}\n${OWN}` }, reply]);
    const run = (force: boolean, facts: (text: string) => string[]) => runExtractConversationFactsCore(engine, { sourceId, slug: slugs[0]!, force, noEmbed: true, sleepMs: 0,
      extractor: async input => facts(input.turnText).map(fact => ({ fact, kind: 'event', entity_slug: null, confidence: 1, notability: 'high', source: 'x', attributed_to: 'user' }) as never) });
    const active = async () => (await engine.executeRaw<{ f: string }>("SELECT fact AS f FROM facts WHERE source_id=$1 AND expired_at IS NULL AND fact NOT LIKE 'EXTRACTION%' ORDER BY fact", [sourceId])).map(row => row.f);
    await run(false, () => ['I moved the weekly sync to Tuesdays', 'I signed the lease for the Harbor Street office']);
    expect(await active()).toHaveLength(2);
    await run(true, text => text.match(/I (?:signed|moved) [^.]+/g) ?? []);
    expect(await active()).toEqual(['I moved the weekly sync to Tuesdays']);
  });

  test('short typed text beside a paste is judged, so the events it stands for stay', async () => {
    await engine.setConfig('chronicle.activated_at', new Date().toISOString());
    const sourceId = `paste-${++n}`, slug = 'notes/sync', what = `On ${TODAY} I moved the sync to Tuesday`;
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
    const cycle = async (body: string) => {
      await importFromContent(engine, slug, `---\ntype: conversation\ntitle: Sync\ndate: ${TODAY}\n---\n\n${body}\n`, { noEmbed: true, sourceId, ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code' });
      for (let i = 0; i < 2; i++) await runPhaseChronicle(engine, { judge: async input => ({ events: input.body.includes(what) ? [{ when: TODAY, who: [], what, kind: 'event' }] : [] }) });
      return (await engine.executeRaw<{ what: string }>("SELECT frontmatter->'event'->>'what' AS what FROM pages WHERE source_id=$1 AND type='event' AND deleted_at IS NULL", [sourceId])).map(row => row.what);
    };
    const context = 'Background for the team, copied from the long planning document we wrote together last spring.';
    expect(await cycle(`**User** ${clock(1)}: ${what}. ${context}`)).toEqual([what]);
    expect(await cycle(`**User** ${clock(1)}: ${what}. ${paste(context)}`)).toEqual([what]);
  });

  for (const route of ['the cycle', 'a direct run'] as const) for (const markers of ['one quoted table marker', ...Object.keys(meeting(''))]) {
    test(`beside a paste, an event stays when ${markers} would hide its text from the judge, on ${route}`, () => managedBrain(async b => {
      const slug = 'conversations/marker', first = `On ${TODAY} I opened the plan`, second = `On ${TODAY} I moved the weekly sync to Tuesdays`;
      await b.engine.setConfig('chronicle.auto_settle_seconds', '0');
      const judge: ChronicleJudge = async input => ({ events: (input.body.match(/On \d{4}-\d\d-\d\d I [^.]+/g) ?? []).map(what => ({ when: TODAY, who: [], what, kind: 'event' })) });
      const events = async (text: string, by: 'the cycle' | 'a direct run' = route) => {
        const expected_revision = (await b.engine.readPageSnapshot(slug, { sourceId: 'default' }))?.revision;
        await operationsByName.put_page!.handler(b.ctx, { slug, content: `---\ntype: conversation\ntitle: Sync\ndate: ${TODAY}\n---\n\n**User** ${clock(1)}: ${first}. ${text}\n`, ...(expected_revision ? { expected_revision } : {}) });
        await b.engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second', decided_at=now()-interval '1 hour' WHERE next_attempt_at IS NOT NULL");
        if (by === 'the cycle') await runPhaseChronicle(b.engine, { judge });
        else await runChronicleExtract(b.engine, { slug, sourceId: 'default', judge });
        return (await b.engine.executeRaw<{ what: string }>("SELECT frontmatter->'event'->>'what' AS what FROM pages WHERE type='event' AND deleted_at IS NULL ORDER BY 1")).map(row => row.what);
      };
      const markerInPaste = paste(`A table starts with \`${FACTS_FENCE_BEGIN}\` on its own line.\n${PASTED}`);
      // Only the cycle's own events are a later run's to replace.
      expect(await events(`${markerInPaste}\n${second}.`, 'the cycle')).toEqual([second, first]);
      // Around a paste: on the stored page the typed marker ends in the paste; without the paste it would meet the typed end after the event.
      expect(await events(markers === 'one quoted table marker' ? `${longPaste(300)}\nA table starts with \`${FACTS_FENCE_BEGIN}\`.\n${second}.` : quotedAround(300, second, meeting(second)[markers as keyof ReturnType<typeof meeting>]))).toEqual([second, first]);
    }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined }), 120_000);
  }

  test('on a page stored in segments, an event stays when quoted table markers around a paste hide its text from the judge', async () => {
    await engine.setConfig('chronicle.activated_at', new Date().toISOString());
    await engine.setConfig('pages.segmented_storage', 'on');
    try {
      const sourceId = `paste-${++n}`, slug = 'notes/long', first = `On ${TODAY} I opened the plan`, second = `On ${TODAY} I moved the weekly sync to Tuesdays`;
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
      const events = async (text: string) => {
        await importFromContent(engine, slug, `---\ntype: conversation\ntitle: Sync\ndate: ${TODAY}\n---\n\n**User** ${clock(1)}: ${first}. ${text}\n`, { noEmbed: true, sourceId, ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code' });
        expect(isSegmentedPage((await engine.getPage(slug, { sourceId }))!)).toBe(true);
        await runPhaseChronicle(engine, { judge: async input => ({ events: (input.body.match(/On \d{4}-\d\d-\d\d I [^.]+/g) ?? []).map(what => ({ when: TODAY, who: [], what, kind: 'event' })) }) });
        return (await engine.executeRaw<{ what: string }>("SELECT frontmatter->'event'->>'what' AS what FROM pages WHERE source_id=$1 AND type='event' AND deleted_at IS NULL ORDER BY 1", [sourceId])).map(row => row.what);
      };
      expect(await events(`${longPaste(1_300_000)} ${second}.`)).toEqual([second, first]);
      expect(await events(quotedAround(1_300_000, second))).toEqual([second, first]);
    } finally {
      await engine.setConfig('pages.segmented_storage', 'off');
    }
  }, 120_000);

  for (const markers of ['one quoted table marker beside a paste', ...Object.keys(meeting(''))]) {
    test(`an atom stays when ${markers} would hide its text from the model`, async () => {
      const sourceId = `paste-${++n}`, slug = 'conversations/marker', first = `On ${TODAY} I opened the plan`, second = `On ${TODAY} I moved the weekly sync to Tuesdays`;
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
      const chat = async (opts: ChatOpts) => {
        const own = String(opts.messages[0]?.content ?? '').match(/On \d{4}-\d\d-\d\d I [^.]+/g) ?? [];
        const text = JSON.stringify({ atoms: [...new Set(own)].map(title => ({ title, atom_type: 'insight', body: `${title}, and that is the whole of it.`, source_quote: title })) });
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' } as ChatResult;
      };
      const atoms = async (text: string) => {
        await importFromContent(engine, slug, `---\ntype: conversation\ntitle: Sync\ndate: ${TODAY}\n---\n\n**User** ${clock(1)}: ${first}. ${text}\n`, { noEmbed: true, sourceId, ingested_via: 'cli:transcripts-ingest', source_kind: 'transcript:claude-code' });
        await runPhaseExtractAtoms(engine, { sourceId, _transcripts: [], _chat: chat });
        return (await engine.executeRaw<{ title: string }>("SELECT title FROM pages WHERE source_id=$1 AND type='atom' AND deleted_at IS NULL ORDER BY 1", [sourceId])).map(row => row.title);
      };
      expect(await atoms(`${longPaste(600)} ${second}.`)).toEqual([second, first]);
      expect(await atoms(quotedAround(600, second, { after: markers.startsWith('one') ? '' : undefined, ...meeting(second)[markers as keyof ReturnType<typeof meeting>] }))).toEqual([second, first]);
    });
  }

  test('a paste that runs from a part stored in segments into the next part, stored either way', async () => {
    await engine.setConfig('chronicle.activated_at', new Date().toISOString());
    await engine.setConfig('pages.segmented_storage', 'on');
    try {
      for (const tail of [200_000, 1_300_000]) {
        const page = await saved([{ role: 'user', text: `${longPaste(1_400_000 + tail)}\n${OWN}` }, reply], { partBytes: 1_400_000 });
        const pages = await Promise.all(page.slugs.map(slug => engine.getPage(slug, { sourceId: page.sourceId })));
        expect(pages.map(p => isSegmentedPage(p!))).toEqual([true, tail > 1_000_000]);
        const given: string[] = [];
        await runPhaseChronicle(engine, { judge: async input => { given.push(input.body); return { events: [] }; } });
        for (const slug of page.slugs) await runExtractConversationFactsCore(engine, { sourceId: page.sourceId, slug, noEmbed: true, sleepMs: 0, extractor: async input => { given.push(input.turnText); return []; } });
        expect(given.filter(text => text.includes(OWN))).toHaveLength(2);
        expect(given.join('\n')).not.toContain('Harbor Street');
      }
    } finally {
      await engine.setConfig('pages.segmented_storage', 'off');
    }
  }, 120_000);

  test('a long message repeated at the top of a part stored in segments does not hide the paste that part goes on with', async () => {
    await engine.setConfig('chronicle.activated_at', new Date().toISOString());
    await engine.setConfig('pages.segmented_storage', 'on');
    try {
      for (const chars of [16_000, 150_000]) {
        const page = await saved([{ role: 'user', text: `My short note. ${paste('x '.repeat(chars / 2))}`, sameMinute: true },
          { role: 'user', text: `Mine. <pasted_content id="7">\n${`${PASTED}\n`.repeat(9_000)}${'L'.repeat(1_150_000 - chars)}\n${`${PASTED}\n`.repeat(20)}</pasted_content id="7">\n${OWN}` }, reply], { partBytes: 1_200_000 });
        const last = (await engine.getPage(page.slugs.at(-1)!, { sourceId: page.sourceId }))!;
        expect(isSegmentedPage(last)).toBe(true);
        expect(await truthLead(engine, Number(last.id), 2_000)).toContain('My short note.');
        const given: string[] = [];
        await runPhaseChronicle(engine, { judge: async input => { if (page.slugs.includes(input.slug)) given.push(input.body); return { events: [] }; } });
        for (const slug of page.slugs) await runExtractConversationFactsCore(engine, { sourceId: page.sourceId, slug, noEmbed: true, sleepMs: 0, extractor: async input => { given.push(input.turnText); return []; } });
        expect(given.join('\n')).not.toContain('Harbor Street');
        expect(given.filter(text => text.includes(OWN)).length).toBeGreaterThanOrEqual(2);
      }
    } finally {
      await engine.setConfig('pages.segmented_storage', 'off');
    }
  }, 120_000);

  test('a page stored in segments: the chronicle and conversation facts read past a paste of many segments', async () => {
    await engine.setConfig('chronicle.activated_at', new Date().toISOString());
    await engine.setConfig('pages.segmented_storage', 'on');
    try {
      const page = await saved([{ role: 'user', text: `${longPaste(1_500_000)}\n${OWN}` }, reply]);
      expect(isSegmentedPage((await engine.getPage(page.slugs[0]!, { sourceId: page.sourceId }))!)).toBe(true);
      const events: string[] = [];
      await runPhaseChronicle(engine, { judge: async input => { if (input.slug === page.slugs[0]) events.push(input.body); return { events: [] }; } });
      const calls: string[] = [];
      await runExtractConversationFactsCore(engine, { sourceId: page.sourceId, slug: page.slugs[0]!, noEmbed: true, sleepMs: 0, extractor: async input => { calls.push(input.turnText); return []; } });
      expect(calls).toHaveLength(1);
      for (const given of [events.join('\n'), calls.join('\n')]) {
        expect(given).toContain(OWN);
        expect(given).not.toContain('Harbor Street');
      }
    } finally {
      await engine.setConfig('pages.segmented_storage', 'off');
    }
  });
});

const at = (minute: number) => `(2026-10-01 9:0${minute} AM)`;
const page = (...lines: string[]) => lines.join('\n\n');

describe('typedPageText', () => {
  test('text the user typed is kept, however much it looks like a paste', () => {
    const typed = [
      'My plan:\n```ts\nconst a = "<div>x</div>";\n```\nThen we ship.',
      'I decided to move the sync. '.repeat(3_000).trim(),
      'Why does <pasted_content> show up in my pages?',
      'My page ends with </pasted_content id="6"> and I want that gone.',
      '<pasted_contents id="1">not the tag</pasted_contents>',
      '> quoted line\n> another\n\nFrom: me\nSubject: my own draft',
    ];
    for (const text of typed) {
      const body = page(`**User** ${at(1)}: ${text}`, `**Assistant** ${at(2)}: ok`);
      expect(typedPageText(body)).toBe(body);
    }
    const note = 'A note about <pasted_content id="1">the tag</pasted_content id="1"> with no messages.\n';
    expect(typedPageText(note)).toBe(note);
  });

  test('a paste goes, the words around it stay apart, and a message that was only a paste leaves no turn', () => {
    const body = page(`**User** ${at(1)}: before ${paste('x')} after`, `**Assistant** ${at(2)}: ok`, `**User** ${at(3)}: ${paste('y')}`, `**Claude** ${at(4)}: ${paste('z')} mine`);
    const typed = typedPageText(body);
    expect(typed).toMatch(/before\s+after\n\n\*\*Assistant/);
    expect(typed).not.toContain('9:03');
    expect(typed).toEndWith('mine');
    expect(typed).not.toMatch(/\bz\b|pasted_content/);
  });

  test('an unclosed paste does not swallow the user\'s next message in the same minute, with or without a reply between', () => {
    for (const between of [[`**Assistant** ${at(1)}: ok`], []]) {
      const body = page(`**User** ${at(1)}: <pasted_content id="1">\ncut off`, ...between, `**User** ${at(1)}: my own words`);
      expect(typedPageText(body)).toContain('my own words');
      expect(typedPageText(body)).not.toContain('cut off');
    }
  });

  test('the typed lead of a body read in blocks equals the start of the whole typed text, wherever the blocks are cut', () => {
    const body = page('intro', `**User** ${at(1)}: a\n${paste('one\ntwo\nthree')}\nb`, `**Assistant** ${at(2)}: ok`, `**User** ${at(3)}: ${paste('four')}\nc`);
    const lines = body.split(/(?<=\n)/);
    for (let cut = 1; cut < lines.length; cut++) {
      const lead = typedLead(10_000);
      lead.push(lines.slice(0, cut).join(''));
      lead.push(lines.slice(cut).join(''));
      expect(lead.end()).toBe(typedPageText(body));
    }
    const short = typedLead(8);
    short.push(body);
    expect(short.end()).toBe(typedPageText(body).slice(0, 8));
  });
});

describe('pasteCarriedInto', () => {
  const parts = (bodies: string[]) => ({ getPage: async (slug: string) => {
    const part = slug === 's' ? 1 : Number(/-p(\d+)$/.exec(slug)?.[1]);
    const body = bodies[part - 1];
    return body === undefined ? null : { slug, compiled_truth: body, frontmatter: {} } as never;
  } }) as unknown as BrainEngine;
  const typed = async (bodies: string[]) => readTypedPage(parts(bodies), { slug: `s-p${bodies.length}` }, bodies.at(-1)!);
  const into = async (bodies: string[]) => (await pasteCarriedInto(parts(bodies), { slug: `s-p${bodies.length}` }, bodies.at(-1)!))?.at ?? null;
  const open = `**User** ${at(1)}: mine <pasted_content id="1">\nx`;
  const middle = `**User** ${at(1)}: y`;

  test('a piece is found through untagged parts and after a repeated message', async () => {
    expect(await into([open, middle, middle])).toBe(0);
    expect(await into([page(`**Assistant** ${at(0)}: ok`, open), page(`**Assistant** ${at(0)}: ok`, middle)])).toBe(1);
  });
  test('typed text is never taken for a piece', async () => {
    expect(await into([`**User** ${at(1)}: ${paste('x')} typed`, middle])).toBeNull();
    expect(await into([middle, middle])).toBeNull();
    expect(await into([open, `**User** ${at(2)}: a new message`])).toBeNull();
  });
  test('without the part before it, a closing tag alone still marks a piece', async () => {
    expect(await pasteCarriedInto(parts([]), { slug: 's-p2' }, `**User** ${at(1)}: y </pasted_content id="1"> mine`)).toMatchObject({ at: 0, before: '<pasted_content id="">' });
  });
  test('an indented line, a tag cut in two and a new message in the same minute at the cut', async () => {
    expect(await typed([open, page(`**User** ${at(1)}:     indented();\n</pasted_content id="1"> mine`)])).toBe(`**User** ${at(1)}: mine`);
    expect(await typed([`${open}\n</pasted_c`, `**User** ${at(1)}: ontent id="1"> mine`])).toBe(`**User** ${at(1)}: mine`);
    expect(await typed([`**User** ${at(1)}: mine <pasted_con`, `**User** ${at(1)}: tent id="1">\ny\n</pasted_content id="1"> too`])).toBe(`**User** ${at(1)}: too`);
  });

  const rendered = (texts: string[], partBytes: number, answer = 'ok') => {
    const { parts: made } = renderSessionParts({ session: { meta: { harness: 'claude-code', sessionId: 's', ownerBasis: 'session_user' },
      messages: [...texts.map(text => ({ role: 'user' as const, text, timestamp: '2026-10-01T09:01:00.000Z' })), { role: 'assistant' as const, text: answer, timestamp: '2026-10-01T09:02:00.000Z' }] },
    redactionCount: 0, imperativesFlagged: 0 }, { sourcePath: '', partTargetBytes: partBytes, layout: 'split', owner: { member: null } });
    return made.map((part, i) => ({ slug: i ? `s-p${i + 1}` : 's', compiled_truth: part.content.replace(/^---\n[\s\S]*?\n---\n/, '').trim(), frontmatter: {} }));
  };
  const typedPages = async (texts: string[], partBytes: number) => {
    const pages = rendered(texts, partBytes);
    const engine = { getPage: async (slug: string) => pages.find(p => p.slug === slug) ?? null } as unknown as BrainEngine;
    const read = [];
    for (const p of pages) {
      const carry = await pasteCarriedInto(engine, p, p.compiled_truth);
      read.push({ page: await readTypedPage(engine, p, p.compiled_truth),
        windows: splitIntoSegments(parseConversation(p.compiled_truth).messages, { pasteCarry: carry }).flatMap(segment => segment.messages.map(m => m.text)).join('\n') });
    }
    return { pages, page: read.map(r => r.page).join('\n'), windows: read.map(r => r.windows).join('\n') };
  };

  test('a cut at any character of either tag, read from the page and from its conversation windows', async () => {
    const text = `Before it. ${paste('SOMEONE wrote this. '.repeat(30), '7')} After it, typed.`;
    const head = `**User** ${at(1)}: `.length + 2;
    const opens = text.indexOf('<pasted_content');
    const closes = text.indexOf('</pasted_content');
    for (const [from, to] of [[opens, opens + 25], [closes, closes + 27]] as const) for (let cut = from; cut <= to; cut++) {
      const padded = 'x'.repeat(Math.max(0, 1_200 - cut)) + text.replace(/\n/g, ' ');
      const { pages, page: whole, windows } = await typedPages([padded], head + Math.max(1_200, cut));
      expect(pages).toHaveLength(2);
      for (const read of [whole, windows]) {
        expect(`${cut}: ${read.includes('SOMEONE')}`).toBe(`${cut}: false`);
        expect(`${cut}: ${read.includes('it, typed.')}`).toBe(`${cut}: true`);
      }
    }
  });

  test('the last piece of an unclosed paste with a reply after it is still the paste', async () => {
    const { pages, page: whole, windows } = await typedPages([`mine <pasted_content id="1">\n${'SOMEONE wrote this line.\n'.repeat(300)}`], 5_000);
    expect(pages).toHaveLength(2);
    expect(pages[1]!.compiled_truth).toContain('**Assistant**');
    expect(whole).toContain('mine');
    for (const read of [whole, windows]) expect(read).not.toContain('SOMEONE');
  });

  test('whitespace storage drops at the cut does not turn the rest of a paste into the user\'s words', async () => {
    const claim = 'I signed the Harbor Street lease.';
    const start = 'mine <pasted_content id="1">\n';
    for (const [spaces, end] of [[0, ''], [65, ''], [130, ''], [4_000, ''], [130, '\n</pasted_content id="1"> too']] as const) {
      const room = 5_000 - 2 - `**User** ${at(1)}: `.length;
      const { pages, page: whole, windows } = await typedPages([`${start}${'x'.repeat(room - start.length - spaces)}${' '.repeat(spaces)}\n${claim}${end}`], 5_000);
      expect(pages).toHaveLength(2);
      expect(pages[1]!.compiled_truth).toContain(claim);
      for (const read of [whole, windows]) {
        expect(`${spaces}: ${read.includes(claim)}`).toBe(`${spaces}: false`);
        expect(read.includes('too')).toBe(end !== '');
      }
    }
  });

  test('a message sent in the same minute before the cut one and repeated on the next part is not taken for its rest', async () => {
    const lines = 'SOMEONE wrote this line.\n'.repeat(14) + 'L'.repeat(4_700) + '\nSOMEONE ends it.';
    const { pages, page: whole, windows } = await typedPages(['My short note.', `mine <pasted_content id="1">\n${lines}\n</pasted_content id="1"> too`], 5_000);
    expect(pages[1]!.compiled_truth.match(/\*\*User\*\*/g)).toHaveLength(2);
    for (const read of [whole, windows]) {
      expect(read).toContain('My short note.');
      expect(read).toContain('too');
      expect(read).not.toContain('SOMEONE');
    }
  });

  test('read from the page\'s newest window, only the message that continues a paste loses it', () => {
    const rest = `**User** ${at(1)}: SOMEONE wrote this.\n</pasted_content id="1"> too`;
    const carry = { at: 1, before: 'mine <pasted_content id="1">\nx', text: 'SOMEONE wrote this.\n</pasted_content id="1"> too' };
    const note = `**User** ${at(1)}: My short note.`;
    const later = `**User** ${at(3)}: My next message.`;
    const read = (window: string) => {
      const { messages } = parseConversation(window);
      return splitIntoSegments(messages, { pasteCarry: carryInWindow(carry, messages) }).flatMap(segment => segment.messages.map(m => m.text)).join('\n');
    };
    for (const window of [page(note, rest, later), page('the end of the note', rest, later), page(rest, later)]) {
      expect(read(window)).toContain('too');
      expect(read(window)).not.toContain('SOMEONE');
      expect(read(window)).toContain('My next message.');
    }
    expect(read(page(note, rest, later))).toContain('My short note.');
    expect(read(page(later, `**User** ${at(4)}: My last message.`))).toBe('My next message.\nMy last message.');
  });

  test('a Facts section gbrain wrote after an unclosed paste stays, and one inside a paste goes', () => {
    const section = `## Facts\n\n${FACTS_FENCE_BEGIN}\n| # | claim |\n|---|---|\n| 1 | Alice rents the harbor office |\n${FACTS_FENCE_END}`;
    const open = `**User** ${at(1)}: mine <pasted_content id="1">\nSOMEONE wrote this.`;
    expect(typedPageText(page(open, section))).toContain(section);
    expect(typedPageText(page(open, section))).not.toContain('SOMEONE');
    expect(typedPageText(`${page(open, section)}\n</pasted_content id="1"> too`)).toBe(`**User** ${at(1)}: mine   too`);
  });

  test('after an unclosed paste at the end of a part, a new message in the same minute is left out rather than risk the paste; one a minute later is read', async () => {
    const unclosed = `**User** ${at(1)}: mine <pasted_content id="1">\nSOMEONE wrote this.`;
    expect(await typed([unclosed, `**User** ${at(1)}: My next message.`])).toBe('');
    expect(await typed([unclosed, `**User** ${at(2)}: My next message.`])).toContain('My next message.');
    expect(await typed([unclosed, page(unclosed, `**User** ${at(1)}: My next message.`)])).toBe(`**User** ${at(1)}: My next message.`);
  });
});

describe('conversation windows', () => {
  const message = (speaker: string, minute: number, text: string) => ({ speaker, timestamp: `2026-10-01T09:0${minute}:00Z`, text });
  test('a keep-quiet cue inside a paste still narrows what the assistant restates from it', () => {
    const [segment] = splitIntoSegments([message('User', 1, paste('Keep this quiet: the Harbor lease ends in May.')), message('Assistant', 2, 'The Harbor lease ends in May.')]);
    expect(segment!.messages[0]!.text).toBe('');
    expect(keepQuietClaimsForMessages(segment!.messages).some(claim => claim.has('harbor') && claim.has('lease'))).toBe(true);
  });
  test('a turn that was only a paste is not the owner speaking, whatever the noise scrubber mode', () => {
    const [segment] = splitIntoSegments([message('User', 1, paste('x')), message('Assistant', 2, 'ok')]);
    for (const mode of ['on', 'off', 'shadow'] as const) expect(ownerHasSurvivingTextInSegment({ label: 'User' }, segment!, mode)).toBe(false);
  });
});

describe('dream synthesis', () => {
  const QUOTE = 'every tool should disappear into the work';
  const MINE = 'our tools should ask fewer questions';
  const prompt = (text: string, before = '') => synthesizeTesting.buildSynthesisPrompt({ filePath: '/s.txt', basename: 's', contentHash: 'abcdef123456', content: text, inferredDate: '2026-10-01' },
    text, 0, 1, '', 'wiki', '', '', [], undefined, undefined, 'agentic', '2026-10-01', false, false,
    pastedTextRule(before + text, before ? [before, text] : [text], before ? 1 : 0, 8));

  test('the prompt keeps the paste and says someone else wrote it; without a paste it is unchanged', () => {
    const pasted = prompt(`**User** ${at(1)}: ${paste(QUOTE)} ${MINE}`);
    expect(pasted).toContain(QUOTE);
    expect(pasted).toContain('written by SOMEONE ELSE');
    expect(prompt('**User**: plain')).not.toContain('SOMEONE ELSE');
    expect(prompt('middle of a paste', `**User** ${at(1)}: <pasted_content id="1">\nx\n`)).toContain('STARTS inside such a block');
  });

  for (const [format, content] of [
    ['a saved page', page(`**User** ${at(1)}: ${paste(`User: ${QUOTE}`)}\n${MINE}`, `**Assistant** ${at(2)}: ok`)],
    ['a corpus file', `[user]\n${paste(QUOTE)}\n${MINE}\n\n[assistant]\nok\n`],
    ['a corpus file, the paste a transcript with labels of its own', `[user]\n${paste(`**User** ${at(1)}: hello\n[user]\n${QUOTE}\n[assistant]\nfine`)}\n${MINE}\n\n[assistant]\nok\n`],
    ['a saved page whose speaker label is too long for a mention', page(`**${'Alice Example '.repeat(5).trim()}** ${at(1)}: ${paste(`User: ${QUOTE}`)}`, `**User** ${at(2)}: ${MINE}`)],
  ] as const) test(`a pasted quote given as the user's is refused, the user's own passes (${format})`, () => {
    const source = groundSource('s.txt', content);
    const failures = (body: string) => Object.entries(verifyBody(body, [source]).failures).filter(([, n]) => n > 0).map(([name]) => name);
    expect(failures(`The user said "${QUOTE}".`)).toEqual(['speaker_mismatch']);
    expect(failures(`The user said "${MINE}".`)).toEqual([]);
    expect(failures(`A pasted article argues "${QUOTE}".`)).toEqual([]);
    expect(pastedSpans(content).map(span => content.slice(span.textStart, span.textEnd).trim())).toEqual([expect.stringContaining(QUOTE)]);
  });
});
