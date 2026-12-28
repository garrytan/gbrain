/**
 * Deterministic Timeline and Conflict views (GST-4444), registered once per engine: test/entity-views.test.ts
 * (PGLite) and test/e2e/entity-views-postgres.test.ts (live Postgres). Zero LLM; no network.
 *
 * Protects: find_conflicts lists every value disagreeing notes and facts give one attribute of an entity, newest first,
 * each with page#paragraph or fact citations, and lists nothing when sources agree; entity_timeline orders the
 * entity's timeline rows and dated facts by event time with citations; a remote caller never sees a private page's
 * or a private fact's value in either view; both work on a brain with no git repository (pages written with put_page).
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { localCtx, mcp, newSource, page, putPage } from './pinned-questions-fixture.ts';

const ENTITY = 'companies/acme-example';

async function seed(engine: BrainEngine): Promise<string> {
  const sourceId = await newSource(engine);
  await putPage(engine, sourceId, ENTITY, page('company', 'Acme example', 'Acme example builds widgets in Lisbon.\n\nAcme example employs 120 people.', 'date: 2024-01-10\n'));
  await putPage(engine, sourceId, 'notes/acme-example-press', page('note', 'Press note', 'A press note says [Acme example](../companies/acme-example.md) moved all production of its widgets to Porto, and Acme example builds widgets in Porto from this month.', 'date: 2026-03-01\n'));
  await putPage(engine, sourceId, 'notes/acme-example-tour', page('note', 'Tour', 'A visitor confirmed that Acme example employs 120 people.'));
  return sourceId;
}

async function fact(engine: BrainEngine, sourceId: string, text: string, opts: { visibility?: string; validFrom?: string; dimension?: string; value?: string } = {}): Promise<number> {
  const [row] = await engine.executeRaw<{ id: string }>(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value)
     VALUES ($1, $2, $3, 'fact', 'test', $4, 1, $5::timestamptz, $6, $7) RETURNING id`,
    [sourceId, ENTITY, text, opts.visibility ?? 'world', opts.validFrom ?? null, opts.dimension ?? null, opts.value ?? null]);
  return Number(row!.id);
}

const local = async (engine: BrainEngine, sourceId: string, op: string, params: Record<string, unknown>) =>
  operationsByName[op]!.handler(localCtx(engine, sourceId), params) as Promise<Record<string, any>>;

export function registerEntityViewSuite(label: string, getEngine: () => BrainEngine): void {
  const run = (name: string, fn: (engine: BrainEngine) => Promise<void>) => test(name, () => fn(getEngine()), 60_000);

  describe(`${label}: find_conflicts`, () => {
    run('lists both values of a disputed attribute, newest first, with paragraph citations', async (engine) => {
      const sourceId = await seed(engine);
      const view = await local(engine, sourceId, 'find_conflicts', { slug: ENTITY });
      expect(view).toMatchObject({ protocol_version: 1, found: true, entity: { slug: ENTITY, source_id: sourceId, page: true } });
      expect(view.conflicts.map((c: { attribute: string }) => c.attribute)).toEqual(['builds widgets in']);
      const [c] = view.conflicts;
      expect(c).toMatchObject({ kind: 'text', newest_value: 'Porto' });
      expect(c.values.map((v: { value: string }) => v.value)).toEqual(['Porto', 'Lisbon']);
      expect(c.values[0]).toMatchObject({ change_cue: true });
      expect(c.values[0].citations[0]).toMatchObject({ page_slug: 'notes/acme-example-press', fact_id: null });
      expect(c.values[0].citations[0].anchor).toMatch(/^notes\/acme-example-press#p-[0-9a-f]{12}$/);
      expect(c.values[1].citations[0]).toMatchObject({ page_slug: ENTITY });
      expect(c.values[0].newest_event_ts.slice(0, 10)).toBe('2026-03-01');
      expect(c.values[1].newest_event_ts.slice(0, 10)).toBe('2024-01-10');
      expect(view.scanned.pages).toBe(3);
    });

    run('agreeing sources and an unknown entity list nothing', async (engine) => {
      const sourceId = await seed(engine);
      const view = await local(engine, sourceId, 'find_conflicts', { slug: ENTITY });
      expect(view.conflicts.some((c: { attribute: string }) => c.attribute.includes('employs'))).toBe(false);
      expect(await local(engine, sourceId, 'find_conflicts', { slug: 'companies/nobody-example' })).toMatchObject({ found: false, conflicts: [] });
    });

    run('a value restated with more words joins the value it restates', async (engine) => {
      const sourceId = await seed(engine);
      await putPage(engine, sourceId, 'notes/acme-example-recap', page('note', 'Recap', 'A recap says Acme example builds widgets in Lisbon, Portugal.'));
      const view = await local(engine, sourceId, 'find_conflicts', { slug: ENTITY });
      const city = view.conflicts.find((c: { attribute: string }) => c.attribute === 'builds widgets in');
      expect(city.values).toHaveLength(2);
      const lisbon = city.values.find((v: { value: string }) => v.value !== 'Porto');
      expect(lisbon.citations.map((c: { page_slug: string }) => c.page_slug).sort()).toEqual([ENTITY, 'notes/acme-example-recap']);
    });

    run('a slug-fenced caller sees no entity or citation outside its prefixes', async (engine) => {
      const sourceId = await seed(engine);
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, source_markdown_slug)
        VALUES ($1, $2, 'Acme example builds widgets in Faro.', 'fact', 'test', 'world', 1, now(), 'notes/acme-example-board')`, [sourceId, ENTITY]);
      const fenced = (prefixes: string[]) => ({ ...localCtx(engine, sourceId), auth: { boundSlugPrefixes: prefixes } }) as never;
      const view = await operationsByName.find_conflicts!.handler(fenced(['companies/']), { slug: ENTITY }) as Record<string, any>;
      expect(view.found).toBe(true);
      expect(JSON.stringify(view)).not.toContain('notes/');
      expect(view.conflicts).toEqual([]);
      expect(JSON.stringify(view)).not.toContain('Faro');
      expect(view.scanned.facts).toBe(0);
      const timeline = await operationsByName.entity_timeline!.handler(fenced(['companies/']), { slug: ENTITY }) as Record<string, any>;
      expect(JSON.stringify(timeline)).not.toContain('notes/');
      expect(JSON.stringify(timeline)).not.toContain('Faro');
      expect(await operationsByName.find_conflicts!.handler(fenced(['notes/']), { slug: ENTITY })).toMatchObject({ found: false });
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, source_markdown_slug)
        VALUES ($1, 'people/zed-example', 'Zed example lives in Faro.', 'fact', 'test', 'world', 1, now(), 'notes/acme-example-board')`, [sourceId]);
      expect(await operationsByName.find_conflicts!.handler(fenced(['people/']), { slug: 'people/zed-example' })).toMatchObject({ found: false });
      expect(await operationsByName.find_conflicts!.handler(localCtx(engine, sourceId), { slug: 'people/zed-example' })).toMatchObject({ found: true });
    });

    run('facts join the view: a text fact and a typed slot each disagree with the notes', async (engine) => {
      const sourceId = await seed(engine);
      const id = await fact(engine, sourceId, 'Acme example builds widgets in Faro.');
      await fact(engine, sourceId, 'Acme example is based in Lisbon.', { dimension: 'location', value: 'Lisbon' });
      await fact(engine, sourceId, 'Acme example moved its head office to Porto.', { dimension: 'location', value: 'Porto' });
      const view = await local(engine, sourceId, 'find_conflicts', { slug: ENTITY });
      const city = view.conflicts.find((c: { attribute: string }) => c.attribute === 'builds widgets in');
      expect(city.values.map((v: { value: string }) => v.value).sort()).toEqual(['Faro', 'Lisbon', 'Porto']);
      expect(city.values.find((v: { value: string }) => v.value === 'Faro').citations[0]).toMatchObject({ fact_id: id, anchor: null });
      const slot = view.conflicts.find((c: { attribute: string }) => c.attribute === 'dimension:location');
      expect(slot).toMatchObject({ kind: 'dimension' });
      expect(slot.values.map((v: { value: string }) => v.value).sort()).toEqual(['Lisbon', 'Porto']);
    });

    run('GST-4628: catches dated_change, subject-position CEO, sign reversal, relocation and heading context with 0 FP on hard negatives', async (engine) => {
      const sourceId = await newSource(engine);
      await putPage(engine, sourceId, ENTITY, page('company', 'Acme example',
        'Acme example is based in Austin.\n\nAlice Example is CEO of Acme example.\n\nAcme example revenue growth was +12%.', 'date: 2024-01-10\n'));
      await putPage(engine, sourceId, 'notes/acme-update', page('note', 'Q1 Update',
        '# Q1 Account Review\n\n## Acme example\n\nIt is now based in Denver.\n\nBob Example is now the CEO of Acme example.\n\nAcme example revenue growth was -12%.\n\n'
        + 'Acme example partnered with Beta Corp, which is based in Boston.\n\nBeta Corp is based in Miami.\n\n'
        + 'Carol Example is CTO of Acme example.\n\nAcme example opened a branch in Chicago.\n\nAcme example revenue growth was 12%.\n\n'
        + '## Beta Corp\n\nIt is based in Orlando.', 'date: 2026-03-15\n'));
      const view = await local(engine, sourceId, 'find_conflicts', { slug: ENTITY });
      const byAttr = new Map<string, { attribute: string; values: Array<{ value: string; citations: Array<{ anchor: string }> }> }>(view.conflicts.map((c: any) => [c.attribute, c]));
      expect(byAttr.get('based in')?.values.map(v => v.value)).toEqual(['Denver', 'Austin']);
      expect(byAttr.get('based in')?.values[0]?.citations[0]?.anchor).toMatch(/^notes\/acme-update#p-[0-9a-f]{12}$/);
      expect(byAttr.get('ceo of @')?.values.map(v => v.value)).toEqual(['Bob Example', 'Alice Example']);
      const growth = [...byAttr.values()].find(c => c.attribute.includes('revenue growth'));
      expect(growth?.values.map(v => v.value)).toEqual(['-12%', '+12%']);
      const serialized = JSON.stringify(view.conflicts);
      for (const forbidden of ['Boston', 'Miami', 'Orlando', 'Chicago', 'Carol Example']) expect(serialized).not.toContain(forbidden);
    });

    run('a remote caller never sees a private page or a private fact in the view', async (engine) => {
      const sourceId = await seed(engine);
      await putPage(engine, sourceId, 'notes/acme-example-board', page('note', 'Board memo', 'Acme example builds widgets in Braga.', 'visibility: private\n'));
      await fact(engine, sourceId, 'Acme example builds widgets in Evora.', { visibility: 'private' });
      const owner = await local(engine, sourceId, 'find_conflicts', { slug: ENTITY });
      const ownerValues = owner.conflicts[0].values.map((v: { value: string }) => v.value);
      expect(ownerValues).toContain('Braga');
      expect(ownerValues).toContain('Evora');
      const remote = await mcp(engine, 'find_conflicts', { slug: ENTITY }, { scopes: ['read'], sourceId });
      expect(remote.result.isError).toBeFalsy();
      expect(remote.text).not.toContain('Braga');
      expect(remote.text).not.toContain('Evora');
      expect(remote.text).not.toContain('acme-example-board');
      expect(remote.text).toContain('Porto');
    });
  });

  describe(`${label}: entity_timeline`, () => {
    run('orders timeline rows and dated facts by event time with citations', async (engine) => {
      const sourceId = await seed(engine);
      const [p] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, ENTITY]);
      await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2025-06-01', 'test', 'Acme example opened the Lisbon plant', '')`, [p!.id]);
      const late = await fact(engine, sourceId, 'Acme example builds widgets in Porto.', { validFrom: '2026-03-01T00:00:00Z' });
      const early = await fact(engine, sourceId, 'Acme example was founded.', { validFrom: '2020-01-15T00:00:00Z' });
      await engine.executeRaw('UPDATE facts SET superseded_by = $2 WHERE id = $1', [early, late]);
      const view = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY });
      expect(view).toMatchObject({ found: true, truncated: false });
      expect(view.events.map((e: { kind: string; status: string }) => `${e.kind}:${e.status}`)).toEqual(['fact:superseded', 'timeline:active', 'fact:active']);
      expect(view.events[0].citation).toMatchObject({ fact_id: early });
      expect(view.events[1].citation).toMatchObject({ page_slug: ENTITY });
      expect(view.events[1].citation.timeline_id).toBeGreaterThan(0);
      const windowed = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY, after: '2025-01-01', before: '2025-12-31' });
      expect(windowed.events.map((e: { kind: string }) => e.kind)).toEqual(['timeline']);
      const limited = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY, limit: 1 });
      expect(limited).toMatchObject({ truncated: true });
      expect(limited.events[0].citation).toMatchObject({ fact_id: late });
    });

    run('GST-4628: heading-scoped timeline rows on another page attribute to the heading entity only and keep immutable anchors', async (engine) => {
      const sourceId = await seed(engine);
      await putPage(engine, sourceId, 'notes/q1-review', page('note', 'Q1 Review',
        '## Acme example\n\nRelocated headquarters to Denver in Q1.\n\nBeta Corp opened a Miami hub.\n\n## Beta Corp\n\nExpanded operations in Boston.', 'date: 2026-03-20\n'));
      const [review] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'notes/q1-review']);
      await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES
        ($1, '2026-03-10', 'test', 'Relocated headquarters to Denver in Q1.', ''),
        ($1, '2026-03-11', 'test', 'Beta Corp opened a Miami hub.', ''),
        ($1, '2026-03-12', 'test', 'Expanded operations in Boston.', '')`, [review!.id]);
      const view = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY });
      expect(view.events.map((e: { text: string }) => e.text)).toEqual(['Relocated headquarters to Denver in Q1.']);
      expect(view.events[0].citation.anchor).toMatch(/^notes\/q1-review#p-[0-9a-f]{12}$/);
    });

    run('GST-4628: a busy co-mentioning page cannot starve direct timeline rows or force per-row body regex scans', async (engine) => {
      const sourceId = await seed(engine);
      const [entityRow] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, ENTITY]);
      await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2020-01-10', 'test', 'Acme example launched pilot', '')`, [entityRow!.id]);
      const bigBody = `Mentioned Acme example once in passing.\n\n${'Unrelated update paragraph. '.repeat(200)}`;
      await putPage(engine, sourceId, 'notes/busy-log', page('note', 'Busy Log', bigBody, 'date: 2026-04-01\n'));
      const [busy] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'notes/busy-log']);
      await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail)
        SELECT $1, DATE '2025-01-01' + (g % 365), 'test', 'Routine item ' || g, '' FROM generate_series(1, 520) g`, [busy!.id]);
      const captured: Array<{ sql: string; params?: unknown[] }> = [];
      const spyEngine = Object.create(engine) as BrainEngine;
      spyEngine.executeRaw = (async <T>(sql: string, params?: unknown[]) => {
        captured.push({ sql, params });
        return engine.executeRaw<T>(sql, params);
      }) as typeof engine.executeRaw;
      const view = await local(spyEngine, sourceId, 'entity_timeline', { slug: ENTITY });
      expect(view.events.map((e: { text: string }) => e.text)).toContain('Acme example launched pilot');
      expect(view.truncated).toBe(false);
      const timelineQuery = captured.find(q => /FROM timeline_entries/i.test(q.sql));
      expect(timelineQuery).toBeDefined();
      const planRows = await engine.executeRaw<Record<string, string>>(`EXPLAIN ${timelineQuery!.sql}`, timelineQuery!.params);
      const planText = planRows.map(r => Object.values(r).join(' ')).join('\n');
      expect(planText).not.toMatch(/Join Filter:[^\n]*compiled_truth/i);
    });

    run('GST-4628: slug-fenced timeline never leaks out-of-fence activity via truncated or starves in-fence rows', async (engine) => {
      const sourceId = await seed(engine);
      const [entityRow] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, ENTITY]);
      for (let d = 1; d <= 5; d++) {
        await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, $2::date, 'test', $3, '')`,
          [entityRow!.id, `2020-01-0${d}`, `Acme example milestone ${d}`]);
      }
      await putPage(engine, sourceId, 'meetings/out-of-fence', page('note', 'Out of fence', '## Acme example\n\nPrivate meeting notes.', 'date: 2026-04-01\n'));
      const [mtg] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'meetings/out-of-fence']);
      for (let d = 1; d <= 12; d++) {
        await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, $2::date, 'test', $3, '')`,
          [mtg!.id, `2026-02-${String(d).padStart(2, '0')}`, `Acme example secret meeting ${d}`]);
      }
      const fenced = { ...localCtx(engine, sourceId), auth: { boundSlugPrefixes: ['companies/'] } } as never;
      const view = await operationsByName.entity_timeline!.handler(fenced, { slug: ENTITY, limit: 5 }) as Record<string, any>;
      expect(view.events.filter((e: { kind: string }) => e.kind === 'timeline')).toHaveLength(5);
      expect(view.truncated).toBe(false);
      // With date filter matching ONLY out-of-fence meetings: must report 0 events AND truncated=false (no side-channel leak)
      const emptyWindow = await operationsByName.entity_timeline!.handler(fenced, { slug: ENTITY, after: '2026-01-01', limit: 5 }) as Record<string, any>;
      expect(emptyWindow.events).toHaveLength(0);
      expect(emptyWindow.truncated).toBe(false);
    });

    run('GST-4628: compiled_truth headings do not bleed into timeline section and ambiguous duplicate summaries are skipped', async (engine) => {
      const sourceId = await seed(engine);
      await putPage(engine, sourceId, 'notes/weekly-sync', page('note', 'Weekly Sync',
        '# Weekly Sync\n\n## Beta Corp\n\nOpened a branch.\n\n## Acme example\n\nOpened a branch.\n\nDiscussed pricing.', 'date: 2026-05-01\n'));
      const [sync] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'notes/weekly-sync']);
      await engine.executeRaw(`UPDATE pages SET timeline = $2 WHERE id = $1`, [sync!.id, '- **2026-05-01** | Raised prices for all customers']);
      await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES
        ($1, '2026-05-01', 'test', 'Raised prices for all customers', ''),
        ($1, '2026-05-02', 'test', 'Opened a branch.', '')`, [sync!.id]);
      const view = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY });
      expect(view.events.map((e: { text: string }) => e.text)).toEqual([]);

      // Reversed heading order (Acme FIRST, Beta SECOND) must ALSO reject duplicate summary as ambiguous
      await putPage(engine, sourceId, 'notes/weekly-sync-rev', page('note', 'Weekly Sync Rev',
        '# Weekly Sync Rev\n\n## Acme example\n\nOpened a branch.\n\n## Beta Corp\n\nOpened a branch.', 'date: 2026-05-03\n'));
      const [rev] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'notes/weekly-sync-rev']);
      await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-05-03', 'test', 'Opened a branch.', '')`, [rev!.id]);
      const viewRev = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY });
      expect(viewRev.events.map((e: { text: string }) => e.text)).toEqual([]);
    });

    run('Pass-2 review fixes: retention-purged slug reuse hides old superseded facts and out-of-fence facts do not displace visible timeline rows', async (engine) => {
      const sourceId = await seed(engine);
      // 1. Out-of-fence facts must NOT displace an older in-fence fact before LIMIT
      const inFence = await engine.executeRaw<{ id: string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, source_markdown_slug)
         VALUES ($1, $2, 'Acme example opened Porto plant.', 'fact', 'test', 'world', 1, '2024-01-10T00:00:00Z', $2) RETURNING id`, [sourceId, ENTITY]);
      for (const [slug, dt] of [['notes/secret-a', '2026-01-10T00:00:00Z'], ['notes/secret-b', '2026-02-10T00:00:00Z']] as const) {
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, source_markdown_slug)
           VALUES ($1, $2, 'Acme example private note fact.', 'fact', 'test', 'world', 1, $3::timestamptz, $4)`, [sourceId, ENTITY, dt, slug]);
      }
      const fenced = { ...localCtx(engine, sourceId), auth: { boundSlugPrefixes: ['companies/'] } } as never;
      const fencedView = await operationsByName.entity_timeline!.handler(fenced, { slug: ENTITY, limit: 1 }) as Record<string, any>;
      expect(fencedView.events.map((e: any) => Number(e.citation.fact_id))).toEqual([Number(inFence[0]!.id)]);
      expect(fencedView.truncated).toBe(false);

      // 2. A retention-purged page's superseded fact must NOT resurrect when a brand-new replacement page reuses that slug
      await putPage(engine, sourceId, 'notes/reused-slug', page('note', 'Old Private Note', 'Old content.', 'visibility: private\n'));
      const oldFact = await engine.executeRaw<{ id: string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, expired_at, superseded_by, source_markdown_slug)
         VALUES ($1, $2, 'Acme example secret pre-purge deal.', 'fact', 'test', 'world', 1, '2023-01-01T00:00:00Z', '2023-06-01T00:00:00Z', $3, 'notes/reused-slug') RETURNING id`,
        [sourceId, ENTITY, Number(inFence[0]!.id)]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'notes/reused-slug']);
      await putPage(engine, sourceId, 'notes/reused-slug', page('note', 'New Public Note', 'Fresh unrelated content.'));
      const afterReuse = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY });
      expect(afterReuse.events.some((e: any) => Number(e.citation.fact_id) === Number(oldFact[0]!.id))).toBe(false);

      // 3. Superseded legacy extraction fact (source_markdown_slug IS NULL) must respect origin page privacy for remote callers (Astra #1)
      await putPage(engine, sourceId, 'notes/origin-priv', page('note', 'Private Origin', 'Secret origin.', 'visibility: private\n'));
      const legacySup = await engine.executeRaw<{ id: string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, context, visibility, confidence, valid_from, expired_at, superseded_by, source_markdown_slug)
         VALUES ($1, $2, 'Acme example secret origin-note claim.', 'fact', 'mcp:put_page', 'notes/origin-priv — extracted', 'world', 1, '2024-02-01T00:00:00Z', now(), $3, NULL) RETURNING id`,
        [sourceId, ENTITY, Number(inFence[0]!.id)]);
      const remoteOrigin = await mcp(engine, 'entity_timeline', { slug: ENTITY }, { scopes: ['read'], sourceId });
      expect(remoteOrigin.text).not.toContain('secret origin-note claim');

      // 4. Retention-purged page-less entity with ONLY superseded facts must NOT resolve as found (Astra #2)
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, expired_at, superseded_by, source_markdown_slug)
         VALUES ($1, 'companies/purged-only', 'Purged only old claim.', 'fact', 'test', 'world', 1, '2024-01-01T00:00:00Z', now(), $2, NULL)`,
        [sourceId, Number(inFence[0]!.id)]);
      expect(await local(engine, sourceId, 'entity_timeline', { slug: 'companies/purged-only' })).toMatchObject({ found: false, events: [] });

      // 5. Exact-fingerprint duplicate-facts supersession must NOT appear as a duplicate superseded row (Red-team #1)
      const dupSup = await engine.executeRaw<{ id: string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, expired_at, superseded_by, source_markdown_slug)
         VALUES ($1, $2, 'Acme example opened Porto plant.', 'fact', 'test', 'world', 1, '2024-01-10T00:00:00Z', now(), $3, $2) RETURNING id`,
        [sourceId, ENTITY, Number(inFence[0]!.id)]);
      const afterDup = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY });
      expect(afterDup.events.some((e: any) => Number(e.citation.fact_id) === Number(dupSup[0]!.id))).toBe(false);
      expect(Number(legacySup[0]!.id)).toBeGreaterThan(0);

      // 6. Duplicate summary across compiled_truth (Acme) and timeline (Beta) columns must stay ambiguous (Astra #8)
      await putPage(engine, sourceId, 'notes/split-cols', page('note', 'Split Cols', '## Acme example\n\nSplit col milestone.', 'date: 2026-05-05\n'));
      const [splitRow] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'notes/split-cols']);
      await engine.executeRaw('UPDATE pages SET timeline = $2 WHERE id = $1', [splitRow!.id, '## Beta Corp\n\nSplit col milestone.']);
      await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2026-05-05', 'test', 'Split col milestone.', '')`, [splitRow!.id]);
      const splitView = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY });
      expect(splitView.events.some((e: any) => e.text === 'Split col milestone.')).toBe(false);
    });

    run('a remote caller does not see a private fact on the timeline', async (engine) => {
      const sourceId = await seed(engine);
      await fact(engine, sourceId, 'Acme example signed a secret lease.', { visibility: 'private', validFrom: '2026-01-01T00:00:00Z' });
      await fact(engine, sourceId, 'Acme example hired a chef.', { validFrom: '2026-01-02T00:00:00Z' });
      const remote = await mcp(engine, 'entity_timeline', { slug: ENTITY }, { scopes: ['read'], sourceId });
      expect(remote.text).not.toContain('secret lease');
      expect(remote.text).toContain('hired a chef');
    });

    run('Pass-3: boundSlugPrefixes normalizes glob/case, stays segment-aware, and handles dual fences', async (engine) => {
      const sourceId = await seed(engine);
      const [entityRow] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, ENTITY]);
      await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, '2025-04-01', 'test', 'Acme example opened Porto office', '')`, [entityRow!.id]);
      await putPage(engine, sourceId, 'companies/acme-example-2', page('company', 'Acme example 2', '## Acme example\n\nSibling note.', 'date: 2026-04-01\n'));
      const [siblingRow] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, 'companies/acme-example-2']);
      for (let d = 1; d <= 6; d++) {
        await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail) VALUES ($1, $2::date, 'test', $3, '')`,
          [siblingRow!.id, `2026-03-0${d}`, `Acme example sibling row ${d}`]);
      }
      for (const prefixes of [['companies/*'], ['COMPANIES/']]) {
        const fenced = { ...localCtx(engine, sourceId), auth: { boundSlugPrefixes: prefixes } } as never;
        const view = await operationsByName.entity_timeline!.handler(fenced, { slug: ENTITY }) as Record<string, any>;
        expect(view.events.map((e: { text: string }) => e.text), JSON.stringify(prefixes)).toContain('Acme example opened Porto office');
      }
      // Boundary-less prefix 'companies/acme-example' must NOT pull sibling 'companies/acme-example-2' into LIMIT or truncated
      const exactFence = { ...localCtx(engine, sourceId), auth: { boundSlugPrefixes: ['companies/acme-example'] } } as never;
      const exactView = await operationsByName.entity_timeline!.handler(exactFence, { slug: ENTITY, limit: 2 }) as Record<string, any>;
      expect(exactView.events.map((e: { text: string }) => e.text)).toEqual(['Acme example opened Porto office']);
      expect(exactView.truncated).toBe(false);
      // Dual-fenced caller (boundSlugPrefixes + viaSubagent): intersection applies without sibling starvation or truncation leak
      const dualFence = { ...localCtx(engine, sourceId), auth: { boundSlugPrefixes: ['companies/'] }, viaSubagent: true, subagentId: 7, allowedSlugPrefixes: ['companies/acme-example'] } as never;
      const dualView = await operationsByName.entity_timeline!.handler(dualFence, { slug: ENTITY, limit: 2 }) as Record<string, any>;
      expect(dualView.events.map((e: { text: string }) => e.text)).toEqual(['Acme example opened Porto office']);
      expect(dualView.truncated).toBe(false);
    });

    run('GST-4633: real remember --replaces superseded facts appear on entity_timeline while withdrawn facts stay excluded', async (engine) => {
      const sourceId = await seed(engine);
      const r1 = await local(engine, sourceId, 'remember', {
        fact: 'Acme example headquarters is Austin.', entity: ENTITY, provenance: 'test-seed', valid_from: '2024-01-10T00:00:00Z',
      });
      const oldId = Number(r1.fact_id ?? r1.id);
      expect(oldId).toBeGreaterThan(0);
      const r2 = await local(engine, sourceId, 'remember', {
        fact: 'Acme example headquarters is Denver.', entity: ENTITY, provenance: 'test-update', valid_from: '2026-03-01T00:00:00Z', replaces: oldId,
      });
      const newId = Number(r2.fact_id ?? r2.id);
      expect(newId).toBeGreaterThan(0);
      const [oldRow] = await engine.executeRaw<{ expired_at: unknown; superseded_by: unknown }>(
        'SELECT expired_at, superseded_by FROM facts WHERE id = $1', [oldId]);
      expect(oldRow!.expired_at).not.toBeNull();
      expect(Number(oldRow!.superseded_by)).toBe(newId);

      // A third dated fact explicitly withdrawn via forget must stay hidden
      const r3 = await local(engine, sourceId, 'remember', {
        fact: 'Acme example has a secret lunar base.', entity: ENTITY, provenance: 'test-wrong', valid_from: '2025-01-01T00:00:00Z',
      });
      const forgottenId = Number(r3.fact_id ?? r3.id);
      await local(engine, sourceId, 'forget', { id: String(forgottenId), reason: 'retracted' });

      const view = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY });
      const byId = new Map<number, { status: string; text: string }>(
        view.events.filter((e: any) => e.kind === 'fact').map((e: any) => [Number(e.citation.fact_id), { status: e.status, text: e.text }]),
      );
      expect(byId.get(oldId)).toEqual({ status: 'superseded', text: 'Acme example headquarters is Austin.' });
      expect(byId.get(newId)).toEqual({ status: 'active', text: 'Acme example headquarters is Denver.' });
      expect(byId.has(forgottenId)).toBe(false);

      // Explicitly forgetting an already-superseded fact must hide it via the withdrawal ledger
      await local(engine, sourceId, 'forget', { id: String(oldId), reason: 'privacy withdrawal' });
      const afterForget = await local(engine, sourceId, 'entity_timeline', { slug: ENTITY });
      expect(afterForget.events.some((e: any) => Number(e.citation.fact_id) === oldId)).toBe(false);
    });

    run('GST-4633: recurring weekly log templates emit 0 false-positive conflicts while possessive claims still conflict', async (engine) => {
      const sourceId = await newSource(engine);
      await putPage(engine, sourceId, ENTITY, page('company', 'Acme example', "Acme example's SLA is 99.5%.", 'date: 2024-01-10\n'));
      await putPage(engine, sourceId, 'notes/acme-sla-update', page('note', 'SLA Update', "Acme example's SLA is 99.9%.", 'date: 2026-03-01\n'));
      for (let w = 2; w <= 11; w++) {
        const wk = `2025-W${String(w).padStart(2, '0')}`;
        await putPage(engine, sourceId, `notes/weekly-${wk.toLowerCase()}`, page('note', `Weekly ${wk}`,
          `Acme example closed cleanly during ${wk}.`, `date: 2025-01-${String(w).padStart(2, '0')}\n`));
      }
      const view = await local(engine, sourceId, 'find_conflicts', { slug: ENTITY });
      expect(view.conflicts.map((c: { attribute: string }) => c.attribute)).toEqual(['@ sla is']);
      expect(view.conflicts[0].values.map((v: { value: string }) => v.value)).toEqual(['99.9%', '99.5%']);
    });

    run('rejects a malformed date or limit as the caller\'s input', async (engine) => {
      const sourceId = await seed(engine);
      await expect(local(engine, sourceId, 'entity_timeline', { slug: ENTITY, after: '2026-02-30' })).rejects.toThrow(/YYYY-MM-DD/);
      await expect(local(engine, sourceId, 'find_conflicts', { slug: ENTITY, limit: 0 })).rejects.toThrow(/whole number/);
      await expect(local(engine, sourceId, 'find_conflicts', {})).rejects.toThrow(/slug is required/);
    });
  });
}
