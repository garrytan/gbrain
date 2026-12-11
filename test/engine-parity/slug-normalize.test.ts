/**
 * BrainEngine parity — slugs in one normal form: lowercase, then Unicode NFC (normalizeSlug, src/core/utils.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with
 *    GBRAIN_TEST_RUST_ARM=1), `putPage` stores a decomposed (NFD) slug in NFC, get_page answers a capitalised
 *    or decomposed spelling of a stored slug with that page, and the shared link extractor turns an NFD
 *    wikilink into the NFC slug the engine stored. A put_page by the exact decomposed spelling a page is still
 *    stored under is refused with the same text (detail legacy_slug_spelling); nothing moves and no twin appears. A
 *    delete_page, add_tag, remove_tag, add_timeline_entry, edit_page and append_page by the decomposed spelling a page is stored under
 *    change that row in place (the same answers as on a normalized slug), and no twin appears.
 *    A put by the stored decomposed spelling is refused whether or not a composed twin exists. A read of a slug that no stored page
 *    spells exactly finds the stored spelling that normalizeSlug maps to it (also `Unicode/CAFÉ-İ` for `cafe\u0301-i\u0307`),
 *    and rows in another source never use up the candidates a readable source holds.
 *    A DIRECT `putPage` (no operation layer, so no admission refusal and no stored-slug scope) by the exact spelling a
 *    page is stored under writes the normal form and leaves the stored row untouched: the same two rows on every arm.
 *    A read that finds no page by any exact spelling, and two stored spellings that normalize to the asked slug, is refused.
 *  - Regression: an engine that keeps the caller's NFD bytes (two pages that print the same name), or an op
 *    path that looks the raw spelling up and answers page_not_found for `People/Alice-Example`.
 *  - Why existing coverage misses it: every parity case writes and reads lowercase NFC slugs.
 *  - Seam: none. Real engines; get_page runs through the registry operation.
 *
 * Rust arm known stops (each case asserts the exact Rust answer, then rethrows or throws the typed refusal):
 *  - a page under an older decomposed or capitalised spelling: capability `pages` (rustLegacySpellingStop, docs/designs/RUST_ENGINE.md
 *    row 50). The Rust store writes every slug in normal form, as the TS engines now do, and keeps no other spelling, so the
 *    cases that address such a stored decomposed spelling (put refusal, delete, restore, the in-place writes) stop there,
 *    before their journal steps run.
 *  - a page a seed stored with capitals (Rust store keeps the seed's spelling; a put lowercases): the store serves the row
 *    under its exact spelling (readPageSnapshot and getPage read the exact key, `exactSlug`; a write under `withStoredSlug`
 *    changes that row in place, keeping its stored spelling), and a capital spelling no row holds answers nothing, as on
 *    PGLite, never the lowercase page. A put by the exact stored spelling is refused by the op's admission, as on every arm.
 *  - ambiguity refusal: member `executeRaw`, capability `raw_sql` (Rust raw-sql area): the case stores two capitalised
 *    rows by renaming them, which needs raw SQL; and the Rust store lowercases every slug it stores or reads, so it can hold
 *    neither capitalised spelling. Rust must keep a stored slug's capitals and read a slug exactly as sent for the refusal
 *    (built in TS from `executeRaw` over pages) to be reachable.
 *  - delete_page, add_tag, remove_tag, add_timeline_entry, edit_page and append_page by the stored spelling: member `executeRaw`, capability `raw_sql` (Rust
 *    persistence area): each next reads through raw SQL (executeRaw), which the Rust store does not serve, so the op
 *    stops before it writes. When it does, Rust must delete the row it stored, by the spelling it stored.
 *  - get_page: member `readPageSnapshot`, option `resolveAlias` (Rust pages area, store-members/pages.ts):
 *    the Rust store does not serve resolveAlias on master yet, so the op refuses before any slug is read.
 *  - put refusal beside a composed twin, and the final-review reads (a Unicode-expansion spelling, out-of-scope rows crowding the
 *    candidates): the puts stop at the admission read as above, and the reads store their rows by renaming them, which stops at `executeRaw` / `raw_sql`.
 *  - legacy-spelling put refusal: member `executeRaw`, capability `raw_sql` (Rust persistence area): put_page reads
 *    its source row for admission through raw SQL, which the Rust store does not serve, so the op stops before
 *    admission. When it does, Rust must answer the same refusal text (it is built in TS admission from
 *    readPageSnapshot of the lowercased spelling).
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { extractPageLinks } from '../../src/core/link-extraction.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { randomUUID } from 'node:crypto';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { runTakes } from '../../src/commands/takes.ts';
import { withStoredSlug } from '../../src/core/utils.ts';
import { exaQueryForPerson, readPeople } from '../../src/core/entities/evidence/people.ts';

const arms = parityArms(testBackends());
// Write operations start a persistence consumer keyed on the engine the case receives (the harness's recording
// wrapper), which the harness reset does not stop. Stop it when the case ends, so its projection and effect work
// cannot run into the next case's reset (a Postgres deadlock on `DELETE FROM sources` under the stress gate).
const parityTest: typeof arms.parityTest = (name, opts, scenario) => arms.parityTest(name, opts, async (engine, ...rest) => {
  try { return await scenario(engine, ...rest); } finally { await disposePersistenceConsumer(engine); }
});

/**
 * Seeds pages into a Rust store the way a shadow seed does (seed/core.rs keeps a primary's stored spelling; a Rust put
 * never stores one). A commit-log store that has committed nothing is fresh for a seed (seed.rs skips the open-time log
 * meta while no record exists), so the same cases run on the multi-user arms too.
 */
async function seedPages(brain: { importRelation(...args: unknown[]): Promise<unknown> }, seedId: string, rows: unknown[]): Promise<void> {
  await brain.importRelation(seedId, 'pages', rows, null);
}

const NFC_CAFE = 'notes/café';
const NFC_ZOE = 'people/zoë-example';
const NFD_ZOE = 'people/zoë-example';
const LEGACY_REFUSAL = (stored: string, composed: string) => `Page ${stored} is stored under an older decomposed Unicode spelling of its name, so a put by that spelling is refused and nothing was changed. `
  + `To move the page to the normal spelling ${composed}, preview gbrain repair slug-spelling --source default, then run the apply command it prints after the owner agrees; until then the page cannot be replaced by put.`;
const AMBIGUOUS_REFUSAL = (asked: string, decomposed: string, composed: string) => `The slug "${asked}" is ambiguous: this brain stores two pages whose slugs read the same, "${decomposed}" (decomposed, with capitals) and "${composed}" (composed, with capitals), and "${asked}" is neither of them exactly.`;
// A Rust write ends on the first store member the engine does not serve. readPersistenceBrainId (import part A) and the
// local writer row (import part B) are served now, so a write next meets a raw SQL read (for put_page, the admission read
// of the source row, ADMISSION_SOURCE_SQL in persistence/page-mutations.ts), which import part E serves.
const RUST_JOURNAL_STOP =
  "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.";
const RUST_RAW_SQL_STOP =
  "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.";
