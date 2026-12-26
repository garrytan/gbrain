import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { timelineOrphansCheck } from '../src/commands/doctor/checks/timeline-orphans.ts';
import { staleMentionsCheck } from '../src/commands/doctor/checks/stale-mentions.ts';
import { pruneTimelineOrphans } from '../src/core/timeline-extract.ts';
import { scanStaleMentions } from '../src/core/by-mention.ts';

let db: PGLiteEngine;
const history = '## Timeline\n\n- **2025-06-05** | markdown — Planted';
beforeAll(async () => {
  db = new PGLiteEngine();
  await db.connect({});
  await db.initSchema();
  await db.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await db.executeRaw(`INSERT INTO pages(slug,title,type,compiled_truth)
    VALUES ('companies/apricot','Apricot Garden','company','Apricot Garden grows fruit.')`);
  await db.executeRaw(`INSERT INTO pages(slug,title,type,compiled_truth,timeline)
    SELECT 'notes/row-' || lpad(i::text,4,'0'), 'Garden','note',
    'I met with Apricot Garden about harvest.', $1 FROM generate_series(1,500) s(i)`, [history]);
  await seedEdges();
});
afterAll(async () => { await db.disconnect(); });

async function seedEdges() {
  await db.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary)
    SELECT id,'2025-06-05','markdown','Planted' FROM pages WHERE type='note'
    AND NOT EXISTS (SELECT 1 FROM timeline_entries WHERE page_id=pages.id)`);
  await db.executeRaw(`INSERT INTO links(from_page_id,to_page_id,link_type,link_source,link_kind)
    SELECT f.id,t.id,'mentions','mentions','plain' FROM pages f,pages t
    WHERE f.type='note' AND t.slug='companies/apricot'
    AND NOT EXISTS (SELECT 1 FROM links WHERE from_page_id=f.id)`);
}

test('a clean first page of results only clears a complete scan', async () => {
  const scan = async () => [await timelineOrphansCheck(db), await staleMentionsCheck(db)];
  expect((await scan()).map(r => r.status)).toEqual(['ok', 'ok']);
  await db.executeRaw(`INSERT INTO pages(slug,title,type,compiled_truth,timeline)
    VALUES ('notes/row-0501','Winter','note','Dormant.', '')`);
  await db.executeRaw(`INSERT INTO page_versions(page_id,title,type,compiled_truth,timeline,frontmatter)
    SELECT id,title,type,compiled_truth,$1,frontmatter FROM pages WHERE slug='notes/row-0501'`, [history]);
  await seedEdges();
  expect((await pruneTimelineOrphans(db, { dryRun: true })).orphans).toBe(1);
  expect((await scanStaleMentions(db, { limit: 501 })).staleLinks).toBe(1);
  const checks = await scan();
  expect(checks.map(r => r.status)).toEqual(['warn', 'warn']);
  for (const check of checks) expect(check.details).toMatchObject({ health: 'unknown', exact: false });
});
