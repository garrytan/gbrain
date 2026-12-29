/**
 * access_unknown_readers must sample unknown/retired readers ahead of empty
 * groups, so a full sample of empty groups cannot hide a missing reader.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { memberAccessEntry } from '../src/commands/doctor/checks/member-access.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';

const SRC = 'ur-team';
const page = (title: string, readers: string) => ['---', 'type: note', 'title: ' + title, 'readable_by: ' + readers, '---', '# ' + title, '', 'Body.'].join('\n');

describe('access_unknown_readers sampling', () => {
  let engine: BrainEngine;
  const run = async () => Object.fromEntries((await memberAccessEntry.run({ engine } as unknown as DoctorContext) as Array<{ name: string }>).map(c => [c.name, c])) as Record<string, any>;

  beforeAll(async () => {
    engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema();
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('20 empty groups do not hide a missing group', async () => {
    for (let i = 1; i <= 20; i++) {
      const g = `empty-${String(i).padStart(2, '0')}`;
      await engine.executeRaw('INSERT INTO access_groups (id) VALUES ($1)', [g]);
      await importFromContent(engine, `notes/e${i}`, page('E' + i, `[group:${g}]`), { sourceId: SRC, noEmbed: true });
    }
    const emptyOnly = (await run()).access_unknown_readers;
    expect(emptyOnly.status).toBe('ok');
    expect(emptyOnly.details.empty_groups.length).toBe(20);

    await importFromContent(engine, 'notes/missing', page('Missing', '[group:zz-missing]'), { sourceId: SRC, noEmbed: true });
    const c = (await run()).access_unknown_readers;
    expect(c.status).toBe('warn');
    expect(c.details.unknown.map((u: { reader: string }) => u.reader)).toEqual(['group:zz-missing']);
  }, 120_000);
});