const RUST_RESOLVE_ALIAS_STOP =
  "This brain's engine does not support readPageSnapshot (option resolveAlias) yet (it needs the pages capability), so nothing ran.";

/**
 * The Rust store keeps every slug in its normal form (lowercase, then NFC, as `validate_slug` writes it), so it cannot hold
 * a page under an older decomposed or capitalised spelling (named stop, docs/designs/RUST_ENGINE.md row 50). A case that
 * needs such a page stores it, checks the store kept the normal form, and stops on the typed refusal. Owner: lane 1 (pages).
 */
async function rustLegacySpellingStop(engine: BrainEngine, stored: string, title: string): Promise<never> {
  const page = await engine.putPage(stored, { type: 'note', title, compiled_truth: 'Old.', timeline: '' });
  expect(page.slug).toBe(stored.toLowerCase().normalize('NFC'));
  throw capabilityMissing('pages', 'a page under an older decomposed or capitalised slug spelling (the Rust store keeps every slug in normal form)', 'partial');
}

/**
 * Stores one page under the capital spelling `stored` (and nothing else yet): a Rust seed keeps a primary's stored spelling
 * (seed/core.rs) and needs an empty store, so it runs first in its case; the SQL arms rename a normal-form row.
 */
async function storeCapitalRow(engine: BrainEngine, backend: string, stored: string, seedId: string, id: string, type = 'note'): Promise<void> {
  const lower = stored.toLowerCase();
  if (backend === 'rust') {
    const store = await (engine as unknown as { storeFor(member: string): Promise<{ brain: { importRelation(...args: unknown[]): Promise<unknown> } }> }).storeFor('getPage');
    const now = new Date().toISOString();
    await seedPages(store.brain, seedId, [{ id, source_id: 'default', slug: stored, type, title: 'Cap', compiled_truth: 'Stored.',
      timeline: '', frontmatter: '{}', knowledge_revision: randomUUID(), created_at: now, updated_at: now }]);
  } else {
    await engine.putPage(lower, { type, title: 'Cap', compiled_truth: 'Stored.', timeline: '' });
    await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, lower]);
  }
}

/** The run's thrown message, or 'ok'. */
async function outcome(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'ok'; } catch (error) { return (error as Error).message; }
}

