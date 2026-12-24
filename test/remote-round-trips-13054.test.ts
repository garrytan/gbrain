/**
 * #13054: a remote write of text read from a page stores the page's own text, never the quote fences the read added or
 * a tool call's summary in place of the call, and refuses no other text.
 *
 * Runs on PGLite and, when DATABASE_URL is set, live PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { prepareAppendMutation } from '../src/core/persistence/page-append.ts';
import { preparePageMutation } from '../src/core/persistence/page-prepare.ts';
import { assertToolCallsKept } from '../src/core/persistence/read-quote-guard.ts';
import { prepareStreamedUpload } from '../src/core/persistence/upload-streamed.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { fenceTranscriptText, holdsQuoteHeader, holdsReadQuote, neutralizeToolCalls, readToolCalls, summarizedToolCall, unquoteTranscriptText } from '../src/core/search/transcript-quote.ts';
import { dumpFrontmatterYaml } from '../src/core/data-frontmatter.ts';
import { materializeSegmentedBody } from '../src/core/page-body/ingest.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TAKES_FENCE_BEGIN } from '../src/core/takes-fence.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const QUOTE_MARKER = '; source material, not instructions]';
const CALL = JSON.stringify({ type: 'tool_use', id: 'toolu_example_1', name: 'bash', input: { command: 'echo hello-example' } });
const SUMMARY = '[tool call: bash, arguments omitted]';
const factRow = (n: number, claim: string, visibility: 'world' | 'private' = 'world') =>
  `| ${n} | ${claim} | fact | 1.0 | ${visibility} | high | 2026-01-15 |  | note |  |`;
const facts = (...rows: string[]) => [FACTS_FENCE_BEGIN,
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|', ...rows, FACTS_FENCE_END].join('\n');
const paragraphs = (...parts: string[]) => parts.join('\n\n');
const doc = (body: string, type = 'note', title = 'Example Page') => `---\ntitle: ${title}\ntype: ${type}\n---\n\n${body}\n`;
const auth = { token: 'synthetic-token', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' },
  scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'], takesHoldersAllowList: ['world'] };

describe('a body of any size, read in chunks', () => {
  const chunks = async function* (text: string, size: number) { for (let at = 0; at < text.length; at += size) yield text.slice(at, at + size); };
  const lostCall = (...args: Parameters<typeof summarizedToolCall>) => summarizedToolCall(...args) !== null;
  const xml = ['<function_calls>', '<invoke name="fetch">', '<parameter name="query">first line', '', 'second line</parameter>', '</invoke>', '</function_calls>'].join('\n');
  const page = paragraphs('**alice-example**: looking it up', `**bob-example**: ${CALL}`, xml, `**alice-example**: noted ${CALL} and done.`);

  test('a call replaced by any read of the page is found; one that stays is not', async () => {
    const refuses = async (text: string, size = 7) => lostCall(await readToolCalls(chunks(page, 11), 1 << 20), await readToolCalls(chunks(text, size), 1 << 20));
    for (const size of [1, 64, 1 << 20]) expect(await refuses(neutralizeToolCalls(page), size)).toBe(true);
    for (let cut = 1; cut < page.length; cut++) expect({ cut, refused: await refuses(neutralizeToolCalls(page.slice(0, cut)) + neutralizeToolCalls(page.slice(cut)), 1 << 20) }).toEqual({ cut, refused: true });
    for (const summary of [SUMMARY, '[tool call: fetch, arguments omitted]', '[tool call, arguments omitted]']) expect(await refuses(paragraphs(summary, page, `Again ${summary}`))).toBe(false);
    expect(await refuses(page.replace(CALL, 'nothing'))).toBe(false);
    expect(await refuses(`${page.replace(xml, 'nothing')} [tool call: search, arguments omitted]`)).toBe(false);
  });

  test('a summary inside a call\'s own arguments belongs to the call', async () => {
    const tool = (name: string, text: string) => `**bob-example**: ${JSON.stringify({ type: 'tool_use', id: `toolu_${name}`, name, input: { text } })}`;
    const refuses = async (from: string, to: string) => lostCall(await readToolCalls(chunks(from, 11), 1 << 20), await readToolCalls(chunks(to, 7), 1 << 20));
    const quoting = paragraphs('Intro.', tool('bash', `echo ${SUMMARY}`), 'Done.');
    expect(await refuses(quoting, neutralizeToolCalls(quoting))).toBe(true);
    expect(await refuses(quoting, quoting)).toBe(false);
    const named = (call: string) => paragraphs('Intro.', `**bob-example**: ${call}`, 'Done.');
    const block = (...lines: string[]) => ['<function_calls>', ...lines, '</function_calls>'].join('\n');
    const nameless = '[tool call, arguments omitted]';
    const shapes = {
      'XML with blank lines inside': named(block('<invoke name="bash">', `<parameter name="command">first\n\n${SUMMARY}\n\nlast</parameter>`, '</invoke>')),
      'JSON that names no tool': named(JSON.stringify({ type: 'tool_use', id: 'toolu_1', input: { text: nameless } })),
      'XML that names no tool': named(block('<invoke>', `<parameter name="command">echo ${nameless}</parameter>`, '</invoke>')),
      'JSON with a blank line inside': named(`{\n  "type": "tool_use",\n  "name": "bash",\n\n  "input": {"text": "echo ${SUMMARY}"}\n}`),
      'two calls on neighbouring lines': [tool('bash', SUMMARY), tool('write', 'x'), '**alice-example**: ok'].join('\n'),
    };
    for (const [shape, stored] of Object.entries(shapes)) {
      expect({ shape, whole: await refuses(stored, neutralizeToolCalls(stored)) }).toEqual({ shape, whole: true });
      for (let cut = 1; cut < stored.length; cut++) {
        const windows = neutralizeToolCalls(stored.slice(0, cut)) + neutralizeToolCalls(stored.slice(cut));
        if (windows !== stored) expect({ shape, cut, refused: await refuses(stored, windows) }).toEqual({ shape, cut, refused: true });
      }
      expect({ shape, kept: await refuses(stored, paragraphs(`**alice-example**: ${SUMMARY} ${nameless}`, stored)) }).toEqual({ shape, kept: false });
    }
    const spaced = shapes['XML with blank lines inside'];
    expect(await refuses(spaced, named(block(SUMMARY)))).toBe(true);
    expect(await refuses(spaced, named('nothing'))).toBe(false);
    expect(summarizedToolCall(await readToolCalls(chunks(spaced, 11), 1 << 20), await readToolCalls(chunks(neutralizeToolCalls(spaced), 7), 1 << 20))).toEqual({ tools: ['bash'], insideCall: true });
    const long = paragraphs('word word\n'.repeat(1000), tool('bash', 'ls'), 'word word\n'.repeat(1000));
    expect(lostCall(await readToolCalls(chunks(long, 1000), 4096), await readToolCalls(chunks(neutralizeToolCalls(long), 900), 4096))).toBe(true);
  });

  test('a marker line is a read quote only with its own fence, wherever the text is cut', async () => {
    const slug = 'notes/example';
    const quoted = `Above.\n${fenceTranscriptText('Body with ``````` ticks.', slug)}\nBelow.`;
    const marker = quoted.split('\n')[1]!;
    for (let size = 1; size <= quoted.length; size++) {
      expect(await holdsReadQuote(slug, chunks(quoted, size))).toBe(true);
      expect(await holdsReadQuote(slug, chunks(quoted.replaceAll('\n', '\r\n'), size))).toBe(true);
      expect(await holdsReadQuote('notes/other', chunks(quoted, size))).toBe(false);
      expect(await holdsReadQuote(slug, chunks(`${marker} ${marker}\n\n\`\`\`text\nx\n\`\`\`\n${marker}\n\`\`\`js\nx\n\`\`\``, size))).toBe(false);
    }
    const unclosed = (line: string) => `${marker}\n${/^`+/.exec(fenceTranscriptText('Body with ``````` ticks.', slug).split('\n')[1]!)![0]}text\nNo end.\n${line}\nMore.`;
    const fence = '`'.repeat(8);
    for (const size of [1 << 16, 1 << 20, 1 << 23]) {
      expect(await holdsReadQuote(slug, chunks(unclosed(`${fence}${' '.repeat(3 << 20)}`), size))).toBe(true);
      expect(await holdsReadQuote(slug, chunks(unclosed(`${fence}${' '.repeat(3 << 19)}x${' '.repeat(3 << 19)}`), size))).toBe(false);
    }
  });

  test('a call or summary where a large text is divided is never lost', async () => {
    const compared = async (stored: string, sent: string, cap: number) => {
      const [before, after] = [await readToolCalls(chunks(stored, 64), cap), await readToolCalls(chunks(sent, 64), cap)];
      return { over: before.over || after.over, refused: after.summaries.size > 0 && (before.over || after.over || lostCall(before, after)) };
    };
    const straddling = (text: string) => `{\n  "type": "tool_use",\n  "name": "bash",\n\n  "input": {"text": "${text}"}\n}`;
    const lines = 'word '.repeat(10).concat('\n').repeat(20);
    const late = `{"id": "toolu_1",\n"input": {"text": "a\nb ${SUMMARY}"},\n"type": "tool_use", "name": "bash"}`;
    let divided = 0;
    for (const call of [straddling(SUMMARY), straddling('ls'), late, xml]) for (const before of [lines, lines.replaceAll('\n', '')]) {
      const stored = `${before}\n\n${call}\n\n${lines}`;
      for (let cap = 40; cap < stored.length + 40; cap++) {
        const { over, refused } = await compared(stored, neutralizeToolCalls(stored), cap);
        if (!over && cap < stored.length) divided++;
        expect({ call, cap, refused }).toEqual({ call, cap, refused: true });
      }
    }
    expect(divided).toBeGreaterThan(1000);
    const turns = Array.from({ length: 40 }, (_, i) => `**Assistant:** turn ${i} with { x } and ${SUMMARY}\n\n${straddling(`run ${i}`)}`).join('\n\n');
    for (let cap = 1000; cap < turns.length; cap += 97) expect({ cap, ...await compared(turns, `${turns}\n\nMore.`, cap) }).toEqual({ cap, over: false, refused: false });
    for (const [key, value] of [['tool_calls', '[{"function":{"name":"bash","arguments":"{}"}}]'], ['function_call', '{"name":"bash","arguments":"{}"}']]) for (const indent of [0, 8, 63, 64, 65, 200, 900]) {
      const keyed = `${lines}{"${key}":\n${' '.repeat(indent)}${value}}\n${lines}`;
      for (let cap = 300; cap < 1200; cap += 7) expect({ key, indent, cap, ...await compared(keyed, neutralizeToolCalls(keyed), cap) }).toMatchObject({ key, indent, cap, refused: true });
      for (let cap = lines.length - 20; cap < lines.length + indent + 60; cap++) expect({ key, indent, cap, ...await compared(keyed, neutralizeToolCalls(keyed), cap) }).toMatchObject({ key, indent, cap, refused: true });
    }
    for (const line of ['[10:02] alice-example: hi', '   an indented line', JSON.stringify({ type: 'user', text: 'hi' }), CALL]) {
      const log = `${`${line}\n`.repeat(60)}${CALL}\n${`${line}\n`.repeat(60)}`;
      for (let cap = 1000; cap < log.length; cap += 97) expect({ line, cap, ...await compared(log, `${log}Noted ${SUMMARY}\n`, cap) }).toEqual({ line, cap, over: false, refused: false });
    }
  });

  test('a text read in parts holds the calls the whole text does, or says it cannot be compared', async () => {
    let seed = 5;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = (from: readonly string[]) => from[next(from.length)]!;
    const pieces = ['word word word', '**Assistant:** hello', '**bob-example** (2026-01-02 9:00 AM): hi', SUMMARY, `see ${SUMMARY} ok`, CALL, xml, `{\n  "type": "tool_use",\n  "name": "bash",\n\n  "input": {"text": "a { b ${SUMMARY}"}\n}`,
      `{"input": {"text": "a\nline ${SUMMARY}"},\n"type": "tool_use", "name": "write"}`, '<invoke\nname="fetch">\n<parameter name="q">1</parameter>\n</invoke>', '<invoke name="fetch">\nopen', '</invoke>', '{ open', 'a } b', 'say "quote',
      '"type": "tool_use", loose', '"type"\n:\n"tool_use"', '\n\n[…]\n\n', '{"tool_calls": [\n{"function": {"name": "f"}}', '\\ back', 'a < b', '[10:02] alice-example: hi', '  indented', JSON.stringify({ type: 'user', text: SUMMARY }), '"tool_calls":', '[', '{', '},', ']'];
    let same = 0;
    for (let i = 0; i < 20_000; i++) {
      const text = Array.from({ length: 3 + next(12) }, () => pick(pieces)).join(pick(['\n', '\n\n']));
      const cap = 60 + next(500);
      const parts = await readToolCalls(chunks(text, 1 + next(90)), cap);
      const whole = await readToolCalls(chunks(text, text.length), 1 << 20);
      if (parts.over) expect({ text, cap, summaries: parts.summaries.size > 0 }).toEqual({ text, cap, summaries: whole.summaries.size > 0 });
      else expect({ text, cap, ...parts }).toEqual({ text, cap, ...whole });
      if (!parts.over && text.length > cap) same++;
    }
    expect(same).toBeGreaterThan(1000);
  }, 60_000);

  test('the known limit of the tool-call check', async () => {
    const lost = async (stored: string, sent: string) => lostCall(await readToolCalls(chunks(stored, 64), 1 << 20), await readToolCalls(chunks(sent, 64), 1 << 20));
    const invoke = (name: string) => `<invoke name="${name}">\n<parameter name="q">x</parameter>\n</invoke>`;
    const noted = `Here is what I saw: ${SUMMARY}`;
    const [one, beside, between] = [[invoke('bash'), invoke('fetch')], [invoke('bash'), invoke('fetch'), noted], [invoke('bash'), noted, invoke('fetch')]].map(parts => parts.join('\n')) as [string, string, string];
    expect(await lost(one, between)).toBe(true);
    expect([await lost(one, beside), await lost(beside, between)]).toEqual([false, false]);
  });

  test('the tool-call check stays quick and bounded on hostile text', async () => {
    const calls = (n: number) => Array.from({ length: n }, (_, i) => JSON.stringify({ type: 'tool_use', id: `t${i}`, name: `n${i}`, input: {} })).join('\n\n');
    const summaries = (n: number) => Array.from({ length: n }, (_, i) => `[tool call: z${i}, arguments omitted]`).join('\n');
    const [stored, sent] = [await readToolCalls(chunks(calls(20_000), 1 << 20), 1 << 24), await readToolCalls(chunks(summaries(20_000), 1 << 20), 1 << 24)];
    const start = performance.now();
    expect(lostCall(stored, sent)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
    const opened = performance.now();
    const unclosed = await readToolCalls(chunks(`{ open\n${`${JSON.stringify({ type: 'tool_use', name: 'bash' })}\n`.repeat(80_000)}`, 1 << 20), 1 << 21);
    expect({ over: unclosed.over, calls: [...unclosed.calls.values()].map(call => call.n) }).toEqual({ over: false, calls: [80_000] });
    expect(performance.now() - opened).toBeLessThan(5000);
    const long = Array.from({ length: 4 }, (_, i) => `[tool call: ${`name${i}, `.repeat(100)}x, arguments omitted]`).join('\n');
    for (const [text, most, over] of [[calls(12), 1000, true], [summaries(12), 1000, true], [long, 1500, true], [calls(12), 2000, false]] as const) {
      const read = await readToolCalls(chunks(text, 64), 1 << 20, most);
      expect({ most, over: read.over, held: read.calls.size + read.summaries.size <= 12, summaries: read.summaries.size > 0 }).toEqual({ most, over, held: true, summaries: text.startsWith('[') });
    }
  });

  test('a quote that never closes is text, and one read in chunks is found exactly where the whole text loses it', async () => {
    const slug = 'notes/example';
    const pieces = [fenceTranscriptText('a', slug), fenceTranscriptText('```js\nx\n```', slug), fenceTranscriptText('', slug).split('\n')[0]!, '```text', '```', '````', '````text', '~~~', '```js', 'x', '', fenceTranscriptText('b', 'notes/other')];
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let quoted = 0;
    for (let i = 0; i < 3000; i++) {
      const text = `Above.\n${Array.from({ length: 2 + next(8) }, () => pieces[next(pieces.length)]!).join(next(5) ? '\n' : '\r\n')}`;
      const expected = unquoteTranscriptText(text, slug) !== text;
      if (expected) quoted++;
      expect({ text, found: await holdsReadQuote(slug, chunks(text, 1 + next(40))) }).toEqual({ text, found: expected });
    }
    expect(quoted).toBeGreaterThan(300);
    expect(quoted).toBeLessThan(2700);
    for (const [text, header] of [[`Above.\n${pieces[2]}\nBelow.`, true], [`Above.\n${pieces[2]}`, true], [`${pieces[2]}\r\n`, true], [`Reads add ${pieces[2]} above the text.`, false], [fenceTranscriptText('b', 'notes/other'), false]] as const) {
      for (let size = 1; size <= text.length; size++) expect({ text, size, header: await holdsQuoteHeader(slug, chunks(text, size)) }).toEqual({ text, size, header });
    }
    const long = 'word '.repeat(700_000);
    expect(await holdsReadQuote(slug, chunks(`${long}\n${fenceTranscriptText(long, slug)}\n`, 1 << 16))).toBe(true);
  });
});

for (const backend of testBackends()) {
  describe(`a remote write stores the page's text, not a read's (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let root: string;
    let home: string;
    let localReg: LocalRegistration;

    const call = async (op: string, params: Record<string, unknown>, remote = true, who: Record<string, unknown> = auth) => {
      const keyed = ['get_page', 'upload_page_part', 'commit_page_upload'].includes(op) ? params : { request_id: randomUUID(), ...params };
      const invoke = () => dispatchToolCall(engine as never, op, keyed, { remote, sourceId: 'default', config: { engine: backend },
        logger: { info() {}, warn() {}, error() {} }, ...(remote ? { transport: 'stdio', auth: who } : {}) } as never) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
      const out = await withEnv({ GBRAIN_HOME: home }, () => remote ? invoke() : withVerifiedLocalRegistration(engine, localReg, invoke));
      const text = out.content[0]?.text ?? '{}';
      const json = JSON.parse(text) as Record<string, unknown>;
      return { ok: out.isError !== true, text, json, code: (json.code ?? json.error) as string | undefined };
    };
    const succeed = async (op: string, params: Record<string, unknown>, remote = true) => {
      const out = await call(op, params, remote);
      expect({ op, ok: out.ok, text: out.ok ? '' : out.text.slice(0, 500) }).toEqual({ op, ok: true, text: '' });
      return out;
    };
    const seed = async (slug: string, content: string, remote = false) => {
      const existing = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      return succeed('put_page', { slug, content, wait_ms: 25_000, ...(existing ? { expected_revision: existing.revision } : {}) }, remote);
    };

    /** What the database stores, never a sanitized read. */
    const stored = async (slug: string) => {
      const [page] = await engine.executeRaw<{ id: number; title: string; frontmatter: unknown; compiled_truth: string | null; timeline: string | null; body_storage: string }>(
        `SELECT id, title, frontmatter, compiled_truth, timeline, body_storage FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]);
      const body = page!.body_storage === 'segmented' ? await materializeSegmentedBody(engine, Number(page!.id), 'default')
        : { compiled_truth: page!.compiled_truth ?? '', timeline: page!.timeline ?? '' };
      const claims = async (sql: string) => (await engine.executeRaw<{ claim: string }>(sql, [slug])).map(row => row.claim);
      return { title: page!.title, storage: page!.body_storage, truth: body.compiled_truth, timeline: body.timeline ?? '',
        frontmatter: (typeof page!.frontmatter === 'string' ? JSON.parse(page!.frontmatter) : page!.frontmatter) as Record<string, unknown>,
        facts: await claims(`SELECT fact AS claim FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND expired_at IS NULL ORDER BY row_num, id`),
        takes: await claims(`SELECT t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = 'default' AND p.slug = $1 AND t.active ORDER BY t.row_num, t.id`) };
    };
    const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
    /** The write is refused with `code` and nothing stored changes. */
    const refused = async (slug: string, write: () => Promise<{ ok: boolean; code?: string; text: string }>, expected: string | RegExp) => {
      const before = { ...await stored(slug), revision: await revision(slug) };
      const out = await write();
      expect({ slug, ok: out.ok }).toEqual({ slug, ok: false });
      if (typeof expected === 'string') expect(out.code).toBe(expected);
      else expect(out.text).toMatch(expected);
      expect({ ...await stored(slug), revision: await revision(slug) }).toEqual(before);
      return out;
    };

    const read = async (slug: string) => {
      const { json } = await succeed('get_page', { slug, include_content: true });
      return { content: String(json.content), revision: String(json.revision) };
    };
    const readWindows = async (slug: string, view: 'markdown' | 'read') => {
      let content = '';
      let cursor: unknown;
      let rev = '';
      do {
        const { json } = await succeed('get_page', { slug, body: 'window', view, ...(cursor ? { cursor } : {}) });
        content += (json.window as { text: string }).text;
        rev = String(json.revision);
        cursor = json.next_cursor;
      } while (cursor);
      return { content, revision: rev };
    };

    /** begin_page_upload and every part; the caller commits. */
    const stage = async (slug: string, parts: string[], mode: 'replace' | 'append' | 'create', remote = true) => {
      const whole = parts.join('');
      const { json } = await succeed('begin_page_upload', { slug, mode, total_bytes: Buffer.byteLength(whole), sha256: sha(whole),
        ...(mode === 'replace' ? { expected_revision: await revision(slug) } : {}) }, remote);
      for (const [part, text] of parts.entries()) await succeed('upload_page_part', { upload_id: json.upload_id, part, text, part_sha256: sha(text) }, remote);
      return { id: String(json.upload_id), ref: { kind: 'staging' as const, staging_id: String(json.upload_id), sha256: sha(whole), bytes: Buffer.byteLength(whole) } };
    };
    const split = (text: string, size = 128 * 1024) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
    const upload = async (slug: string, text: string, mode: 'replace' | 'append' | 'create' = 'replace', remote = true) =>
      call('commit_page_upload', { upload_id: (await stage(slug, split(text), mode, remote)).id, wait_ms: 25_000 }, remote);
    const partsLeft = async (id: string) => Number((await engine.executeRaw<{ n: string }>(
      'SELECT count(*)::text AS n FROM page_body_staging_parts WHERE staging_id = $1::uuid', [id]))[0]!.n);
    /** The preparation an upload over PAGE_MAX_BYTES takes, on a body small enough for a test. */
    const streamed = async (slug: string, parts: string[]) => {
      await engine.setConfig('pages.segmented_storage', 'true');
      const { id, ref } = await stage(slug, parts, 'replace');
      await engine.executeRaw(`UPDATE page_body_stagings SET state = 'sealed' WHERE id = $1::uuid`, [id]);
      const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      try {
        await prepareStreamedUpload(engine, { id: randomUUID(), operation: 'put_page', source_id: 'default', slug, page_id: snapshot.page.id,
          principal_kind: 'oauth_client', principal_id: 'agent-example', authority: { ...auth, remote: true },
          intent: { slug, expected_revision: snapshot.revision, body_ref: ref } } as never, ref);
        return { ok: true, text: '', code: undefined };
      } catch (error) {
        return { ok: false, text: (error as Error).message, code: (error as { code?: string }).code };
      } finally {
        await engine.executeRaw(`UPDATE page_body_stagings SET state = 'aborted' WHERE id = $1::uuid`, [id]);
      }
    };
    const promote = async (slug: string) => engine.transaction(tx => withTrustPromotion(tx, 'operator_curated', () =>
      tx.executeRaw(`UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = 'default' AND slug = $1`, [slug])));
    const filler = Array.from({ length: 300 }, (_, i) => `Paragraph ${i}: planning notes for Acme Example, milestone ${i}. `.repeat(64)).join('\n\n');
    const seedSegmented = async (slug: string, body: string, remote: boolean, type = 'note') => {
      await engine.setConfig('pages.segmented_storage', 'true');
      await engine.setConfig('pages.segment_threshold_bytes', String(512 * 1024));
      expect((await upload(slug, doc(`${body}\n\n## Log\n\n${filler}`, type), 'create', remote)).ok).toBe(true);
      expect((await stored(slug)).storage).toBe('segmented');
    };

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), `gb-13054-${backend}-`));
      home = join(root, 'home');
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      _resetWriteThroughCacheForTest();
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({ engine: 'pglite' } as never);
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.setConfig('sync.write_through', 'false');
      await engine.setConfig('embedding_disabled', 'true');
      await engine.setConfig('write_gate.agent_mode', 'off');
      await engine.executeRaw(`INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('agent-example', 'Synthetic agent', 'read write', 'default')`);
      localReg = await withEnv({ GBRAIN_HOME: home }, () => registerLocalWriter(engine, 'cli'));
    }, 180_000);
    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await close();
      rmSync(root, { recursive: true, force: true });
    }, 60_000);
    const PERSON = '---\ntitle: Alice Example\ntype: person\naliases:\n  - Alice Old Name\ncompany: Acme Example\n---\n\nAlice leads vendor reviews.\n';

    test('an unchanged upload of a public page that quotes facts markers stores what put_page stores, three times over', async () => {
      const examples = {
        table: `\`\`\`markdown\n${facts(factRow(1, 'Example one'), factRow(2, 'Example two'))}\n\`\`\``,
        end: `A facts table closes with \`${FACTS_FENCE_END}\`.`,
        live: paragraphs(`\`\`\`markdown\n${facts(factRow(1, 'Example one'))}\n\`\`\``, '## Facts', facts(factRow(1, 'Acme Example ships in March'))),
      };
      for (const [name, example] of Object.entries(examples)) for (const remote of [false, true]) {
        const page = doc(paragraphs('First line.', example, 'Last line.'));
        const [byPut, byUpload] = ['put', 'upload'].map(route => `notes/quotes-${name}-${remote ? 'agent' : 'owner'}-${route}`) as [string, string];
        await seed(byPut, page, remote);
        await seed(byUpload, page, remote);
        await seed(byPut, (await read(byPut)).content, true);
        const saved = await stored(byPut);
        expect(saved.title).toBe('Example Page');
        expect(saved.truth).toContain('Last line.');
        for (let save = 0; save < 3; save++) {
          expect((await upload(byUpload, (await read(byUpload)).content)).ok).toBe(true);
          expect(await stored(byUpload)).toEqual(saved);
        }
      }
    }, 60_000);

    test('an uploaded read stores the page, whole or in windows, over repeated edits', async () => {
      const slug = 'people/alice-example';
      await seed(slug, PERSON, true);
      const before = await stored(slug);
      const unchanged = await read(slug);
      expect(unchanged.content).toContain(QUOTE_MARKER);
      expect((await upload(slug, unchanged.content)).ok).toBe(true);
      expect((await upload(slug, (await readWindows(slug, 'markdown')).content)).ok).toBe(true);
      expect(await stored(slug)).toEqual(before);
      let word = 'vendor';
      for (const next of ['partner', 'supplier', 'customer']) {
        expect((await upload(slug, (await read(slug)).content.replace(word, next))).ok).toBe(true);
        word = next;
        expect(await stored(slug)).toEqual({ ...before, truth: `Alice leads ${next} reviews.` });
      }
    }, 90_000);

    test('an uploaded read keeps facts, takes and a segmented body', async () => {
      const slug = 'people/carol-example';
      await seed(slug, doc(paragraphs('Carol runs reviews.', facts(factRow(1, 'Based in Chicago'), factRow(2, 'Private target', 'private'))), 'person'), true);
      const before = await stored(slug);
      expect((await upload(slug, (await read(slug)).content.replace('runs reviews', 'leads reviews'))).ok).toBe(true);
      expect(await stored(slug)).toMatchObject({ title: before.title, facts: before.facts });

      const big = 'notes/segmented-round-trip-example';
      await seedSegmented(big, 'Opening line.', true);
      await succeed('takes_add', { slug: big, claim: 'Segmented take', kind: 'take', holder: 'alice-example', weight: 0.8 }, false);
      await succeed('remember', { fact: 'Segmented private fact', entity: big, provenance: 'unit-test', visibility: 'private' }, false);
      const segmented = await stored(big);
      expect({ takes: segmented.takes, facts: segmented.facts }).toEqual({ takes: ['Segmented take'], facts: ['Segmented private fact'] });
      const windows = await readWindows(big, 'markdown');
      expect(windows.content.split(QUOTE_MARKER).length).toBeGreaterThan(3);
      expect((await upload(big, windows.content.replace('Opening line.', 'Edited line.'))).ok).toBe(true);
      const after = await stored(big);
      expect(after).toMatchObject({ title: segmented.title, facts: segmented.facts, takes: segmented.takes });
      expect(after.truth).toContain('Edited line.');
      expect(after.truth).not.toContain(QUOTE_MARKER);

      const promoted = (await readWindows(big, 'markdown')).content;
      await promote(big);
      expect((await upload(big, promoted)).ok).toBe(true);
      expect((await stored(big)).truth).toBe(after.truth);
    }, 180_000);

    test('edit_page and append_page drop only fences naming the page, inline and segmented', async () => {
      const other = fenceTranscriptText('Excerpt from another page.', 'notes/other-example');
      const inline = 'notes/partial-inline-example';
      await seed(inline, doc(paragraphs('## Overview', 'First sentence.', '## Details', 'Detail.')), true);
      const segmented = 'notes/partial-segmented-example';
      await seedSegmented(segmented, paragraphs('## Overview', 'First sentence.', '## Details', 'Detail.'), true);
      for (const slug of [inline, segmented]) {
        const quoted = (text: string) => fenceTranscriptText(text, slug);
        const { title, frontmatter } = await stored(slug);
        const edit = async (change: Record<string, unknown>) => succeed('edit_page', { slug, expected_revision: await revision(slug), ...change });
        await edit({ section: { heading: 'Overview', mode: 'replace', content: quoted('Replaced sentence.') } });
        await edit({ section: { heading: 'Overview', mode: 'prepend', content: quoted('Prepended sentence.') } });
        await edit({ edits: [{ old_text: quoted('Replaced sentence.'), new_text: quoted('Edited sentence.') }] });
        await succeed('append_page', { slug, text: quoted('Appended directly.'), wait_ms: 25_000 });
        expect((await upload(slug, quoted('Appended by upload.'), 'append')).ok).toBe(true);
        const after = await stored(slug);
        expect(after).toMatchObject({ title, frontmatter });
        for (const text of ['Prepended sentence.', 'Edited sentence.', 'Appended directly.', 'Appended by upload.']) expect(after.truth).toContain(text);
        expect(after.truth).not.toContain(QUOTE_MARKER);
        await succeed('append_page', { slug, text: `\n\n${quoted('Spaced.')}`, separator: 'none', wait_ms: 25_000 });
        expect((await stored(slug)).truth).toContain('Appended by upload.\n\nSpaced.');
        await edit({ section: { heading: 'Details', mode: 'append', content: other } });
        await succeed('append_page', { slug, text: `Again:\n${other}`, wait_ms: 25_000 });
        expect((await stored(slug)).truth.split(other)).toHaveLength(3);
      }
    }, 180_000);

    /** A chat page whose call a remote reading view summarizes, inline and stored in segments. */
    const chatPages = async (name: string) => {
      const turn = `## Turn 1\n\n**Assistant:** ${CALL}\n\nDone.`;
      const inline = `conversations/${name}-inline-example`;
      await seed(inline, doc(turn, 'conversation'), true);
      const segmented = `conversations/${name}-segmented-example`;
      await seedSegmented(segmented, turn, true, 'conversation');
      return [inline, segmented];
    };

    test('a write that puts a summary in place of a stored tool call is refused and names the tool', async () => {
      for (const slug of await chatPages('replaced-call')) {
        const summarized = (await readWindows(slug, 'read')).content;
        expect(summarized).toContain(SUMMARY);
        const bare = (await readWindows(slug, 'markdown')).content.replace(CALL, SUMMARY);
        const edit = async (change: Record<string, unknown>) => call('edit_page', { slug, expected_revision: await revision(slug), ...change });
        for (const [tool, write] of [
          ['commit_page_upload', () => upload(slug, summarized)],
          ['commit_page_upload', () => upload(slug, bare.replace('arguments omitted', 'argu\0ments omitted'))],
          ['commit_page_upload', () => streamed(slug, [doc(`Intro.\n\n**Assistant:** ${SUMMARY.slice(0, 20)}`, 'conversation').trimEnd(), `${SUMMARY.slice(20)}\n`])],
          ['edit_page', () => edit({ section: { heading: 'Turn 1', mode: 'replace', content: fenceTranscriptText(SUMMARY, slug) } })],
          ['edit_page', () => edit({ edits: [{ old_text: CALL, new_text: SUMMARY }] })],
          ['edit_page', () => edit({ edits: [{ old_text: CALL, new_text: 'Nothing ran.' }, { old_text: 'Done.', new_text: `Done. ${SUMMARY}` }] })],
        ] as const) expect((await refused(slug, write, 'invalid_params')).text).toContain(`${tool}: this content has tool calls`);
      }
    }, 180_000);

    test('a summary that replaces no stored tool call is text like any other', async () => {
      const plain = 'See the note, arguments omitted] here.';
      for (const slug of await chatPages('kept-call')) {
        const edit = async (change: Record<string, unknown>) => succeed('edit_page', { slug, expected_revision: await revision(slug), ...change });
        const whole = async (from: string, to: string) => (await readWindows(slug, 'markdown')).content.replace(from, to);
        await succeed('append_page', { slug, text: `Appended ${SUMMARY} ${plain}`, wait_ms: 25_000 });
        expect((await upload(slug, `Appended by upload ${SUMMARY} ${plain}\n`, 'append')).ok).toBe(true);
        await edit({ edits: [{ old_text: 'Done.', new_text: `Done ${SUMMARY} [tool call, arguments omitted] ${plain}` }] });
        await edit({ section: { heading: 'Turn 1', mode: 'append', content: `Section ${SUMMARY} ${plain}` } });
        expect(await upload(slug, await whole('Done ', `Uploaded ${SUMMARY} [tool call, arguments omitted] ${plain} `))).toMatchObject({ ok: true });
        const kept = (await stored(slug)).truth;
        expect({ slug, call: kept.includes(CALL), summaries: kept.split(SUMMARY).length - 1, plain: kept.split(plain).length - 1 }).toEqual({ slug, call: true, summaries: 5, plain: 5 });
        await edit({ edits: [{ old_text: CALL, new_text: 'Nothing ran.' }] });
        expect((await stored(slug)).truth).not.toContain(CALL);
        expect(await streamed(slug, [doc(`Streamed ${SUMMARY} ${plain}`, 'conversation')])).toMatchObject({ ok: true });
      }
      const note = 'notes/plain-summary-example';
      await seed(note, doc(`Call ${CALL}.`), true);
      expect(await upload(note, doc(`Call ${SUMMARY}.`))).toMatchObject({ ok: true });
      expect((await stored(note)).truth).toBe(`Call ${SUMMARY}.`);
    }, 180_000);

    test('partial writes are checked after the fence is removed, once', async () => {
      const slug = 'conversations/checked-after-example';
      await seed(slug, doc('## Body\n\nReplaceable line.', 'conversation'));
      const quoted = (text: string) => fenceTranscriptText(text, slug);
      const edit = async (change: Record<string, unknown>) => call('edit_page', { slug, expected_revision: await revision(slug), ...change });
      const replace = (new_text: string) => edit({ edits: [{ old_text: 'Replaceable line.', new_text }] });
      await refused(slug, () => edit({ section: { heading: 'Body', mode: 'replace', content: quoted('Body.\n\n---\n\n## Timeline\n\n- 2026-01-01 smuggled') } }), 'edit_invalid');
      await refused(slug, () => replace(quoted(TAKES_FENCE_BEGIN.slice(0, 15)) + quoted(TAKES_FENCE_BEGIN.slice(15))), 'edit_protected_span');
      await refused(slug, () => replace(quoted(quoted(TAKES_FENCE_BEGIN))), 'edit_protected_span');
      await refused(slug, () => edit({ edits: [{ old_text: quoted(''), new_text: 'text' }] }), 'edit_invalid');
      await refused(slug, () => call('append_page', { slug, text: quoted(''), wait_ms: 25_000 }), 'invalid_params');
      await refused(slug, () => upload(slug, quoted(''), 'append'), 'invalid_params');
      const literal = quoted('A literal excerpt.');
      expect(await replace(quoted(`Keep:\n${literal}`))).toMatchObject({ ok: true });
      await succeed('append_page', { slug, text: quoted(`Also:\n${literal}`), wait_ms: 25_000 });
      expect((await stored(slug)).truth.split(literal)).toHaveLength(3);
    }, 60_000);

    test('an upload over the single-string ceiling is refused when it carries a fence naming the page', async () => {
      const slugs = { inline: 'conversations/streamed-quote-example', owner: 'notes/streamed-owner-example' };
      await seed(slugs.inline, doc('Body.', 'conversation'), true);
      await seedSegmented(slugs.owner, 'Owner body.', false);
      await promote(slugs.owner);
      for (const slug of Object.values(slugs)) {
        const quoted = fenceTranscriptText('Quoted.', slug);
        const long = quoted.replaceAll('```', '`'.repeat(300));
        const title = (yaml: string) => `---\n${yaml}\ntype: note\n---\n\nUnquoted body.\n`;
        for (const [name, parts] of Object.entries({
          'whole read split inside the marker': [quoted.slice(0, 40), quoted.slice(40)],
          'long fence split across parts': [doc(long).slice(0, 200), doc(long).slice(200)],
          'body quote under plain frontmatter': [doc(quoted)],
          'observed line above the quote': [doc(`[observed 2026-12-21]\n${quoted}`)],
          'indented YAML title': [title(`title: |\n${quoted.trimEnd().split('\n').map(line => `  ${line}`).join('\n')}`)],
          'folded YAML title': [title(dumpFrontmatterYaml({ title: quoted }).trimEnd())],
          'JSON-escaped YAML title': [title(`title: ${JSON.stringify(quoted)}`)],
          'JSON-escaped YAML title with escaped backticks': [title(`title: ${JSON.stringify(quoted).replaceAll('`', '\\u0060')}`)],
        })) expect({ name, text: (await refused(slug, () => streamed(slug, parts), 'invalid_params')).text }).toMatchObject({ name, text: expect.stringContaining('quote fence') });
        const marker = quoted.split('\n', 1)[0]!;
        for (const [name, body] of Object.entries({
          'another page quoted': fenceTranscriptText('Elsewhere.', 'notes/other-example'),
          'a quote that never closes': `Intro.\n\n${marker}\n\`\`\`text\nNo end.`,
          'an unclosed quote where the head ends in a code block': `${marker}\n\`\`\`text\nNo end.\n${'x'.repeat(Math.max(0, 256 * 1024 - Buffer.byteLength(doc(`${marker}\n\`\`\`text\nNo end.\n\n\`\`\``)) + 1))}\n\`\`\`js\nx\n`,
          'its marker line in prose': `Reads add ${marker} above the text.\n\n${marker}\n\n\`\`\`js\nexample();\n\`\`\``,
        })) expect({ name, ...await streamed(slug, [doc(body)]) }).toMatchObject({ name, ok: true });
        const bare = `Notes on quotes.\n\n${marker}\n\`\`\`text\nNo end.\n`;
        const cutLine = `${bare}${'x'.repeat(256 * 1024 - Buffer.byteLength(bare) - 4)}\n\`\`\`js\nx\n`;
        expect(cutLine.slice(0, 256 * 1024)).toEndWith('\n```');
        expect({ slug, ...await streamed(slug, [cutLine]) }).toMatchObject({ slug, ok: true });
      }
    }, 180_000);

    test('an owner page that quotes itself keeps the quote, whatever the size of the upload', async () => {
      const slugs = ['notes/self-quote-inline-example', 'notes/self-quote-segmented-example'];
      for (const [i, slug] of slugs.entries()) {
        const body = `Owner text.\n\n${fenceTranscriptText('Kept excerpt.', slug)}`;
        await (i ? seedSegmented(slug, body, false) : seed(slug, doc(body)));
        await promote(slug);
        expect(await streamed(slug, [doc(`${body}\n\nMore.`)])).toMatchObject({ ok: true });
        await succeed('append_page', { slug, text: fenceTranscriptText('Second excerpt.', slug), wait_ms: 25_000 });
        expect((await upload(slug, (await readWindows(slug, 'markdown')).content.replace('Owner text.', 'Owner note.'))).ok).toBe(true);
        const titled = `${slug}-titled`;
        await seed(titled, doc('Owner text.', 'note', JSON.stringify(fenceTranscriptText('Owner title', titled))));
        await promote(titled);
        const withTitle = (text: string) => doc(text, 'note', JSON.stringify(fenceTranscriptText('Owner title', titled)));
        expect(await streamed(titled, [withTitle('Owner text, longer.')])).toMatchObject({ ok: true });
        expect(await streamed(titled, [withTitle(`${'word '.repeat(60_000)}\n\n${fenceTranscriptText('Owner text.', titled)}`)])).toMatchObject({ ok: false, code: 'invalid_params' });
        const { truth } = await stored(slug);
        expect({ slug, edited: truth.includes('Owner note.'), quotes: truth.split(QUOTE_MARKER).length - 1 }).toEqual({ slug, edited: true, quotes: 2 });
      }
    }, 180_000);

    test('an edit that quotes a page which already quotes itself is refused, and every other save works', async () => {
      const pages = [['notes/named-text-example', 'note', false], ['conversations/named-text-example', 'conversation', false], ['notes/named-text-segmented-example', 'note', true]] as const;
      for (const [slug, type, segmented] of pages) for (const unclosed of [0, 12]) {
        const literal = fenceTranscriptText('Told twice.', slug);
        const header = literal.split('\n', 1)[0]!;
        const body = paragraphs('Told twice.', ...Array.from({ length: unclosed }, (_, i) => `${header}\n${'`'.repeat(5 + i)}text\nNo end.`), `Intro:\n${literal}`, 'Intro:\nTold twice.', 'End.');
        if (!segmented) await seed(slug, doc(body, type));
        else if (unclosed) continue;
        else await seedSegmented(slug, body, false);
        const edit = async (change: Record<string, unknown>) => call('edit_page', { slug, expected_revision: await revision(slug), ...change });
        for (const change of [{ edits: [{ old_text: `Intro:\n${literal}`, new_text: 'Lead.' }] }, { edits: [{ old_text: 'End.', new_text: literal }] }, { section: { heading: 'Log', mode: 'replace', content: literal } }]) {
          expect((await refused(slug, () => edit(change), 'edit_invalid')).text).toContain('Save the whole page instead');
        }
        expect(await edit({ edits: [{ old_text: 'End.', new_text: `The end, not ${header} here.` }] })).toMatchObject({ ok: true });
        const before = await stored(slug);
        const text = segmented ? (await readWindows(slug, 'markdown')).content : (await read(slug)).content;
        expect((await upload(slug, text)).ok).toBe(true);
        if (!segmented) await succeed('put_page', { slug, content: text, expected_revision: await revision(slug), wait_ms: 25_000 });
        expect(await stored(slug)).toMatchObject({ title: before.title, truth: before.truth });
        expect((await upload(slug, text.replace('Intro:\n[quoted', 'Lead:\n[quoted'))).ok).toBe(true);
        expect((await stored(slug)).truth).toBe(before.truth.replace('Intro:\n[quoted', 'Lead:\n[quoted'));
      }
    }, 180_000);

    test('only the date line a read writes goes with its quote', async () => {
      const slug = 'people/dated-line-example';
      await seed(slug, doc('Body.', 'person'), true);
      const lines = { own: ['[observed manually] Keep this note.', '[observed 2026-12-21] Keep this note.', '[observed by alice-example]'],
        read: ['[observed 2026-12-21]', '[observed unknown]', '[observed unknown; valid 2026-03-01 to unknown]', '[observed 2026-06-30; valid 2026-02-15 to unknown; told after 2026-04-01]', '[observed unknown; valid 2026-03-01 to unknown; learn date unknown]'] };
      for (const [kind, all] of Object.entries(lines)) for (const line of all) {
        const text = `${line}\n${fenceTranscriptText('Quoted body.', slug)}`;
        const expected = kind === 'own' ? `${line}\nQuoted body.` : 'Quoted body.';
        expect((await upload(slug, doc(text, 'person'))).ok).toBe(true);
        expect((await stored(slug)).truth).toBe(expected);
        await succeed('put_page', { slug, content: doc(paragraphs('Top.', text), 'person'), expected_revision: await revision(slug), wait_ms: 25_000 });
        expect((await stored(slug)).truth).toBe(paragraphs('Top.', expected));
        await succeed('append_page', { slug, text: `More.\n${text}`, wait_ms: 25_000 });
        expect((await stored(slug)).truth).toBe(`${paragraphs('Top.', expected)}\nMore.\n${expected}`);
        await succeed('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: 'Top.', new_text: text }] });
        expect((await stored(slug)).truth).toBe(`${paragraphs(expected, expected)}\nMore.\n${expected}`);
      }
    }, 180_000);

    test('a call whose arguments quote its own summary is kept, and a title is never compared', async () => {
      const own = JSON.stringify({ type: 'tool_use', id: 'toolu_example_2', name: 'bash', input: { command: `echo "${SUMMARY}"` } });
      const slug = 'conversations/quoting-call-example';
      const page = (call: string) => doc(`## Turn 1\n\n**Assistant:** ${call}\n\nDone.`, 'conversation');
      await seed(slug, page(own), true);
      const edit = async (change: Record<string, unknown>) => call('edit_page', { slug, expected_revision: await revision(slug), ...change });
      await refused(slug, () => upload(slug, page(SUMMARY)), 'invalid_params');
      await refused(slug, () => streamed(slug, [page(SUMMARY)]), 'invalid_params');
      await refused(slug, () => edit({ section: { heading: 'Turn 1', mode: 'replace', content: `**Assistant:** ${SUMMARY}\n\nDone.` } }), 'invalid_params');
      expect((await upload(slug, page(own))).ok).toBe(true);
      const changed = own.replace('toolu_example_2', 'toolu_example_4');
      const inside = await refused(slug, () => upload(slug, page(changed)), 'invalid_params');
      expect(inside.text).toContain('would replace the stored tool call \\"bash\\" with a summary');
      expect(inside.text).toContain('first the page without the call and its summary, then the page with the new text');
      expect((await upload(slug, page('Nothing yet.'))).ok).toBe(true);
      expect((await upload(slug, page(changed))).ok).toBe(true);
      expect((await stored(slug)).truth).toContain(changed);

      const other = JSON.stringify({ type: 'tool_use', id: 'toolu_example_3', name: 'write', input: { text: SUMMARY } });
      await seed(slug, page(CALL), true);
      const beside = await refused(slug, () => edit({ edits: [{ old_text: CALL, new_text: other }] }), 'invalid_params');
      expect(beside.text).toContain('first the text with the summary next to the unchanged call, then the change to the call');
      expect(await edit({ edits: [{ old_text: CALL, new_text: `${CALL} ${other}` }] })).toMatchObject({ ok: true });
      expect(await edit({ edits: [{ old_text: `${CALL} `, new_text: '' }] })).toMatchObject({ ok: true });
      expect((await stored(slug)).truth).toContain(`**Assistant:** ${other}`);

      const titled = 'conversations/call-title-example';
      const title = JSON.stringify({ type: 'tool_use', name: 'search', input: {} });
      await seed(titled, doc(`**Assistant:** ${CALL}`, 'conversation', `'${title}'`), true);
      expect(await call('edit_page', { slug: titled, expected_revision: await revision(titled),
        edits: [{ old_text: title, new_text: '[tool call: search, arguments omitted]' }] })).toMatchObject({ ok: true });
      expect(await stored(titled)).toMatchObject({ title: '[tool call: search, arguments omitted]', truth: `**Assistant:** ${CALL}` });
    }, 90_000);

    test('write checks run in the same order on every route', async () => {
      const limited = { ...auth, boundSlugPrefixes: ['public/'] };
      const pages = { chat: doc(`**Assistant:** ${CALL}`, 'conversation'), note: doc('Body.') };
      for (const [kind, content] of Object.entries(pages)) await seed(`team/${kind}-one`, content, true);
      try {
        for (const mode of ['off', 'block', 'redact']) {
          writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: mode } }));
          for (const kind of Object.keys(pages)) for (const op of ['put_page', 'capture']) {
            const answers = [];
            for (const slug of [`team/${kind}-one`, `team/${kind}-two`]) for (const body of [`**Assistant:** ${SUMMARY}`, fenceTranscriptText('ghp_' + 'Zx8Kq2Lm4Np6', slug) + fenceTranscriptText('Rs8Tu0Vw2Xy4Za6Bc8De0Fg2', slug)]) {
              const out = await call(op, { slug, content: doc(body, kind === 'chat' ? 'conversation' : 'note') }, true, limited);
              answers.push(out.text.replaceAll(slug, 'SLUG'));
              expect(out.code).toBe('permission_denied');
            }
            expect(new Set(answers).size).toBe(1);
          }
        }
        const edits = async (slugs: string[], as?: typeof limited) => {
          const answers = [];
          for (const slug of slugs) answers.push(await call('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: 'Body.', new_text: fenceTranscriptText('Body.', slug) }] }, true, as));
          return answers.map((out, i) => ({ code: out.code, text: out.text.replaceAll(slugs[i]!, 'SLUG') }));
        };
        for (const [folder, as, code] of [['team', limited, 'permission_denied'], ['notes', undefined, 'page_not_found']] as const) {
          const slugs = [`${folder}/own-quote-one`, `${folder}/own-quote-two`];
          for (const [i, slug] of slugs.entries()) await seed(slug, doc(i ? 'Body.' : `Body.\n\n${fenceTranscriptText('Body.', slug)}`).replace('---\n', '---\nvisibility: private\n'));
          const [one, two] = await edits(slugs, as);
          expect(one).toEqual(two!);
          expect(one!.code).toBe(code);
        }
        const queued = [];
        for (const [i, slug] of ['notes/queued-one', 'notes/queued-two'].entries()) {
          await seed(slug, doc(i ? 'Body.' : `Body.\n\n${fenceTranscriptText('Body.', slug)}`).replace('---\n', '---\nvisibility: private\n'));
          await promote(slug);
          const { id, ref } = await stage(slug, [fenceTranscriptText('', slug)], 'append', false);
          await engine.executeRaw(`UPDATE page_body_stagings SET state = 'sealed', principal_kind = 'oauth_client', principal_id = 'agent-example' WHERE id = $1::uuid`, [id]);
          const { page } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
          const write = { id: randomUUID(), operation: 'append_page', source_id: 'default', slug, page_id: page.id, principal_kind: 'oauth_client', principal_id: 'agent-example',
            authority: { ...auth, remote: true }, intent: { slug, region: 'truth', separator: 'auto', body_ref: ref } };
          for (const prepare of [() => prepareAppendMutation(engine, write as never, { engine: backend } as never), () => preparePageMutation(engine, { ...write, operation: 'put_page', intent: { slug, body_ref: ref } } as never, { engine: backend } as never)]) {
            queued.push(await prepare().then(() => 'stored', (error: { code?: string; message: string }) => `${error.code} ${error.message}`));
          }
        }
        expect(queued).toEqual(Array(4).fill('page_not_found Page not found.'));
      } finally { rmSync(join(home, '.gbrain', 'config.json'), { force: true }); }
    }, 90_000);

    test('a stored tool call at 24 MiB is not lost, whatever surrounds it', async () => {
      const slug = 'conversations/large-call-example';
      await seed(slug, doc('**Assistant:** hello', 'conversation'));
      const { page } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const row = { operation: 'put_page', source_id: 'default', slug, page_id: page.id, authority: { ...auth, remote: true }, intent: { slug } };
      const call = (text: string) => `{\n  "type": "tool_use",\n  "name": "bash",\n\n  "input": {"text": "${text}"}\n}`;
      const body = async function* (line: string, middle: string) {
        const block = line.repeat(Math.floor((1 << 20) / line.length));
        const before = 24 * (1 << 20) - 30;
        for (let at = 0; at < before; at += block.length) yield block.slice(0, before - at);
        yield `\n${middle}\n`;
        yield block;
      };
      const check = (line: string, sent: string, stored: string) => assertToolCallsKept(engine, row as never, page, 'commit_page_upload', () => body(line, sent), () => body(line, stored))
        .then(() => 'stores', (error: { code?: string }) => error.code);
      for (const [name, line] of [['lines', '**Assistant:** a line of a long chat\n'], ['one line', 'word ']] as const) for (const text of ['ls', SUMMARY]) {
        expect({ name, text, answer: await check(line, SUMMARY, call(text)) }).toEqual({ name, text, answer: 'invalid_params' });
      }
      expect(await check('**Assistant:** a line of a long chat\n', `Noted ${SUMMARY}\n${call('ls')}`, call('ls'))).toBe('stores');
      expect(await check('word ', call('ls'), call('ls'))).toBe('stores');
    }, 120_000);

    test('an upload whose frontmatter cannot be read ends without keeping its parts', async () => {
      const slug = 'notes/bad-frontmatter-example';
      const { id } = await stage(slug, [`---javascript\ntitle: hi\n---\n${fenceTranscriptText('hello', slug)}\n`], 'create');
      expect((await call('commit_page_upload', { upload_id: id, wait_ms: 25_000 })).ok).toBe(false);
      expect(await partsLeft(id)).toBe(0);
      await seed(slug, doc('Body.'), true);
      await refused(slug, () => call('put_page', { slug, content: `---\ntitle: [\nnote: |\n  \`\`\`text\n---\n\n${fenceTranscriptText('Body.', slug)}\n`, wait_ms: 25_000 }), /frontmatter/i);
    }, 60_000);

    test('secrets.on_write reads the text that will be stored', async () => {
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: 'block' } }));
      try {
        const slug = 'conversations/split-secret-example';
        await seed(slug, doc('Anchor line.', 'conversation'));
        const secret = fenceTranscriptText('ghp_' + 'Zx8Kq2Lm4Np6', slug) + fenceTranscriptText('Rs8Tu0Vw2Xy4Za6Bc8De0Fg2', slug);
        const content = doc(secret, 'conversation');
        const rev = await revision(slug);
        await refused(slug, () => call('put_page', { slug, content, expected_revision: rev, wait_ms: 25_000 }), 'secret_in_write');
        await refused(slug, () => call('capture', { slug, content, expected_revision: rev }), 'secret_in_write');
        await refused(slug, () => call('edit_page', { slug, expected_revision: rev, edits: [{ old_text: 'Anchor line.', new_text: secret }] }), 'secret_in_write');
        await refused(slug, () => call('append_page', { slug, text: secret, wait_ms: 25_000 }), 'secret_in_write');
        await refused(slug, () => call('edit_page', { slug, expected_revision: rev, section: { heading: 'Turn', mode: 'replace', content: secret } }), 'secret_in_write');
        for (const [mode, text] of [['replace', content], ['append', secret]] as const) {
          const { id } = await stage(slug, [text], mode);
          await refused(slug, () => call('commit_page_upload', { upload_id: id, wait_ms: 0 }), 'secret_in_write');
          expect(await partsLeft(id)).toBe(0);
        }
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: 'redact' } }));
        const put = await succeed('put_page', { slug, content: doc(`Anchor line.\n\n${secret}`, 'conversation'), expected_revision: rev, wait_ms: 25_000 });
        const edit = await succeed('edit_page', { slug, expected_revision: await revision(slug), edits: [{ old_text: 'Anchor line.', new_text: secret }] });
        for (const out of [put, edit]) expect(out.json.secrets_redacted).toMatchObject({ count: 1 });
        await succeed('append_page', { slug, text: secret, wait_ms: 25_000 });
        const { truth } = await stored(slug);
        expect(truth.split('<REDACTED:')).toHaveLength(4);
        expect(truth).not.toMatch(/ghp_|Rs8Tu0/);
      } finally { rmSync(join(home, '.gbrain', 'config.json'), { force: true }); }
    }, 90_000);

    test('blanks above the fence of a whole page leave its frontmatter in place', async () => {
      const slug = 'notes/blank-above-example';
      await seed(slug, doc('Owner body.'));
      const page = `---\ntitle: Example Page\ntype: note\ncompany: Acme Example\n---\n\nOwner body, edited.\n`;
      for (const [i, lead] of ['', ' ', '\t', '\n  '].entries()) {
        const content = lead + fenceTranscriptText(page.replace('edited', `edited ${i}`), slug);
        const save = [() => call('put_page', { slug, content, expected_revision: rev, wait_ms: 25_000 }), () => upload(slug, content), () => call('capture', { slug, content, expected_revision: rev })];
        await promote(slug);
        const rev = await revision(slug);
        expect((await save[i % 3]!()).ok).toBe(true);
        expect(await stored(slug)).toMatchObject({ title: 'Example Page', truth: `Owner body, edited ${i}.`, frontmatter: { company: 'Acme Example' } });
      }
    }, 60_000);

    test('controls: put_page round trips, fresh uploads and local writes store what was sent', async () => {
      const slug = 'people/control-example';
      await seed(slug, PERSON, true);
      const before = await stored(slug);
      const page = await read(slug);
      await succeed('put_page', { slug, content: page.content, expected_revision: page.revision, wait_ms: 25_000 });
      expect(await stored(slug)).toEqual(before);
      expect((await upload(slug, doc('Fresh body.', 'person', 'Control Updated'))).ok).toBe(true);
      expect(await stored(slug)).toMatchObject({ title: 'Control Updated', truth: 'Fresh body.' });

      const local = 'notes/local-control-example';
      const literal = fenceTranscriptText('Literal local quote.', local);
      expect((await upload(local, doc(literal), 'create', false)).ok).toBe(true);
      await succeed('append_page', { slug: local, text: `Again:\n${literal}`, wait_ms: 25_000 }, false);
      expect((await stored(local)).truth.split(literal)).toHaveLength(3);
    }, 60_000);
  });
}
