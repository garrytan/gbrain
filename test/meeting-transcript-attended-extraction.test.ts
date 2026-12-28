/**
 * GST-5469 (GST-5452 Item 1): deterministic meeting & transcript `attended` link extraction.
 * All fixtures are strictly synthetic (alice-example, bob-example, carol-example, acme-example).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildPersonAttendanceIndex } from '../src/core/attendance-extraction.ts';
import { extractLinksFromFile } from '../src/commands/extract.ts';
import { extractPageLinks, makeResolver } from '../src/core/link-extraction.ts';
import { extractLinksForSlugs, extractStaleFromDB, runExtract } from '../src/commands/extract.ts';
import { renderMeetingPage } from '../src/core/meetings/render.ts';
import { operations } from '../src/core/operations.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const logger = { info() {}, warn() {}, error() {} };

describe('deterministic meeting & transcript attended extraction', () => {
  let engine: PGLiteEngine;
  let gitDir: string;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    gitDir = mkdtempSync(join(tmpdir(), 'gbrain-attended-extract-'));
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(gitDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await resetPgliteState(engine);
  });

  async function seedPerson(slug: string, title: string, fm: Record<string, unknown> = {}) {
    await engine.putPage(slug, {
      type: 'person',
      title,
      compiled_truth: `Profile for ${title}.`,
      timeline: '',
      frontmatter: { type: 'person', title, ...fm },
    });
  }

  async function putViaOp(slug: string, content: string) {
    const put = operations.find(op => op.name === 'put_page')!;
    const ctx = {
      engine,
      config: { engine: 'pglite' as const, embedding_disabled: true },
      remote: false,
      sourceId: 'default',
      dryRun: false,
      logger,
    };
    return put.handler(ctx as never, { slug, content });
  }

  async function attendedPeople(originSlug: string): Promise<string[]> {
    const rows = await engine.executeRaw<{ from_slug: string }>(
      `SELECT DISTINCT f.slug AS from_slug
         FROM links l
         JOIN pages f ON f.id = l.from_page_id
         JOIN pages t ON t.id = l.to_page_id
        WHERE l.link_type = 'attended' AND t.slug = $1
        ORDER BY f.slug`,
      [originSlug],
    );
    return rows.map(r => r.from_slug);
  }

  test('extracts attended edges from frontmatter attendees/participants/people/speakers (strings, objects, wikilinks, emails)', async () => {
    await seedPerson('people/alice-example', 'Alice Example', { email: 'alice@acme-example.com', aliases: ['Alice E.'] });
    await seedPerson('people/bob-example', 'Bob Example', { emails: ['bob@acme-example.com', 'bob.work@acme-example.com'] });
    await seedPerson('people/carol-example', 'Carol Example', { aliases: ['caroldev'] });
    await seedPerson('people/dana-example', 'Dana Example');

    const content = [
      '---',
      'type: meeting',
      'title: Quarterly Sync',
      'attendees:',
      '  - "[[people/alice-example]]"',
      '  - "External Guest <guest@stranger-example.org>"',
      'participants:',
      '  - name: Bob',
      '    email: bob.work@acme-example.com',
      '    role: CTO',
      'people:',
      '  - caroldev',
      'speakers:',
      '  - "Dana Example (Acme)"',
      '---',
      '# Quarterly Sync',
      '',
      'Discussed roadmap.',
    ].join('\n');

    await putViaOp('meetings/2026-06-01-quarterly', content);
    expect(await attendedPeople('meetings/2026-06-01-quarterly')).toEqual([
      'people/alice-example',
      'people/bob-example',
      'people/carol-example',
      'people/dana-example',
    ]);
  });

  test('extracts attended edges from Fireflies/connector renderMeetingPage output (Name <email> + transcript speaker turns)', async () => {
    await seedPerson('people/alice-example', 'Alice Example', { email: 'alice@acme-example.com' });
    await seedPerson('people/bob-example', 'Bob Example');

    const md = renderMeetingPage({
      id: 'mtg-1',
      title: 'Design Review',
      startedAt: '2026-06-02T17:00:00Z',
      durationSec: 1800,
      organizerEmail: 'alice@acme-example.com',
      attendees: [
        { name: 'Alice Example', email: 'alice@acme-example.com' },
        { name: 'External Visitor', email: 'visitor@external-example.org' },
      ],
      summary: 'Reviewed milestones.',
      actionItems: [],
      keywords: [],
      url: null,
      isFinal: true,
      transcript: [
        { speaker: 'Alice Example', startSec: 10, text: 'Welcome everyone.' },
        { speaker: 'Bob Example', startSec: 25, text: 'Glad to join.' },
        { speaker: 'Unknown speaker', startSec: 40, text: 'Background audio.' },
      ],
    }, { cfg: { provider: 'fireflies', privateOnly: false }, account: { userId: 'u1', name: 'Alice Example', email: 'alice@acme-example.com' } });

    await putViaOp('meetings/2026-06-02-design-review', md);
    expect(await attendedPeople('meetings/2026-06-02-design-review')).toEqual([
      'people/alice-example',
      'people/bob-example',
    ]);
  });

  test('extracts attended edges on transcript, conversation, call, source(subtype:transcript), and note(legacy_type:meeting) pages', async () => {
    await seedPerson('people/alice-example', 'Alice Example', { email: 'alice@acme-example.com' });
    await seedPerson('people/bob-example', 'Bob Example');

    await putViaOp('transcripts/2026-06-03-call', [
      '---',
      'type: transcript',
      'title: Customer Call',
      'participants:',
      '  - alice@acme-example.com',
      '---',
      '[00:00:12] Bob Example: Hello there.',
      '[00:00:20] Speaker 1: Testing.',
    ].join('\n'));

    await putViaOp('sources/2026-06-03-recording', [
      '---',
      'type: source',
      'subtype: transcript',
      'title: Product Recording',
      '---',
      '**Present:** Alice Example (Acme), Bob Example',
    ].join('\n'));

    await putViaOp('conversations/2026-06-03-sync', [
      '---',
      'type: conversation',
      'title: Team Sync',
      '---',
      '**Alice Example** (2026-06-03 9:00 AM): Good morning.',
      '**Bob Example** (2026-06-03 9:01 AM): Morning!',
    ].join('\n'));

    await putViaOp('notes/2026-06-03-legacy-meeting', [
      '---',
      'type: note',
      'legacy_type: meeting',
      'title: Legacy Sync',
      '---',
      '## Participants',
      '- [[people/alice-example]] (Acme)',
      '- Bob Example (Engineering)',
    ].join('\n'));

    // Plain note without legacy_type MUST NOT emit canonical attended edges.
    await putViaOp('notes/plain-note', [
      '---',
      'type: note',
      'title: Plain Note',
      'attendees:',
      '  - Alice Example',
      '---',
      'Attendees: Alice Example',
    ].join('\n'));

    expect(await attendedPeople('transcripts/2026-06-03-call')).toEqual(['people/alice-example', 'people/bob-example']);
    expect(await attendedPeople('sources/2026-06-03-recording')).toEqual(['people/alice-example', 'people/bob-example']);
    expect(await attendedPeople('conversations/2026-06-03-sync')).toEqual(['people/alice-example', 'people/bob-example']);
    expect(await attendedPeople('notes/2026-06-03-legacy-meeting')).toEqual(['people/alice-example', 'people/bob-example']);
    expect(await attendedPeople('notes/plain-note')).toEqual([]);
  });

  test('refuses ambiguous single-first-name collisions, duplicate emails/aliases, and negative qualifiers', async () => {
    await seedPerson('people/alice', 'Alice');
    await seedPerson('people/alice-example', 'Alice Example', { email: 'alice@acme-example.com', aliases: ['Shared Nick'] });
    await seedPerson('people/alice-other', 'Alice Other', { email: 'alice.other@acme-example.com', aliases: ['Shared Nick'] });
    await seedPerson('people/bob-example', 'Bob Example', { email: 'shared@acme-example.com' });
    await seedPerson('people/carol-example', 'Carol Example', { email: 'shared@acme-example.com' });
    await seedPerson('people/unique-example', 'Unique Example');

    const content = [
      '---',
      'type: meeting',
      'title: Ambiguity Guard Test',
      'attendees:',
      '  - Alice',
      '  - Shared Nick',
      '  - shared@acme-example.com',
      '  - Unique',
      '  - "Alice Example (absent)"',
      '  - "Bob Example (invited)"',
      '---',
      '**Attendees:** Alice, Unique, [[people/bob-example]] (declined)',
      '',
      '## Transcript',
      '**Alice** (00:00:05): Hi.',
      '**Unique** (00:00:10): Hello.',
      '**Alice Example** (00:00:15): Confirmed speaker.',
    ].join('\n');

    await putViaOp('meetings/2026-06-04-ambiguity', content);
    // ONLY the unambiguous full name "Alice Example" in the transcript resolves.
    // Bare "Alice" (collides between people/alice, people/alice-example, people/alice-other),
    // bare "Unique" (single first name with no exact match), "Shared Nick" (2 matches),
    // "shared@acme-example.com" (2 matches), and (absent)/(invited)/(declined) are all refused.
    expect(await attendedPeople('meetings/2026-06-04-ambiguity')).toEqual(['people/alice-example']);
  });

  test('explicit slug path people/alice resolves even when another Alice exists, while bare Alice stays refused', async () => {
    await seedPerson('people/alice', 'Alice');
    await seedPerson('people/alice-other', 'Alice Other');

    await putViaOp('meetings/2026-06-04-explicit-slug', [
      '---',
      'type: meeting',
      'title: Explicit Slug',
      'attendees:',
      '  - "[[people/alice]]"',
      '---',
      'Notes.',
    ].join('\n'));

    expect(await attendedPeople('meetings/2026-06-04-explicit-slug')).toEqual(['people/alice']);
  });

  test('preserves idempotency across put_page, extract --source db, extract --stale, and git-backed extractLinksForSlugs', async () => {
    await seedPerson('people/alice-example', 'Alice Example', { email: 'alice@acme-example.com' });
    await seedPerson('people/bob-example', 'Bob Example');

    const md = [
      '---',
      'type: meeting',
      'title: Sync Parity',
      'participants:',
      '  - "Alice Example <alice@acme-example.com>"',
      '---',
      'Attendees: [[people/alice-example]] (Acme), Bob Example',
    ].join('\n');

    await putViaOp('meetings/2026-06-05-parity', md);
    expect(await attendedPeople('meetings/2026-06-05-parity')).toEqual(['people/alice-example', 'people/bob-example']);

    // Re-extract via DB + stale + FS sync should remain idempotent with no duplicate rows
    await runExtract(engine, ['links', '--source', 'db', '--include-frontmatter']);
    await extractStaleFromDB(engine, { includeFrontmatter: true, dryRun: false, jsonMode: false, quiet: true, catchUp: true });

    mkdirSync(join(gitDir, 'people'), { recursive: true });
    mkdirSync(join(gitDir, 'meetings'), { recursive: true });
    writeFileSync(join(gitDir, 'people/alice-example.md'), '---\ntype: person\ntitle: Alice Example\nemail: alice@acme-example.com\n---\nAlice.');
    writeFileSync(join(gitDir, 'people/bob-example.md'), '---\ntype: person\ntitle: Bob Example\n---\nBob.');
    writeFileSync(join(gitDir, 'meetings/2026-06-05-parity.md'), md);

    await extractLinksForSlugs(engine, gitDir, ['meetings/2026-06-05-parity'], { sourceId: 'default', includeFrontmatter: true });

    expect(await attendedPeople('meetings/2026-06-05-parity')).toEqual(['people/alice-example', 'people/bob-example']);
    const counts = await engine.executeRaw<{ from_slug: string; link_source: string; n: number }>(
      `SELECT f.slug AS from_slug, l.link_source, count(*)::int AS n
         FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
        WHERE l.link_type = 'attended' AND t.slug = 'meetings/2026-06-05-parity'
        GROUP BY f.slug, l.link_source
        ORDER BY f.slug, l.link_source`,
    );
    expect(counts.every(c => Number(c.n) === 1)).toBe(true);
  });

  test('direct extractPageLinks supports accent-folded names and transcript ### Speaker headings', async () => {
    await seedPerson('people/jose-example', 'José Example');
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const result = await extractPageLinks(
      'transcripts/2026-06-06-interview',
      '## Transcript\n\n### Jose Example\nWelcome to the call.\n',
      { type: 'transcript' },
      'transcript' as never,
      resolver,
      { targetType: slug => slug === 'people/jose-example' ? 'person' : undefined },
    );
    expect(result.candidates.some(c => c.canonicalAttendance && c.targetSlug === 'people/jose-example')).toBe(true);
  });

  test('duplicate email behind many first-name prefix matches refuses deterministically, and ambiguous transcript wikilink blocks attendanceComplete', async () => {
    await seedPerson('people/sam-a', 'Sam Alpha', { email: 'sam@acme-example.com' });
    await seedPerson('people/sam-b', 'Sam Beta', { email: 'sam@acme-example.com' });
    await seedPerson('people/sam-c', 'Sam Gamma');
    await seedPerson('people/sam-d', 'Sam Delta');
    await seedPerson('people/sam-e', 'Sam Epsilon');
    await seedPerson('people/sam-f', 'Sam Zeta');

    const live = makeResolver(engine, { mode: 'live' });
    expect(await live.resolveAttendance!('Sam <sam@acme-example.com>', 'people')).toBeNull();
    expect(await live.resolveAttendance!('sam@acme-example.com', 'people')).toBeNull();

    const twoPeople = ['people/alice-one', 'people/alice-two'];
    const basenameResolver = {
      async resolve() { return null; },
      async resolveBasenameMatches() { return twoPeople; },
    };
    const r = await extractPageLinks(
      'transcripts/2026-06-15-ambig',
      'Attendees: [[alice]]',
      { type: 'transcript' },
      'transcript' as never,
      basenameResolver,
      { globalBasename: true, targetType: s => (twoPeople.includes(s) ? 'person' : undefined) },
    );
    expect(r.attendanceComplete).toBe(false);
    expect(r.candidates.filter(c => c.canonicalAttendance)).toEqual([]);
  });

  test('Step 11 & Pass 2 regressions: mailto:, conflicting email, diacritic parity, parenthetical links, 600+ turns, object-form slug, foreign source prefix', async () => {
    await seedPerson('people/alice-example', 'Alice Example', { email: 'alice@acme-example.com' });
    await seedPerson('people/bob-example', 'Bob Example');
    await seedPerson('people/carol-example', 'Carol Example');
    await seedPerson('people/jose-opaque-1', 'José Example');

    const live = makeResolver(engine, { mode: 'live', sourceId: 'default' });
    const idx = buildPersonAttendanceIndex([
      { slug: 'people/alice-example', title: 'Alice Example', email: 'alice@acme-example.com' },
      { slug: 'people/bob-example', title: 'Bob Example' },
      { slug: 'people/carol-example', title: 'Carol Example' },
      { slug: 'people/jose-opaque-1', title: 'José Example' },
    ]);

    // mailto: works identically on live SQL and indexed resolver
    expect(await live.resolveAttendance!('mailto:alice@acme-example.com', 'people')).toBe('people/alice-example');
    expect(idx.resolve('mailto:alice@acme-example.com', 'people', 'default')).toMatchObject({ status: 'matched', slug: 'people/alice-example' });

    // Conflicting explicit email refuses namesake fallback on both paths; person without email still matches by name
    expect(await live.resolveAttendance!('Alice Example <alice@other-org.example>', 'people')).toBeNull();
    expect(idx.resolve('Alice Example <alice@other-org.example>', 'people', 'default')).toEqual({ status: 'unmatched' });
    expect(await live.resolveAttendance!('Bob Example <bob@acme-example.com>', 'people')).toBe('people/bob-example');
    expect(idx.resolve('Bob Example <bob@acme-example.com>', 'people', 'default')).toMatchObject({ status: 'matched', slug: 'people/bob-example' });

    // Diacritic parity: unique folded title matches, duplicate folded titles stay ambiguous on both paths
    expect(await live.resolveAttendance!('Jose Example', 'people')).toBe('people/jose-opaque-1');
    await seedPerson('people/jose-opaque-2', 'Jose Example');
    const liveAmb = makeResolver(engine, { mode: 'live', sourceId: 'default' });
    expect(await liveAmb.resolveAttendance!('Jose Example', 'people')).toBeNull();

    // Extended Latin Unicode fold parity (Zora vs Žora) and scalar emails parity
    await seedPerson('people/zora-opaque-1', 'Zora Example');
    await seedPerson('people/zora-opaque-2', 'Žora Example');
    await seedPerson('people/scalar-em', 'Scalar Email', { emails: 'scalar@one.example' } as never);
    const liveExt = makeResolver(engine, { mode: 'live', sourceId: 'default' });
    expect(await liveExt.resolveAttendance!('Zora Example', 'people')).toBeNull();
    expect(await liveExt.resolveAttendance!('Scalar Email <scalar@other.example>', 'people')).toBeNull();
    expect(await liveExt.resolveAttendance!('scalar@one.example', 'people')).toBe('people/scalar-em');

    // Parenthetical qualifier containing another wikilink OR markdown link does not assert the nested person attended
    // NFKD-before-lower parity on styled Unicode letters (e.g. mathematical bold 𝐀lice)
    await seedPerson('people/math-alice-1', 'Alice Math');
    await seedPerson('people/math-alice-2', '\u{1D400}lice Math');
    const liveMath = makeResolver(engine, { mode: 'live', sourceId: 'default' });
    expect(await liveMath.resolveAttendance!('Alice Math', 'people')).toBeNull();

    for (const parenLine of [
      'Attendees: [[people/alice-example]] (standing in for [[people/bob-example]])',
      'Attendees: [[people/alice-example]](standing in for [[people/bob-example]])',
      'Attendees: [[people/alice-example]] (standing in for [Bob](../people/bob-example.md))',
    ]) {
      const parenRes = await extractPageLinks('meetings/2026-06-20-paren', parenLine, { type: 'meeting' }, 'meeting', live, {
        targetType: s => (s.startsWith('people/') ? 'person' : undefined),
      });
      expect(parenRes.candidates.filter(c => c.canonicalAttendance)).toEqual([]);
    }

    // 600 repeated speaker turns do not hide a 3rd speaker joining on turn 600
    const turns: string[] = [];
    for (let i = 0; i < 300; i++) {
      turns.push(`Alice Example [00:${String(i % 60).padStart(2, '0')}]: turn ${i}`);
      turns.push(`Bob Example [00:${String(i % 60).padStart(2, '0')}]: reply ${i}`);
    }
    turns.push('Carol Example [59:59]: joining late.');
    const lateRes = await extractPageLinks('transcripts/2026-06-21-long', turns.join('\n'), { type: 'transcript' }, 'transcript' as never, live, {
      targetType: s => (s.startsWith('people/') ? 'person' : undefined),
    });
    expect(lateRes.candidates.filter(c => c.canonicalAttendance).map(c => c.targetSlug).sort()).toEqual([
      'people/alice-example',
      'people/bob-example',
      'people/carol-example',
    ]);

    // Object-form unresolved explicit slug (nested, root, empty name, generic-named slug) holds attendanceComplete = false
    for (const entry of [
      { name: 'Missing Person', slug: 'people/missing-example' },
      { name: 'Missing Person', slug: 'missing-example' },
      { name: '', slug: 'missing-example' },
      { slug: 'host' },
    ]) {
      const objRes = await extractPageLinks(
        'meetings/2026-06-22-obj',
        'Notes only.',
        { type: 'meeting', attendees: [entry] },
        'meeting',
        live,
        { targetType: s => (s.startsWith('people/') ? 'person' : undefined) },
      );
      expect(objRes.attendanceComplete).toBe(false);
    }

    // Two-pass basename discovery exposes mixed-type matches and refuses foreign-qualified [[work:alice-example]]
    const discovered: string[] = [];
    const mixedResolver = {
      async resolve() { return null; },
      async resolveAttendance() { return null; },
      async resolveBasenameMatches(n: string) {
        return n === 'shared-name' ? ['team/shared-name', 'companies/shared-name'] : n === 'work:alice-example' ? ['team/workalice-example'] : [];
      },
    };
    await extractPageLinks(
      'meetings/2026-06-24-mixed',
      'Notes.',
      { type: 'meeting', attendees: ['[[shared-name]]', '[[work:alice-example]]'] },
      'meeting',
      mixedResolver,
      { globalBasename: true, onResolvedFrontmatterTarget: s => discovered.push(s) },
    );
    expect(discovered.sort()).toEqual(['companies/shared-name', 'team/shared-name']);
    const pass2Mixed = await extractPageLinks(
      'meetings/2026-06-24-mixed',
      'Notes.',
      { type: 'meeting', attendees: ['[[shared-name]]', '[[work:alice-example]]'] },
      'meeting',
      mixedResolver,
      { globalBasename: true, targetType: s => s.startsWith('team/') ? 'person' : s.startsWith('companies/') ? 'company' : undefined },
    );
    expect(pass2Mixed.candidates.filter(c => c.linkType === 'attended').map(c => c.fromSlug)).toEqual(['team/shared-name']);
    // Same foreign-qualified refusal when resolver omits resolveAttendance (including local dir-hint collision)
    const noAttResolver = {
      async resolve(n: string, dirHint?: string | string[]) {
        return dirHint === 'people' && n.replace(/[^a-z0-9-]/gi, '').toLowerCase() === 'workalice-example' ? 'people/workalice-example' : null;
      },
      resolveBasenameMatches: mixedResolver.resolveBasenameMatches,
    };
    const passNoAtt = await extractPageLinks(
      'meetings/2026-06-24-mixed', 'Notes.', { type: 'meeting', attendees: ['[[work:alice-example]]', 'work:alice-example'] }, 'meeting', noAttResolver,
      { globalBasename: true, targetType: s => (s.startsWith('team/') || s.startsWith('people/')) ? 'person' : undefined },
    );
    expect(passNoAtt.candidates.filter(c => c.linkType === 'attended')).toEqual([]);

    // File extractor rejects foreign source prefix
    const fsLinks = await extractLinksFromFile(
      '---\ntype: meeting\nattendees:\n  - work:people/alice-example\n---\nAttendees: work:people/alice-example\n',
      'meetings/2026-06-23-foreign.md',
      new Set(['people/alice-example', 'meetings/2026-06-23-foreign']),
      { includeFrontmatter: true, sourceId: 'default', pageTypes: new Map([['people/alice-example', 'person']]) },
    );
    expect(fsLinks.filter(l => l.link_type === 'attended')).toEqual([]);
  });
});