function ctx(engine: BrainEngine): OperationContext {
  return { engine, config: { engine: engine.kind, embedding_disabled: true } as never, remote: false, sourceId: 'default',
    dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
}

describe('engine parity: slug normal form', () => {
  parityTest('get_page reads a capitalised or decomposed spelling of the stored slug', { methods: ['putPage', 'readPageSnapshot'] }, async (engine, backend) => {
    await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Alice.', timeline: '' });
    await engine.putPage(NFC_CAFE, { type: 'note', title: 'Cafe', compiled_truth: 'Coffee.', timeline: '' });
    const reads = [];
    for (const asked of ['People/Alice-Example', 'notes/café', 'NOTES/CAFÉ']) {
      try {
        const page = await operationsByName.get_page!.handler(ctx(engine), { slug: asked }) as { slug: string; title: string };
        reads.push({ asked, slug: page.slug, title: page.title });
      } catch (e) {
        if (backend === 'rust') expect((e as Error).message).toBe(RUST_RESOLVE_ALIAS_STOP);
        throw e;
      }
    }
    expect(reads.map(r => r.slug)).toEqual(['people/alice-example', NFC_CAFE, NFC_CAFE]);
    return reads;
  });

  parityTest('pages-01: a page written once opens by a mixed-case and by a decomposed-accent spelling of its slug, with the same page on every arm', { methods: ['putPage', 'readPageSnapshot'] }, async (engine, backend) => {
    await engine.putPage('people/charlie-example', { type: 'person', title: 'Charlie Example', compiled_truth: 'Charlie.', timeline: '' });
    await engine.putPage('places/caf\u00e9-example', { type: 'note', title: 'Cafe Example', compiled_truth: 'Coffee.', timeline: '' });
    const reads: Array<{ asked: string; slug: string; title: string }> = [];
    for (const asked of ['People/Charlie-Example', 'places/cafe\u0301-example']) {
      try {
        const page = await operationsByName.get_page!.handler(ctx(engine), { slug: asked }) as { slug: string; title: string };
        reads.push({ asked, slug: page.slug, title: page.title });
      } catch (e) {
        // master's Rust adapter has no readPageSnapshot resolveAlias, so the arm stops on this typed refusal; it never refuses the read itself.
        if (backend === 'rust') expect((e as Error).message).toBe(RUST_RESOLVE_ALIAS_STOP);
        throw e;
      }
    }
    expect(reads).toEqual([
      { asked: 'People/Charlie-Example', slug: 'people/charlie-example', title: 'Charlie Example' },
      { asked: 'places/cafe\u0301-example', slug: 'places/caf\u00e9-example', title: 'Cafe Example' },
    ]);
    return reads;
  });

  parityTest('putPage stores an NFD slug in NFC, and an NFD wikilink names that page', { methods: ['putPage', 'getPage'] }, async (engine) => {
    const stored = await engine.putPage(NFD_ZOE, { type: 'person', title: 'Zoe', compiled_truth: 'Zoe.', timeline: '' });
    const extracted = await extractPageLinks('people/hal-example', `Hal knows [[${NFD_ZOE}]].`, {}, 'person', { resolve: async () => null });
    const targets = extracted.candidates.map(c => c.targetSlug);
    const found = await engine.getPage(targets[0]!);
    expect({ stored: stored.slug, targets, found: found?.slug ?? null }).toEqual({ stored: NFC_ZOE, targets: [NFC_ZOE], found: NFC_ZOE });
    return { stored: stored.slug, targets, found: found?.slug ?? null };
  });
  parityTest('a put by the stored decomposed spelling of a page is refused with the same text, and nothing changes', { methods: ['putPage', 'readPageSnapshot'] }, async (engine, backend) => {
    const stored = 'notes/legacy-cafe\u0301';
    const composed = 'notes/legacy-caf\u00e9';
    // A page written before writes composed slugs: the TS engines compose, so the row is moved back to the old spelling.
    if (backend === 'rust') await rustLegacySpellingStop(engine, stored, 'Legacy');
    else {
      await engine.putPage(composed, { type: 'note', title: 'Legacy', compiled_truth: 'Old.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, composed]);
    }
    const before = await engine.readPageSnapshot(stored, { sourceId: 'default', includeDeleted: true });
    const answers: Array<{ code: unknown; detail: unknown; message: string }> = [];
    for (const extra of [{}, { expected_revision: before!.revision }]) {
      try {
        await operationsByName.put_page!.handler(ctx(engine), { slug: stored, content: '---\ntype: note\ntitle: Legacy\n---\nNew.\n', request_id: randomUUID(), ...extra });
        answers.push({ code: null, detail: null, message: 'written' });
      } catch (e) {
        answers.push({ code: (e as { code?: unknown }).code, detail: (e as { detail?: unknown }).detail, message: (e as Error).message });
      }
    }
    const after = await engine.readPageSnapshot(stored, { sourceId: 'default', includeDeleted: true });
    const twin = await engine.readPageSnapshot(composed, { sourceId: 'default', includeDeleted: true });
    const result = { answers, unchanged: after?.revision === before?.revision && after?.page.compiled_truth === before?.page.compiled_truth, twin: twin?.page.slug ?? null };
    const refusal = { code: 'invalid_params', detail: 'legacy_slug_spelling', message: LEGACY_REFUSAL(stored, composed) };
    expect(result).toEqual({ answers: [refusal, refusal], unchanged: true, twin: null });
    return result;
  });
  parityTest('two pages stored under spellings of one slug: a read that finds neither exactly is refused with both named, byte for byte', { methods: ['putPage', 'getPage'] }, async (engine, backend) => {
    const nfd = 'Notes/Ambig-Cafe\u0301';
    const nfc = 'Notes/Ambig-Caf\u00e9';
    const asked = 'notes/ambig-cafe\u0301';
    // Both rows carry capitals, so the lowercase the caller sent matches neither exactly and neither normalizes to it.
    const store = async (slug: string, title: string) => {
      await engine.putPage('notes/ambig-seed', { type: 'note', title, compiled_truth: 'Body.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [slug, 'notes/ambig-seed']);
    };
    try { await store(nfd, 'Decomposed'); await store(nfc, 'Composed'); } catch (e) {
      if (backend === 'rust') expect((e as Error).message).toBe(RUST_RAW_SQL_STOP);
      throw e;
    }
    let answer: { code: unknown; detail: unknown; message: string };
    try {
      await operationsByName.get_page!.handler(ctx(engine), { slug: asked });
      answer = { code: null, detail: null, message: 'read' };
    } catch (e) {
      answer = { code: (e as { code?: unknown }).code, detail: (e as { detail?: unknown }).detail, message: (e as Error).message };
    }
    expect(answer).toEqual({ code: 'invalid_params', detail: 'ambiguous_slug', message: AMBIGUOUS_REFUSAL(asked, nfd, nfc) });
    return answer;
  });
  parityTest('delete_page by the stored decomposed spelling soft-deletes that row in place, with no composed twin', { methods: ['putPage', 'readPageSnapshot'] }, async (engine, backend) => {
    const stored = 'notes/del-cafe\u0301';
    const composed = 'notes/del-caf\u00e9';
    if (backend === 'rust') await rustLegacySpellingStop(engine, stored, 'Delete me');
    else {
      await engine.putPage(composed, { type: 'note', title: 'Delete me', compiled_truth: 'Old.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, composed]);
    }
    const before = await engine.readPageSnapshot(stored, { sourceId: 'default', includeDeleted: true });
    let out: { slug: string; status: string; noop: boolean };
    try {
      out = await operationsByName.delete_page!.handler(ctx(engine), { slug: stored, expected_revision: before!.revision, request_id: randomUUID() }) as typeof out;
    } catch (e) {
      if (backend === 'rust') { expect((e as Error).message).toBe(RUST_JOURNAL_STOP); throw e; }
      throw e;
    }
    const after = await engine.readPageSnapshot(stored, { sourceId: 'default', includeDeleted: true });
    const twin = await engine.readPageSnapshot(composed, { sourceId: 'default', includeDeleted: true });
    const result = { slug: out.slug, status: out.status, noop: out.noop, deletedInPlace: after?.page.deleted_at != null, twin: twin?.page.slug ?? null };
    expect(result).toEqual({ slug: stored, status: 'soft_deleted', noop: false, deletedInPlace: true, twin: null });
    return result;
  });
  parityTest('restore_page by the stored decomposed spelling restores the row delete_page soft-deleted by it, with no composed twin', { methods: ['putPage', 'readPageSnapshot'] }, async (engine, backend) => {
    const stored = 'notes/res-cafe\u0301';
    const composed = 'notes/res-caf\u00e9';
    if (backend === 'rust') await rustLegacySpellingStop(engine, stored, 'Restore me');
    else {
      await engine.putPage(composed, { type: 'note', title: 'Restore me', compiled_truth: 'Old.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, composed]);
    }
    const revision = async () => (await engine.readPageSnapshot(stored, { sourceId: 'default', includeDeleted: true }))!.revision;
    let out: { slug: string };
    try {
      await operationsByName.delete_page!.handler(ctx(engine), { slug: stored, expected_revision: await revision(), request_id: randomUUID() });
      out = await operationsByName.restore_page!.handler(ctx(engine), { slug: stored, expected_revision: await revision(), request_id: randomUUID() }) as typeof out;
    } catch (e) {
      if (backend === 'rust') { expect((e as Error).message).toBe(RUST_JOURNAL_STOP); throw e; }
      throw e;
    }
    const after = await engine.readPageSnapshot(stored, { sourceId: 'default', includeDeleted: true });
    const twin = await engine.readPageSnapshot(composed, { sourceId: 'default', includeDeleted: true });
    const result = { slug: out.slug, restoredInPlace: after !== null && after.page.deleted_at == null, twin: twin?.page.slug ?? null };
    expect(result).toEqual({ slug: stored, restoredInPlace: true, twin: null });
    return result;
  });
  parityTest('delete_page then restore_page by an ordinary slug bring the page back as it was', { methods: ['putPage', 'readPageSnapshot'] }, async (engine) => {
    const slug = 'notes/del-restore-plain';
    await engine.putPage(slug, { type: 'note', title: 'Plain', compiled_truth: 'Body.', timeline: '' });
    const revision = async () => (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision;
    const deleted = await operationsByName.delete_page!.handler(ctx(engine), { slug, expected_revision: await revision(), request_id: randomUUID() }) as { slug: string; status: string; noop: boolean };
    const restored = await operationsByName.restore_page!.handler(ctx(engine), { slug, expected_revision: await revision(), request_id: randomUUID() }) as { slug: string; status: string };
    const page = await engine.readPageSnapshot(slug, { sourceId: 'default' });
    const result = { deleted: { slug: deleted.slug, status: deleted.status, noop: deleted.noop }, restored: { slug: restored.slug, status: restored.status },
      live: page !== null && page.page.deleted_at == null, body: page?.page.compiled_truth ?? null };
    expect(result).toEqual({ deleted: { slug, status: 'soft_deleted', noop: false }, restored: { slug, status: 'restored' }, live: true, body: 'Body.' });
    return result;
  });
  parityTest('two stored spellings of one slug, one with a capital: a read that finds neither exactly never answers the other one', { methods: ['readPageSnapshot', 'getPage'] }, async (engine, backend) => {
    // One lowercase decomposed row and one composed row with a capital accent: both normalize to the asked slug, and the
    // caller's spelling matches neither exactly.
    const nfd = 'notes/pair-cafe\u0301';
    const capital = 'notes/pair-caf\u00c9';
    const asked = 'Notes/pair-caf\u00e9';
    if (backend === 'rust') {
      // A Rust put stores the slug in normal form; a seed keeps a primary's stored spelling (seed/core.rs), and a seed
      // needs an empty store, so both rows go in first, in one seed.
      const store = await (engine as unknown as { storeFor(member: string): Promise<{ brain: { importRelation(...args: unknown[]): Promise<unknown> } }> }).storeFor('getPage');
      const now = new Date().toISOString();
      const row = (id: string, slug: string, title: string) => ({ id, source_id: 'default', slug, type: 'note', title, compiled_truth: `${title}.`,
        timeline: '', frontmatter: '{}', knowledge_revision: randomUUID(), created_at: now, updated_at: now });
      await seedPages(store.brain, 'seed-pair-spellings', [row('90061', nfd, 'Decomposed'), row('90062', capital, 'Capital')]);
    } else {
      for (const [slug, title] of [[nfd, 'Decomposed'], [capital, 'Capital']] as const) {
        await engine.putPage('notes/pair-seed', { type: 'note', title, compiled_truth: `${title}.`, timeline: '' });
        await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [slug, 'notes/pair-seed']);
      }
    }
    let answer: { code: unknown; detail: unknown; message: string };
    try {
      const page = await operationsByName.get_page!.handler(ctx(engine), { slug: asked }) as { slug: string };
      answer = { code: null, detail: null, message: `read ${page.slug}` };
    } catch (e) {
      answer = { code: (e as { code?: unknown }).code, detail: (e as { detail?: unknown }).detail ?? null, message: (e as Error).message };
    }
    expect({ code: answer.code, detail: answer.detail, namesBoth: answer.message.includes(nfd) && answer.message.includes(capital) })
      .toEqual({ code: 'invalid_params', detail: 'ambiguous_slug', namesBoth: true });
    return answer;
  });
  parityTest('a put by the exact spelling of a page stored with capitals is refused, and no lowercase twin is written', { methods: ['readPageSnapshot', 'listPages'] }, async (engine, backend) => {
    const stored = 'Notes/Seed-Cap';
    const lower = 'notes/seed-cap';
    if (backend === 'rust') {
      // A Rust put stores the slug lowercased; a shadow seed keeps a primary's stored spelling (seed/core.rs), so the case
      // stores the capital row the way a seed does.
      const store = await (engine as unknown as { storeFor(member: string): Promise<{ brain: { importRelation(...args: unknown[]): Promise<unknown> } }> }).storeFor('getPage');
      const now = new Date().toISOString();
      await seedPages(store.brain, 'seed-slug-normalize', [{ id: '90001', source_id: 'default', slug: stored, type: 'note', title: 'Cap', compiled_truth: 'Old.',
        timeline: '', frontmatter: '{}', knowledge_revision: randomUUID(), created_at: now, updated_at: now }]);
    } else {
      await engine.putPage(lower, { type: 'note', title: 'Cap', compiled_truth: 'Old.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, lower]);
    }
    const pages = async () => (await engine.listPages({ includeDeleted: true })).map(p => ({ slug: p.slug, body: p.compiled_truth })).sort((a, b) => a.slug.localeCompare(b.slug));
    const before = await pages();
    let answer: { code: unknown; detail: unknown };
    try {
      await operationsByName.put_page!.handler(ctx(engine), { slug: stored, content: '---\ntype: note\ntitle: Cap\n---\nNew.\n', request_id: randomUUID() });
      answer = { code: null, detail: null };
    } catch (e) {
      answer = { code: (e as { code?: unknown }).code, detail: (e as { detail?: unknown }).detail };
    }
    const result = { answer, before, after: await pages() };
    expect(result).toEqual({ answer: { code: 'invalid_params', detail: 'legacy_slug_spelling' }, before: [{ slug: stored, body: 'Old.' }], after: [{ slug: stored, body: 'Old.' }] });
    return result;
  });
  parityTest('ontology_propose and takes horizon set by a stored decomposed spelling act on that page, not on its composed look-alike', { methods: ['putPage', 'addTakesBatch'] }, async (engine, backend) => {
    const stored = 'people/look-zoe\u0308';
    const composed = 'people/look-zo\u00eb';
    try {
      await engine.putPage(composed, { type: 'person', title: 'Decomposed', compiled_truth: 'Old.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, composed]);
      await engine.putPage(composed, { type: 'person', title: 'Composed', compiled_truth: 'Look-alike.', timeline: '' });
      const idOf = async (slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
      const [storedId, composedId] = [await idOf(stored), await idOf(composed)];
      await engine.addTakesBatch([
        { page_id: storedId, row_num: 1, claim: 'Decomposed claim', kind: 'bet', holder: 'world', weight: 0.6, since_date: '2025-01-01' },
        { page_id: composedId, row_num: 1, claim: 'Composed claim', kind: 'bet', holder: 'world', weight: 0.6, since_date: '2025-01-01' },
      ]);
      await operationsByName.ontology_propose!.handler(ctx(engine), { entity: stored, dimension: 'role', value: 'advisor' });
      const quiet = console.log;
      console.log = () => {};
      try { await runTakes(engine, ['horizon', 'set', stored, '--row', '1', '--date', '2026-06-30']); } finally { console.log = quiet; }
      const facts = await engine.executeRaw<{ entity_slug: string }>('SELECT DISTINCT entity_slug FROM facts WHERE entity_slug IN ($1, $2)', [stored, composed]);
      const horizons = await engine.executeRaw<{ slug: string }>(
        `SELECT DISTINCT p.slug FROM take_horizons h JOIN takes t ON t.id = h.take_id JOIN pages p ON p.id = t.page_id WHERE p.slug IN ($1, $2)`, [stored, composed]);
      const result = { facts: facts.map(f => f.entity_slug), horizons: horizons.map(h => h.slug) };
      expect(result).toEqual({ facts: [stored], horizons: [stored] });
      return result;
    } catch (e) {
      if (backend === 'rust') { expect((e as Error).message).toBe(RUST_RAW_SQL_STOP); throw e; }
      throw e;
    }
  });
  parityTest('add_tag, remove_tag, add_timeline_entry, edit_page and append_page by the stored decomposed spelling change that row in place, with no composed twin', { methods: ['putPage', 'readPageSnapshot'] }, async (engine, backend) => {
    const stored = 'notes/write-cafe\u0301';
    const composed = 'notes/write-caf\u00e9';
    if (backend === 'rust') await rustLegacySpellingStop(engine, stored, 'Write');
    else {
      await engine.putPage(composed, { type: 'note', title: 'Write', compiled_truth: 'Body.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, composed]);
      await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = $1', [stored]);
    }
    const revision = async () => (await engine.readPageSnapshot(stored, { sourceId: 'default' }))!.revision;
    const outputs: Array<{ op: string; slug: unknown; status: unknown; noop: unknown }> = [];
    const run = async (op: string, params: Record<string, unknown>) => {
      try {
        const out = await operationsByName[op]!.handler(ctx(engine), { slug: stored, ...params }) as { slug?: unknown; status?: unknown; noop?: unknown };
        outputs.push({ op, slug: out.slug, status: out.status, noop: out.noop });
      } catch (e) {
        if (backend === 'rust') expect((e as Error).message).toBe(RUST_JOURNAL_STOP);
        throw e;
      }
    };
    await run('add_tag', { tag: 'added' });
    await run('add_tag', { tag: 'gone' });
    await run('remove_tag', { tag: 'gone' });
    await run('add_timeline_entry', { date: '2026-03-04', summary: 'added entry' });
    await run('edit_page', { expected_revision: await revision(), edits: [{ old_text: 'Body.', new_text: 'Changed.' }] });
    await run('append_page', { text: 'Appended.', request_id: randomUUID() });
    const rows = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE slug LIKE $1 ORDER BY slug', ['notes/write-caf%']);
    const tags = await engine.executeRaw<{ tag: string }>('SELECT t.tag FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY t.tag', [stored]);
    const timeline = await engine.executeRaw<{ summary: string }>('SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1', [stored]);
    const page = (await engine.readPageSnapshot(stored, { sourceId: 'default' }))!.page;
    const body = page.compiled_truth, whole = `${page.compiled_truth}\n${page.timeline}`;
    const result = { outputs, rows: rows.map(r => r.slug), tags: tags.map(t => t.tag), timeline: timeline.map(t => t.summary), changed: body.includes('Changed.'), appended: whole.includes('Appended.') };
    expect(result).toEqual({
      outputs: [
        { op: 'add_tag', slug: stored, status: 'ok', noop: false }, { op: 'add_tag', slug: stored, status: 'ok', noop: false }, { op: 'remove_tag', slug: stored, status: 'ok', noop: false },
        { op: 'add_timeline_entry', slug: stored, status: 'ok', noop: false }, { op: 'edit_page', slug: stored, status: 'created_or_updated', noop: false },
        { op: 'append_page', slug: stored, status: undefined, noop: undefined },
      ],
      rows: [stored], tags: ['added'], timeline: ['added entry'], changed: true, appended: true });
    return result;
  });
  parityTest('a capital spelling never answers its lowercase look-alike: get_page and the snapshot batch read the exact key (case-only collision)', { methods: ['readPageSnapshot', 'readPageSnapshotsBatch'] }, async (engine, backend) => {
    const stored = 'Notes/Case-Report';
    const lower = 'notes/case-report';
    if (backend === 'rust') {
      // A Rust put stores the slug lowercased; a seed keeps a primary's stored spelling (seed/core.rs), and a seed needs
      // an empty store, so the capital row goes in first.
      const store = await (engine as unknown as { storeFor(member: string): Promise<{ brain: { importRelation(...args: unknown[]): Promise<unknown> } }> }).storeFor('getPage');
      const now = new Date().toISOString();
      await seedPages(store.brain, 'seed-case-collision', [{ id: '90021', source_id: 'default', slug: stored, type: 'note', title: 'Capital', compiled_truth: 'Capital.',
        timeline: '', frontmatter: '{}', knowledge_revision: randomUUID(), created_at: now, updated_at: now }]);
    } else {
      await engine.putPage('notes/case-report-seed', { type: 'note', title: 'Capital', compiled_truth: 'Capital.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, 'notes/case-report-seed']);
    }
    await engine.putPage(lower, { type: 'note', title: 'Lower', compiled_truth: 'Lower.', timeline: '' });
    await engine.putPage('notes/only-lower', { type: 'note', title: 'Only', compiled_truth: 'Only.', timeline: '' });
    // The batch reads each ref by its exact key: a capital spelling no page holds answers nothing, not the lowercase page.
    const batch = await engine.readPageSnapshotsBatch([{ slug: 'Notes/Only-Lower', sourceId: 'default' }, { slug: stored, sourceId: 'default' }]);
    const batchRead = [...batch.snapshots.values()].map(s => ({ slug: s.page.slug, body: s.page.compiled_truth }));
    const lowerRead = await operationsByName.get_page!.handler(ctx(engine), { slug: lower }) as { slug: string; compiled_truth: string };
    const capitalPage = await operationsByName.get_page!.handler(ctx(engine), { slug: stored }) as { slug: string; compiled_truth: string };
    const capital = { slug: capitalPage.slug, body: capitalPage.compiled_truth };
    const result = { batchRead, lower: { slug: lowerRead.slug, body: lowerRead.compiled_truth }, capital };
    expect(result).toEqual({ batchRead: [{ slug: stored, body: 'Capital.' }], lower: { slug: lower, body: 'Lower.' }, capital: { slug: stored, body: 'Capital.' } });
    return result;
  });

  parityTest('every write by the exact spelling of a capital-stored page changes that row in place, with no lowercase twin (the merge base answered page_not_found)', { methods: ['putPage', 'readPageSnapshot'] }, async (engine, backend) => {
    const stored = 'Notes/Write-Cap';
    const lower = 'notes/write-cap';
    if (backend === 'rust') {
      // A seed keeps a primary's stored spelling (seed/core.rs), and a seed needs a store that has committed nothing, so the
      // capital row goes in first, the way a seed stores it. A Rust put stores a slug lowercased, and an exact read of a
      // capital spelling the store does not hold answers nothing, as on PGLite, never the lowercase page. A write by the
      // capital-stored spelling then changes that row in place, keeping its stored spelling.
      const store = await (engine as unknown as { storeFor(member: string): Promise<{ brain: { importRelation(...args: unknown[]): Promise<unknown> } }> }).storeFor('getPage');
      const now = new Date().toISOString();
      await seedPages(store.brain, 'seed-write-cap', [{ id: '90041', source_id: 'default', slug: stored, type: 'note', title: 'Cap', compiled_truth: 'Body.',
        timeline: '', frontmatter: '{}', knowledge_revision: randomUUID(), created_at: now, updated_at: now }]);
      await engine.putPage('Notes/Other-Cap', { type: 'note', title: 'Other', compiled_truth: 'Other.', timeline: '' });
      expect(await engine.readPageSnapshot('Notes/Other-Cap', { sourceId: 'default' })).toBeNull();
      expect((await engine.readPageSnapshot('notes/other-cap', { sourceId: 'default' }))?.page.slug).toBe('notes/other-cap');
    } else {
      await engine.putPage(lower, { type: 'note', title: 'Cap', compiled_truth: 'Body.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, lower]);
      await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = $1', [stored]);
    }
    const revision = async () => (await engine.readPageSnapshot(stored, { sourceId: 'default', includeDeleted: true }))!.revision;
    const outputs: Array<{ op: string; slug: unknown }> = [];
    const run = async (op: string, params: Record<string, unknown>) => {
      const out = await operationsByName[op]!.handler(ctx(engine), { slug: stored, ...params }) as { slug?: unknown };
      outputs.push({ op, slug: out.slug });
    };
    await run('add_tag', { tag: 'cap' });
    await run('add_timeline_entry', { date: '2026-03-04', summary: 'cap entry' });
    await run('edit_page', { expected_revision: await revision(), edits: [{ old_text: 'Body.', new_text: 'Changed.' }] });
    await run('append_page', { text: 'Appended.', request_id: randomUUID() });
    await run('delete_page', { expected_revision: await revision() });
    // The SQL arms read the rows back with raw SQL; the Rust engine has no SQL dialect (a permanent named loss), so its arm
    // reads the same facts through the typed members: the pages whose slug lowercases to `lower`, with their deleted state,
    // and the capital row's tags from its snapshot.
    const rows = backend === 'rust'
      ? (await engine.listPages({ includeDeleted: true }))
        .filter(p => p.slug.toLowerCase() === lower)
        .sort((a, b) => a.slug.localeCompare(b.slug))
        .map(p => ({ slug: p.slug, deleted: p.deleted_at !== null && p.deleted_at !== undefined }))
      : await engine.executeRaw<{ slug: string; deleted: boolean }>('SELECT slug, deleted_at IS NOT NULL AS deleted FROM pages WHERE lower(slug) = $1 ORDER BY slug', [lower]);
    const tags = backend === 'rust'
      ? (await engine.readPageSnapshot(stored, { sourceId: 'default', includeDeleted: true }))!.tags
      : (await engine.executeRaw<{ tag: string }>('SELECT t.tag FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1', [stored])).map(t => t.tag);
    const result = { outputs, rows, tags };
    expect(result).toEqual({
      outputs: ['add_tag', 'add_timeline_entry', 'edit_page', 'append_page', 'delete_page'].map(op => ({ op, slug: stored })),
      rows: [{ slug: stored, deleted: true }], tags: ['cap'] });
    return result;
  });

  parityTest('a put by the stored decomposed spelling is refused even when its composed twin exists, and neither page changes', { methods: ['putPage', 'readPageSnapshot'] }, async (engine, backend) => {
    const stored = 'notes/twin-cafe\u0301';
    const composed = 'notes/twin-caf\u00e9';
    if (backend === 'rust') await rustLegacySpellingStop(engine, stored, 'Legacy');
    else {
      await engine.putPage(composed, { type: 'note', title: 'Legacy', compiled_truth: 'Old.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, composed]);
      await engine.putPage(composed, { type: 'note', title: 'Twin', compiled_truth: 'Twin.', timeline: '' });
    }
    const read = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!;
    const before = { stored: (await read(stored)).revision, composed: (await read(composed)).revision };
    let answer: { code: unknown; detail: unknown; message: string };
    try {
      await operationsByName.put_page!.handler(ctx(engine), { slug: stored, content: '---\ntype: note\ntitle: Legacy\n---\nNew.\n', request_id: randomUUID() });
      answer = { code: null, detail: null, message: 'written' };
    } catch (e) {
      answer = { code: (e as { code?: unknown }).code, detail: (e as { detail?: unknown }).detail, message: (e as Error).message };
    }
    const result = { answer, unchanged: (await read(stored)).revision === before.stored && (await read(composed)).revision === before.composed };
    expect(result).toEqual({ answer: { code: 'invalid_params', detail: 'legacy_slug_spelling', message: LEGACY_REFUSAL(stored, composed) }, unchanged: true });
    return result;
  });
  parityTest('a direct putPage by the exact spelling of a capital-stored page writes the normal form, beside the stored row', { methods: ['putPage', 'readPageSnapshot', 'listPages'] }, async (engine, backend) => {
    const stored = 'Notes/Direct-Cap';
    const lower = 'notes/direct-cap';
    if (backend === 'rust') {
      // A Rust put stores the slug lowercased; a seed keeps a primary's stored spelling (seed/core.rs), and a seed needs
      // an empty store, so the capital row goes in first, the way a seed stores it.
      const store = await (engine as unknown as { storeFor(member: string): Promise<{ brain: { importRelation(...args: unknown[]): Promise<unknown> } }> }).storeFor('getPage');
      const now = new Date().toISOString();
      await seedPages(store.brain, 'seed-direct-put', [{ id: '90071', source_id: 'default', slug: stored, type: 'note', title: 'Cap', compiled_truth: 'Old.',
        timeline: '', frontmatter: '{}', knowledge_revision: randomUUID(), created_at: now, updated_at: now }]);
    } else {
      await engine.putPage(lower, { type: 'note', title: 'Cap', compiled_truth: 'Old.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, lower]);
      await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = $1', [stored]);
    }
    // A DIRECT engine.putPage: no operation layer, so no admission refusal (legacy-slug-put) and no withStoredSlug.
    // The SQL engines' validateSlug keys the normal form with no scope set, so the upsert writes the lowercase
    // row beside the stored capital one, which keeps its body (the exact-key read answers it unchanged).
    const written = await engine.putPage(stored, { type: 'note', title: 'Cap', compiled_truth: 'New.', timeline: '' });
    const kept = await engine.readPageSnapshot(stored, { sourceId: 'default', includeDeleted: true });
    // Every page whose slug lowercases to the stored spelling, with its body and deleted state, read through the
    // typed members on every arm (the Rust engine has no SQL dialect, a permanent named loss).
    const rows = (await engine.listPages({ includeDeleted: true }))
      .filter(p => p.slug.toLowerCase() === lower)
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map(p => ({ slug: p.slug, body: p.compiled_truth, deleted: p.deleted_at !== null && p.deleted_at !== undefined }));
    const result = { written: { slug: written.slug, body: written.compiled_truth }, storedKept: kept?.page.compiled_truth ?? null, rows };
    expect(result).toEqual({
      written: { slug: lower, body: 'New.' },
      storedKept: 'Old.',
      rows: [
        { slug: lower, body: 'New.', deleted: false },
        { slug: stored, body: 'Old.', deleted: false },
      ],
    });
    return result;
  });

  parityTest('a tag, version or chunk write by a capital spelling no page holds misses as the SQL engines do, and the lowercase page is untouched', { methods: ['putPage', 'addTag', 'removeTag', 'pruneFrontmatterTags', 'createVersion', 'upsertChunks', 'deleteChunks', 'getTags', 'getChunks', 'getVersions'] }, async (engine) => {
    const lower = 'notes/lower-only';
    const capital = 'Notes/Lower-Only';
    await engine.putPage(lower, { type: 'note', title: 'Lower', compiled_truth: 'Body.', timeline: '' });
    await engine.addTag(lower, 'manual');
    await engine.addTag(lower, 'fm', { tagSource: 'frontmatter' });
    await engine.upsertChunks(lower, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Kept.' }]);
    // Each SQL statement compares `slug = $1` as sent: no page is stored as Notes/Lower-Only, so addTag and createVersion
    // throw not-found and removeTag, pruneFrontmatterTags and deleteChunks change nothing. None falls back to the normal form.
    const result = {
      addTag: await outcome(() => engine.addTag(capital, 'added')),
      removeTag: await outcome(() => engine.removeTag(capital, 'manual')),
      prune: await outcome(() => engine.pruneFrontmatterTags(capital, [])),
      createVersion: await outcome(() => engine.createVersion(capital)),
      deleteChunks: await outcome(() => engine.deleteChunks(capital)),
      tags: await engine.getTags(lower),
      chunks: (await engine.getChunks(lower, { includeUnsealed: true })).map(c => c.chunk_text),
      versions: (await engine.getVersions(lower)).length,
    };
    expect(result).toEqual({
      addTag: 'addTag failed: page "Notes/Lower-Only" (source=default) not found',
      removeTag: 'ok',
      prune: 'ok',
      createVersion: 'createVersion failed: page "Notes/Lower-Only" (source=default) not found',
      deleteChunks: 'ok',
      tags: ['fm', 'manual'],
      chunks: ['Kept.'],
      versions: 0,
    });
    return result;
  });

  parityTest('upsertChunks by a capital spelling writes the normal-form page unless the stored-slug scope names that spelling, as validateSlug does', { methods: ['putPage', 'upsertChunks', 'getChunks'] }, async (engine, backend) => {
    const stored = 'Notes/Cap-Chunks';
    const lower = 'notes/cap-chunks';
    await storeCapitalRow(engine, backend, stored, 'seed-cap-chunks', '90081');
    await engine.putPage(lower, { type: 'note', title: 'Lower', compiled_truth: 'Lower.', timeline: '' });
    const texts = async (slug: string) => (await engine.getChunks(slug, { includeUnsealed: true })).map(c => c.chunk_text);
    await engine.upsertChunks(stored, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Unscoped.' }]);
    const unscoped = { stored: await texts(stored), lower: await texts(lower) };
    await engine.transaction(tx => withStoredSlug(stored, () =>
      tx.upsertChunks(stored, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Scoped.' }])));
    const result = { unscoped, scoped: { stored: await texts(stored), lower: await texts(lower) } };
    expect(result).toEqual({
      unscoped: { stored: [], lower: ['Unscoped.'] },
      scoped: { stored: ['Scoped.'], lower: ['Unscoped.'] },
    });
    return result;
  });

  parityTest('sealChunks by a capital spelling seals the normal-form page unless the stored-slug scope names that spelling, as validateSlug does', { methods: ['putPage', 'sealChunks', 'getChunks'] }, async (engine, backend) => {
    const stored = 'Notes/Cap-Seal';
    const lower = 'notes/cap-seal';
    await storeCapitalRow(engine, backend, stored, 'seed-cap-seal', '90085');
    await engine.putPage(lower, { type: 'note', title: 'Lower', compiled_truth: 'Lower.', timeline: '' });
    const texts = async (slug: string) => (await engine.getChunks(slug, { includeUnsealed: true })).map(c => c.chunk_text);
    // SQL sealChunks runs validateSlug first, then reads the page snapshot and its revision at that key: with no scope the
    // normal-form page, under withStoredSlug the row stored under the scope's exact spelling (its revision, not the twin's).
    await engine.sealChunks(stored, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Unscoped.' }]);
    const unscoped = { stored: await texts(stored), lower: await texts(lower) };
    await engine.transaction(tx => withStoredSlug(stored, () =>
      tx.sealChunks(stored, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: 'Scoped.' }])));
    const result = { unscoped, scoped: { stored: await texts(stored), lower: await texts(lower) } };
    expect(result).toEqual({
      unscoped: { stored: [], lower: ['Unscoped.'] },
      scoped: { stored: ['Scoped.'], lower: ['Unscoped.'] },
    });
    return result;
  });

  parityTest('a rejected revision check on upsertChunks or sealChunks by a capital spelling reports the revision at the key validateSlug chose, beside a lowercase legacy twin', { methods: ['upsertChunks', 'sealChunks'] }, async (engine, backend) => {
    // Three rows whose slugs all normalize to one name: the capital decomposed spelling the scope names, a lowercase
    // decomposed legacy row, and the composed normal form. validateSlug picks the scope's exact row, else the normal form;
    // a read that lowercases without composing would pick the legacy row.
    const stored = 'Notes/Cafe\u0301-Chunk-Rev';
    const legacy = 'notes/cafe\u0301-chunk-rev';
    const normal = 'notes/caf\u00e9-chunk-rev';
    const rev: Record<string, string> = { [stored]: randomUUID(), [legacy]: randomUUID(), [normal]: randomUUID() };
    if (backend === 'rust') {
      const store = await (engine as unknown as { storeFor(member: string): Promise<{ brain: { importRelation(...args: unknown[]): Promise<unknown> } }> }).storeFor('getPage');
      const now = new Date().toISOString();
      await seedPages(store.brain, 'seed-chunk-rev', [[stored, '90111'], [legacy, '90112'], [normal, '90113']].map(([slug, id]) => ({ id, source_id: 'default', slug,
        type: 'note', title: 'Rev', compiled_truth: 'Rev.', timeline: '', frontmatter: '{}', knowledge_revision: rev[slug!], created_at: now, updated_at: now })));
    } else {
      for (const slug of [normal, stored, legacy]) {
        await engine.putPage('notes/chunk-rev-seed', { type: 'note', title: 'Rev', compiled_truth: 'Rev.', timeline: '' });
        await engine.executeRaw('UPDATE pages SET slug = $1, knowledge_revision = $2 WHERE slug = $3', [slug, rev[slug], 'notes/chunk-rev-seed']);
      }
    }
    const chunk = [{ chunk_index: 0, chunk_source: 'compiled_truth' as const, chunk_text: 'Stale.' }];
    const reported = async (member: 'upsertChunks' | 'sealChunks', scoped: boolean) => {
      try {
        await engine.transaction(tx => {
          const write = () => tx[member](stored, chunk, { expectedRevision: randomUUID() });
          return scoped ? withStoredSlug(stored, write) : write();
        });
        return 'ok';
      } catch (error) {
        const current = (error as { currentRevision?: unknown }).currentRevision;
        return current === rev[stored] ? 'stored row' : current === rev[normal] ? 'normal-form row' : current === rev[legacy] ? 'legacy row' : `other: ${String(current)}`;
      }
    };
    const result = {
      upsertChunks: { scoped: await reported('upsertChunks', true), unscoped: await reported('upsertChunks', false) },
      sealChunks: { scoped: await reported('sealChunks', true), unscoped: await reported('sealChunks', false) },
    };
    expect(result).toEqual({
      upsertChunks: { scoped: 'stored row', unscoped: 'normal-form row' },
      sealChunks: { scoped: 'stored row', unscoped: 'normal-form row' },
    });
    return result;
  });

  parityTest('a page key locked under the stored-slug scope is not a scope for a later put: an unscoped put in that transaction writes the normal form', { methods: ['lockPageKeys', 'putPage', 'listPages'] }, async (engine, backend) => {
    const stored = 'Notes/Cap-Locked';
    const lower = 'notes/cap-locked';
    await storeCapitalRow(engine, backend, stored, 'seed-cap-locked', '90091');
    // validateSlug keeps the scope's spelling, so the lock holds the exact capital key; the put after it runs with no
    // scope, so the SQL engines store the normal form beside the capital row. A held key never stands in for the scope.
    const written = await engine.transaction(async tx => {
      await withStoredSlug(stored, () => tx.lockPageKeys([{ sourceId: 'default', slug: stored }]));
      return tx.putPage(stored, { type: 'note', title: 'Cap', compiled_truth: 'New.', timeline: '' });
    });
    const rows = (await engine.listPages({ includeDeleted: true }))
      .filter(p => p.slug.toLowerCase() === lower)
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map(p => ({ slug: p.slug, body: p.compiled_truth }));
    const result = { written: written.slug, rows };
    expect(result).toEqual({
      written: lower,
      rows: [{ slug: lower, body: 'New.' }, { slug: stored, body: 'Stored.' }],
    });
    return result;
  });

  parityTest('getTags and getVersions by a capital spelling read the row stored under it, not its lowercase twin, as slug = $1 does', { methods: ['putPage', 'addTag', 'createVersion', 'getTags', 'getVersions'] }, async (engine, backend) => {
    const stored = 'Notes/Cap-Tags';
    const lower = 'notes/cap-tags';
    await storeCapitalRow(engine, backend, stored, 'seed-cap-tags', '90095');
    await engine.addTag(stored, 'held');
    await engine.createVersion(stored);
    await engine.putPage(lower, { type: 'note', title: 'Lower', compiled_truth: 'Lower.', timeline: '' });
    await engine.addTag(lower, 'twin');
    await engine.putPage('notes/lower-tags', { type: 'note', title: 'Only', compiled_truth: 'Only.', timeline: '' });
    await engine.addTag('notes/lower-tags', 'only');
    await engine.createVersion('notes/lower-tags');
    const titles = async (slug: string) => (await engine.getVersions(slug)).map(v => v.title);
    const result = {
      tags: { stored: await engine.getTags(stored), lower: await engine.getTags(lower), unheld: await engine.getTags('Notes/Lower-Tags') },
      versions: { stored: await titles(stored), lower: await titles(lower), unheld: await titles('Notes/Lower-Tags') },
    };
    expect(result).toEqual({
      tags: { stored: ['held'], lower: ['twin'], unheld: [] },
      versions: { stored: ['Cap'], lower: [], unheld: [] },
    });
    return result;
  });

  parityTest('a rejected revision check by a capital spelling reports the revision at the key validateSlug chose: the scope\'s exact row, else the normal form', { methods: ['putPage'] }, async (engine, backend) => {
    const stored = 'Notes/Cap-Rev';
    const lower = 'notes/cap-rev';
    await storeCapitalRow(engine, backend, stored, 'seed-cap-rev', '90099');
    const storedRev = (await engine.transaction(tx => withStoredSlug(stored, () =>
      tx.putPage(stored, { type: 'note', title: 'Cap', compiled_truth: 'Held.', timeline: '' })))).knowledge_revision;
    const twinRev = (await engine.putPage(lower, { type: 'note', title: 'Lower', compiled_truth: 'Lower.', timeline: '' })).knowledge_revision;
    const reported = async (scoped: boolean) => {
      try {
        await engine.transaction(tx => {
          const put = () => tx.putPage(stored, { type: 'note', title: 'Cap', compiled_truth: 'Stale.', timeline: '' }, { expectedRevision: randomUUID() });
          return scoped ? withStoredSlug(stored, put) : put();
        });
        return 'ok';
      } catch (error) {
        const current = (error as { currentRevision?: unknown }).currentRevision;
        return current === storedRev ? 'stored row' : current === twinRev ? 'normal-form row' : `other: ${String(current)}`;
      }
    };
    const result = { revisions: typeof storedRev === 'string' && storedRev !== twinRev, scoped: await reported(true), unscoped: await reported(false) };
    expect(result).toEqual({ revisions: true, scoped: 'stored row', unscoped: 'normal-form row' });
    return result;
  });

  parityTest('the Exa company clue reads the sensitivity tags of the company row stored under a capital spelling, not its twin', { methods: ['putPage', 'addTag', 'removeTag', 'addLink', 'getTags', 'getLinks', 'listEntityKeyRows'] }, async (engine, backend) => {
    const stored = 'Companies/Cap-Family';
    const lower = 'companies/cap-family';
    const person = 'people/cap-clue-example';
    await storeCapitalRow(engine, backend, stored, 'seed-cap-family', '90097', 'company');
    await engine.putPage(lower, { type: 'company', title: 'Twin', compiled_truth: 'Twin.', timeline: '' });
    await engine.putPage(person, { type: 'person', title: 'Cap Clue Example', compiled_truth: 'Person.', timeline: '' });
    // gbrain-allow-direct-insert: test fixture edge
    await engine.addLink(person, stored, '', 'works_at', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
    await engine.addTag(stored, 'family');
    const query = async () => exaQueryForPerson(engine, (await readPeople(engine, '', true)).get(`default\t${person}`)!);
    // A family tag on the linked company keeps its title out of the query; the twin has no tag and must not stand in.
    const tagged = await query();
    await engine.removeTag(stored, 'family');
    const result = { tagged, untagged: await query() };
    expect(result).toEqual({
      tagged: { blocked: 'no_clue' },
      untagged: { query: 'Cap Clue Example Cap', name: 'Cap Clue Example', clue: 'Cap' },
    });
    return result;
  });

  parityTest('a stored spelling that normalizeSlug maps to the asked slug answers it, including a capital that lowercases to two characters', { methods: ['putPage', 'getPage'] }, async (engine, backend) => {
    const stored = 'Unicode/CAF\u00c9-\u0130';
    try {
      await engine.putPage('unicode/seed', { type: 'note', title: 'Expansion', compiled_truth: 'Body.', timeline: '' });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2', [stored, 'unicode/seed']);
    } catch (e) {
      if (backend === 'rust') expect((e as Error).message).toBe(RUST_RAW_SQL_STOP);
      throw e;
    }
    const page = await operationsByName.get_page!.handler(ctx(engine), { slug: 'unicode/cafe\u0301-i\u0307' }) as { slug: string; title: string };
    expect({ slug: page.slug, title: page.title }).toEqual({ slug: stored, title: 'Expansion' });
    return { slug: page.slug, title: page.title };
  });
  parityTest('rows of another source never use up the candidates the readable source holds: two readable spellings are ambiguous, byte for byte', { methods: ['putPage', 'getPage'] }, async (engine, backend) => {
    const spell = (bits: number) => 'f7/' + [...'abcdefgh'].map((c, i) => (bits >> i) & 1 ? c.toUpperCase() : c).join('');
    const put = async (slug: string, sourceId: string) => {
      await engine.putPage('f7/seed', { type: 'note', title: slug, compiled_truth: 'Body.', timeline: '' }, { sourceId });
      await engine.executeRaw('UPDATE pages SET slug = $1 WHERE slug = $2 AND source_id = $3', [slug, 'f7/seed', sourceId]);
    };
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('beta', 'beta') ON CONFLICT DO NOTHING`);
      for (let bits = 1; bits <= 24; bits++) await put(spell(bits), 'beta');
      await put(spell(128), 'default');
      await put(spell(255), 'default');
    } catch (e) {
      if (backend === 'rust') expect((e as Error).message).toBe(RUST_RAW_SQL_STOP);
      throw e;
    }
    let answer: { code: unknown; detail: unknown; named: boolean };
    try {
      await operationsByName.get_page!.handler(ctx(engine), { slug: 'F7/ABCDEFGH' });
      answer = { code: null, detail: null, named: false };
    } catch (e) {
      const message = (e as Error).message;
      answer = { code: (e as { code?: unknown }).code, detail: (e as { detail?: unknown }).detail, named: message.includes(JSON.stringify(spell(255))) && message.includes(JSON.stringify(spell(128))) };
    }
    expect(answer).toEqual({ code: 'invalid_params', detail: 'ambiguous_slug', named: true });
    return answer;
  });
});
