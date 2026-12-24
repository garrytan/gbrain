/**
 * Records what a purge takes away in shipped GBrain, for the Rust store to take away the same and no more: random brains in PGLite, a few deletes
 * and purges in each through GBrain's own `delete_page`, after each purge what is left and what is deleted, and at the end what can be read again once
 * every deleted page is restored. Made-up data only.
 * tests/shipped_purges.rs compares them. Run it at the root of the repository, with the commit it runs on:
 *   COMMIT=<sha> bun rust-next/stage1-integrated/crates/gbrain-records/tests/record-purges.ts <brains> <seed> <out.json>
 */
import { writeFileSync } from 'node:fs';
import { PGLiteEngine } from '../../../../../src/core/pglite-engine.ts';
import { projectionEligibleSql, rederiveHiddenSql } from '../../../../../src/core/eligibility/sql.ts';
import { submitPageMutation } from '../../../../../src/core/persistence/page-mutations.ts';

const [brains, seed, out] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]!];
let state = seed >>> 0;
const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const below = (n: number) => Math.floor(next() * n);
const chance = (p: number) => next() < p;

const engine = new PGLiteEngine();
await engine.connect({});
await engine.initSchema();
const sql = <T = Record<string, unknown>>(q: string, p: unknown[] = []) => engine.executeRaw<T>(q, p);
const ctx = { engine, sourceId: 's', config: { engine: 'pglite' }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
const cases: unknown[] = [];
const tally: Record<string, number> = {};
const count = (what: string) => { tally[what] = (tally[what] ?? 0) + 1; };

for (let b = 0; b < brains; b++) {
  await sql(`DELETE FROM derivation_inputs`); await sql(`DELETE FROM needs_rederive`);
  await sql(`TRUNCATE facts, takes, timeline_entries, pages, links, page_versions, slug_aliases, slug_rename_history CASCADE`);
  await sql(`DELETE FROM sources WHERE id <> 'default'`);
  await sql(`INSERT INTO sources (id, name) VALUES ('s', 's')`);
  const pages: Array<{ id: number; slug: string }> = [];
  const some = (max: number) => { const all = new Set<number>(); for (let i = below(max + 1); i > 0 && pages.length; i--) all.add(below(pages.length)); return [...all]; };
  const maybe = (p: number) => chance(p) && pages.length ? below(pages.length) : null;
  const says = async (table: string, id: number, inputs: number[]) => {
    for (const i of inputs) await sql(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ($1, $2, 'pages', $3, 's')`, [table, String(id), String(pages[i]!.id)]);
  };
  const said: unknown[] = [];
  const ids = { facts: new Map<number, number>(), takes: new Map<number, number>(), entries: new Map<number, number>() };
  for (let n = 0; n < 9; n++) {
    // Written by a job from what it read, or by a person who may name another page.
    const taken = chance(0.5) ? some(2) : [], names = taken.length || chance(0.5) ? null : maybe(0.8);
    const type = names === null ? 'note' : ['note', 'atom', 'event', 'question'][below(4)]!, name = names === null ? '' : pages[names]!.slug;
    const fm = names === null ? {} : type === 'note' || type === 'question' ? { derived_from: name } : type === 'atom' ? { source_slug: name, visibility: 'world' } : { captured_via: 'life-chronicle:meeting', event: { depth: name }, visibility: 'world' };
    const [row] = await sql<{ id: number }>(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('s', $1, $2, $1, $3, '', $4::text::jsonb) RETURNING id`, [`p${n}`, type, `text ${n}`, JSON.stringify(fm)]);
    pages.push({ id: Number(row!.id), slug: `p${n}` });
    await says('pages', Number(row!.id), taken);
    said.push({ op: 'page', slug: `p${n}`, type, frontmatter: fm, taken });
  }
  for (let n = 0; n < 24; n++) {
    // The same words are often said twice.
    const words = `${['one', 'two', 'three', 'four'][below(4)]} thing that was said`, taken = chance(0.6) ? some(2) : [], key = n;
    switch (below(4)) {
      case 0: {
        const held = maybe(0.8), about = maybe(0.6);
        // It may say which page it was read from, in one of two ways.
        const read = maybe(0.5), how = read === null ? null : ['session', 'context'][below(2)]!, name = read === null ? '' : pages[read]!.slug;
        const [row] = await sql<{ id: number }>(`INSERT INTO facts (source_id, entity_slug, fact, visibility, source, source_markdown_slug, row_num, source_session, context) VALUES ('s', $1, $2, 'world', $5, $3, $4, $6, $7) RETURNING id`,
          [about === null ? null : pages[about]!.slug, words, held === null ? null : pages[held]!.slug, held === null ? null : n + 1, how === null ? 'mcp:remember' : 'mcp:put_page', how === 'session' ? `put_page:${name}` : null, how === 'context' ? name : null]);
        ids.facts.set(Number(row!.id), key); await says('facts', Number(row!.id), taken);
        said.push({ op: 'fact', key, words, held, about, taken, read, how }); break;
      }
      case 1: {
        const page = below(9);
        const [row] = await sql<{ id: number }>(`INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES ($1, $2, $3, 'take', 'world') RETURNING id`, [pages[page]!.id, n + 1, words]);
        ids.takes.set(Number(row!.id), key); await says('takes', Number(row!.id), taken);
        said.push({ op: 'take', key, words, page, taken }); break;
      }
      case 2: {
        const page = below(9), event = maybe(0.3);
        const [row] = await sql<{ id: number }>(`INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id) VALUES ($1, date '2026-01-02' + $2::int, 's', $3, '', $4) RETURNING id`, [pages[page]!.id, n, words, event === null ? null : pages[event]!.id]);
        ids.entries.set(Number(row!.id), key); await says('timeline_entries', Number(row!.id), taken);
        said.push({ op: 'entry', key, words, page, event, taken }); break;
      }
      default: {
        const from = below(9), to = (from + 1 + below(8)) % 9, stated = maybe(0.3);
        await sql(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source, context, origin_page_id) VALUES ($1, $2, $3, 'manual', $4, $5)`, [pages[from]!.id, pages[to]!.id, `kind${key}`, words, stated === null ? null : pages[stated]!.id]);
        said.push({ op: 'link', key, words, from, to, stated });
      }
    }
  }
  const look = async () => {
    const got = async (kind: keyof typeof ids, q: string) => (await sql<{ id: number }>(q)).map(r => ids[kind].get(Number(r.id))!).sort((a, z) => a - z);
    const rows = await sql<{ slug: string; deleted: boolean; hidden: boolean }>(`SELECT p.slug, p.deleted_at IS NOT NULL AS deleted, NOT ${rederiveHiddenSql('pages', 'p')} AS hidden FROM pages p`);
    const number = (r: { slug: string }) => Number(r.slug.slice(1)), sorted = (a: typeof rows) => a.map(number).sort((x, y) => x - y);
    return {
      live: sorted(rows.filter(r => !r.deleted)), deleted: sorted(rows.filter(r => r.deleted)), held_back: sorted(rows.filter(r => !r.deleted && r.hidden)),
      facts: await got('facts', `SELECT f.id FROM facts f WHERE f.expired_at IS NULL AND ${projectionEligibleSql('facts', 'f', undefined)}`),
      takes: await got('takes', `SELECT t.id FROM takes t WHERE t.active AND ${projectionEligibleSql('takes', 't', undefined)}`),
      entries: await got('entries', `SELECT e.id FROM timeline_entries e LEFT JOIN pages v ON v.id = e.event_page_id WHERE v.deleted_at IS NULL AND ${projectionEligibleSql('timeline_entries', 'e', undefined)}`),
      links: (await Promise.all(rows.filter(r => !r.deleted).map(r => engine.getLinks(r.slug, { sourceId: 's' })))).flat().map(l => Number(l.link_type.slice(4))).sort((a, z) => a - z),
    };
  };
  const remove = async (slug: string, purge: boolean) => {
    const snapshot = await engine.readPageSnapshot(slug, { sourceId: 's', includeDeleted: true } as never);
    const done = await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, purge, expected_revision: snapshot!.revision } }) as { status: string };
    count(done.status);
    if (done.status !== (purge ? 'purged' : 'soft_deleted')) throw new Error(JSON.stringify(done));
  };
  const deletes = some(2);
  for (const d of deletes) await remove(`p${d}`, false);
  const purges: unknown[] = [];
  const before = await look();
  for (let i = 0; i < 2; i++) {
    const rows = await sql<{ slug: string }>(`SELECT slug FROM pages ORDER BY id`);
    const p = rows[below(rows.length)]!;
    await remove(p.slug, true);
    purges.push({ page: Number(p.slug.slice(1)), left: await look() });
  }
  // The owner takes back everything that can be taken back.
  for (const p of await sql<{ slug: string }>(`SELECT slug FROM pages WHERE deleted_at IS NOT NULL ORDER BY id`)) { await engine.restorePage(p.slug, { sourceId: 's' }); count('restored'); }
  cases.push({ said, deletes, before, purges, restored: await look() });
  if (b % 20 === 19) console.error(`${b + 1} brains`);
}
writeFileSync(out, JSON.stringify({ from: `garrytan/gbrain ${process.env.COMMIT ?? ''}`, seed, brains: cases }));
console.log(JSON.stringify(tally));
await engine.disconnect();
