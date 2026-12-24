/**
 * GBRA-130 A-24: the duplicate check of extract_facts
 * (src/core/cycle/duplicate-pages.ts) looks at `limit` live top-level pages per
 * run. A page that is no duplicate stays live and unprefixed, so without a
 * cursor a flat vault with 50+ root notes filled the window forever and a stub
 * sorting after them was never examined.
 *
 * Authoring gate: (1) protects "every live root page is examined within
 * ceil(n / limit) passes": the pass resumes after the last slug it examined
 * and wraps at the end; one page whose check throws is reported with a typed
 * code and fix while the rest of the pass continues; a run-scoped error stops
 * the pass and leaves the cursor where it was; a systemic pass (most examined
 * pages failing) stops without moving the cursor. (2) Reverting the cursor
 * makes the 60-note case red (`zed` is never listed); reverting the ItemRun
 * adoption makes the run cases red. (3) test/phantom-redirect.test.ts covers
 * the finder, never more root pages than the cap. (4) No production seam:
 * failures are injected by wrapping the engine. Since #13156 the pass only
 * lists, so every case also proves that no page changes.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { DUPLICATE_PAGES_CURSOR_OP, listDuplicatePages } from '../../src/core/cycle/duplicate-pages.ts';
import { rotationAfter } from '../../src/core/repair/rotation.ts';
import { isolatedSharedSkillsEngine } from '../helpers/shared-skills-engine.ts';
import { withEnv } from '../helpers/with-env.ts';
import { expectItemFailure, expectOthersUnchanged, expectUnitNotAborted, pathologicalArms, runScopedErrors, snapshotItems } from './harness.ts';

const SOURCE = 'default';
const NOTES = Array.from({ length: 60 }, (_, i) => `aaa-note-${String(i + 1).padStart(2, '0')}`);
const fence = (claim: string) => `## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | ${claim} | fact | 1.0 | world | high | 2017-01-01 |  | linkedin |  |
<!--- gbrain:facts:end -->
`;

interface Brain { engine: BrainEngine; brainDir: string; put(slug: string, body: string, type?: string): Promise<void> }

function brain(databaseUrl: string | undefined, run: (b: Brain) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-a24-'));
  const brainDir = join(root, 'brain');
  mkdirSync(brainDir, { recursive: true });
  return withEnv({ GBRAIN_AUDIT_DIR: join(root, 'audit'), GBRAIN_HOME: join(root, 'home'), GBRAIN_PHANTOM_REDIRECT_LIMIT: '50' }, async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const put = async (slug: string, body: string, type = 'note') => {
        await engine.putPage(slug, { type: type as never, title: slug, compiled_truth: body, timeline: '', frontmatter: {} });
        const file = join(brainDir, `${slug}.md`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, body);
      };
      await run({ engine, brainDir, put });
    } finally { await close(); rmSync(root, { recursive: true, force: true }); }
  });
}

async function stub(b: Brain, slug: string) {
  await b.put(`people/${slug}-example`, `# ${slug}-example\n`, 'person');
  await b.put(slug, `# ${slug}\n\n${fence(`Founded acme-example (${slug})`)}`, 'person');
}

/** The engine whose name check (every examined stub reaches it) throws `error()` for the listed slugs, or for every page when none are listed. */
function failingCheck(engine: BrainEngine, error: () => unknown, slugs?: Set<string>): BrainEngine {
  return new Proxy(engine, { get(target, prop) {
    const value = Reflect.get(target, prop);
    if (prop === 'executeRaw' && typeof value === 'function') {
      return (sql: string, params?: unknown[]) => /similarity\(lower\(title\)/.test(sql) && (!slugs || slugs.has(String(params?.[1])))
        ? Promise.reject(error()) : (value as Function).call(target, sql, params);
    }
    return typeof value === 'function' ? value.bind(target) : value;
  } }) as BrainEngine;
}

const pass = (engine: BrainEngine) => listDuplicatePages(engine, SOURCE, false);
const listed = (result: Awaited<ReturnType<typeof pass>>) => result.duplicates.map(d => `${d.page} ${d.duplicate_of}`);
const cursor = (engine: BrainEngine) => rotationAfter(engine, DUPLICATE_PAGES_CURSOR_OP, SOURCE);
const contentError = () => Object.assign(new Error('value too long for type character varying(64)'), { code: '22001' });

for (const { backend, databaseUrl } of pathologicalArms()) {
  describe(`A-24 duplicate pages: the pass resumes after the last slug it examined (${backend})`, () => {
    test('A-24 item: a stub after 60 root prose notes is listed by the second pass, and no page changes', () => brain(databaseUrl, async b => {
      for (const slug of NOTES) await b.put(slug, `# ${slug}\n\nA root note with real prose.\n`);
      await stub(b, 'zed-demo');
      const before = await snapshotItems(b.engine, SOURCE);

      const first = await expectUnitNotAborted(() => pass(b.engine));
      const afterFirst = await cursor(b.engine);
      const second = await expectUnitNotAborted(() => pass(b.engine));
      const afterSecond = await cursor(b.engine);
      const third = await expectUnitNotAborted(() => pass(b.engine));
      expect([first, second, third].map(listed)).toEqual([[], ['zed-demo people/zed-demo-example'], []]);
      expect({ scanned: first.scanned, more_pending: first.more_pending, cursor: afterFirst }).toEqual({ scanned: 50, more_pending: true, cursor: 'aaa-note-50' });
      expect({ scanned: second.scanned, more_pending: second.more_pending, cursor: afterSecond }).toEqual({ scanned: 11, more_pending: false, cursor: '' });
      expect(third.scanned).toBe(50);
      expectOthersUnchanged(before, await snapshotItems(b.engine, SOURCE));
    }), 180_000);

    test('A-24 item: a page whose duplicate check throws is reported with its code and fix, and the stub after it is still listed', () => brain(databaseUrl, async b => {
      for (const slug of NOTES.slice(0, 3)) await b.put(slug, `# ${slug}\n\nA root note with real prose.\n`);
      await stub(b, 'bad-page');
      await stub(b, 'zed-demo');
      const before = await snapshotItems(b.engine, SOURCE);

      const result = await expectUnitNotAborted(() => pass(failingCheck(b.engine, contentError, new Set(['bad-page']))));
      expect(listed(result)).toEqual(['zed-demo people/zed-demo-example']);
      expect(result.failures.length).toBe(1);
      expectItemFailure(result.failures[0], { key: 'bad-page', code: 'invalid_data', fix: /gbrain dream --phase extract_facts --source default/ });
      expectOthersUnchanged(before, await snapshotItems(b.engine, SOURCE));
    }), 120_000);

    test('A-24 recovery: once the cause clears, the next pass lists the stub that failed', () => brain(databaseUrl, async b => {
      await stub(b, 'bad-page');
      const failed = await expectUnitNotAborted(() => pass(failingCheck(b.engine, contentError, new Set(['bad-page']))));
      expect(failed.failures.map(f => f.key)).toEqual(['bad-page']);
      const result = await expectUnitNotAborted(() => pass(b.engine));
      expect({ listed: listed(result), failures: result.failures }).toEqual({ listed: ['bad-page people/bad-page-example'], failures: [] });
    }), 120_000);

    for (const { name, error } of runScopedErrors()) {
      test(`A-24 run: a run-scoped ${name} at a page stops the pass and leaves the cursor where it was`, () => brain(databaseUrl, async b => {
        for (const slug of NOTES.slice(0, 3)) await b.put(slug, `# ${slug}\n\nA root note with real prose.\n`);
        await stub(b, 'bad-page');
        await stub(b, 'zed-demo');
        const before = await snapshotItems(b.engine, SOURCE);
        const injected = error();
        let thrown: unknown;
        await pass(failingCheck(b.engine, () => injected)).catch(e => { thrown = e; });
        expect(thrown).toBe(injected);
        expect(await cursor(b.engine)).toBeNull();
        expectOthersUnchanged(before, await snapshotItems(b.engine, SOURCE));
      }), 120_000);
    }

    test('A-24 breaker: when most examined pages fail the pass stops item_failures_systemic and the cursor does not move', () => brain(databaseUrl, async b => {
      for (const slug of ['page-one', 'page-two', 'page-three', 'page-four', 'page-five', 'page-six']) await stub(b, slug);
      const before = await snapshotItems(b.engine, SOURCE);
      const result = await expectUnitNotAborted(() => pass(failingCheck(b.engine, contentError)));
      expect(result.stopped?.code).toBe('item_failures_systemic');
      expect(result.duplicates).toEqual([]);
      expect(await cursor(b.engine)).toBeNull();
      expectOthersUnchanged(before, await snapshotItems(b.engine, SOURCE));
    }), 120_000);
  });
}
