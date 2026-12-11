import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as caller from '../src/core/facts/unfenced-facts.ts';
const engine = new PGLiteEngine(); const calls: unknown[][] = []; const root = mkdtempSync('/var/tmp/part7-adopt-caller-');
try {
  await engine.connect({}); await engine.initSchema();
  const slug = 'people/adopt-caller';
  mkdirSync(join(root, 'people'), { recursive: true });
  const file = join(root, 'people', 'adopt-caller.md'); writeFileSync(file, '---\ntype: person\ntitle: Adopt Caller\n---\n\nAdopted facts live on this page.\n');
  await engine.executeRaw("UPDATE sources SET local_path=$1, config=jsonb_build_object('kind','filesystem') WHERE id='default'", [root]);
  await engine.putPage(slug, { type: 'person', title: 'Adopt Caller', compiled_truth: 'Adopted facts live on this page.\n', timeline: '', frontmatter: {}, source_path: file });
  const fact = await engine.insertFact({ fact: 'Adopt this caller fact', entity_slug: slug, source: 'caller', kind: 'fact', visibility: 'world' }, { source_id: 'default' });
  Object.assign(engine, {
    adoptFactIntoFence: async (...args: unknown[]) => { calls.push(args); },
  });
  const plan = await caller.planUnfencedFacts(engine as never, { sourceId: 'default' });
  const output = await caller.fenceUnfencedFacts(engine as never, plan);
  console.log(`PART7_ADOPT_CAPTURE:${JSON.stringify({ output, calls, factId: fact.id })}`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await engine.disconnect().catch(() => {}); rmSync(root, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode ?? 0), 0); }
