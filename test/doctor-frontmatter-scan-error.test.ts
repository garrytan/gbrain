import { describe, test, expect } from 'bun:test';
import { frontmatterEntry } from '../src/commands/doctor/checks/content-quality.ts';

const failingEngine = {
  kind: 'pglite',
  getConfig: async () => null,
  executeRaw: async () => {
    throw new Error('scan database unavailable');
  },
};

async function runWith(only: string) {
  return frontmatterEntry.run({
    engine: failingEngine,
    args: ['--only', only],
    progress: { heartbeat() {} },
  } as never);
}

describe('frontmatter doctor entry when the shared scan throws', () => {
  test('reports errors for both declared checks when running --only frontmatter_repairable', async () => {
    const checks = await runWith('frontmatter_repairable');
    expect(checks.map(c => c.name).sort()).toEqual(['frontmatter_integrity', 'frontmatter_repairable']);
    for (const c of checks) expect(c.status).not.toBe('ok');
  });

  test('control: entry declares both emitted names', () => {
    expect([...frontmatterEntry.emits].sort()).toEqual(['frontmatter_integrity', 'frontmatter_repairable']);
  });
});
