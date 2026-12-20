import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventBase } from '../src/core/episodes/identity.ts';
import { portableSlice } from '../src/core/episodes/portable.ts';
import type { EpisodeRead } from '../src/core/episodes/types.ts';

test('portable stream resumes a trailing record and reports oversized input without stalling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'episodes-'));
  const path = join(dir, 'events.jsonl');
  try {
    const request: EpisodeRead = {
      scope: { source_id: 'default', tenant: 'lab', room: 'dev', project: 'demo' },
      input: { id: 'main', path, origin: 'portable', producer: 'job', principal: 'worker' },
      since: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z', live: true,
      dictionary: [], cursor: {}, deadline: Date.now() + 10000, maxBytes: 1048576, maxEvents: 100,
    };
    const row = JSON.stringify(eventBase(request, 'run', 'a'));
    writeFileSync(path, `${row}\n${'x'.repeat(70100)}\n${row.slice(0, 20)}`);
    const a = await portableSlice(request);
    expect(a.events.length).toBe(1);
    expect(a.gaps.oversize).toBe(1);
    appendFileSync(path, `${row.slice(20)}\n`);
    const b = await portableSlice({ ...request, cursor: a.cursor });
    expect(b.events).toEqual(a.events);
    writeFileSync(path, `${row}\n`);
    expect((await portableSlice({ ...request, cursor: b.cursor })).retry).toBe('generation_changed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
