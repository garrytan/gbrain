import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { assessDefaultSourcePath } from '../src/core/default-source-path-check.ts';
import { defaultSourceLocalPathCheck } from '../src/commands/doctor/checks/default-source-path.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

describe('assessDefaultSourcePath managed collision guidance (#11025 ask 1)', () => {
  const BASE = {
    defaultSource: { local_path: null as string | null },
    livePages: 2,
    fileBackedPages: 2,
    repoPath: '/tmp/brain-fixture',
    repoPathIsDir: true,
    collidingSourceId: 'brain',
  };

  test('managed collision omits unmanaged set-path repair, avoids false never-reach-disk claim, cites inspection and untrack guide', () => {
    const a = assessDefaultSourcePath({ ...BASE, managed: true, sharedPages: 0 });
    expect(a.status).toBe('warn');
    expect(a.message).not.toContain('Fix with `gbrain sources set-path default <path>`');
    expect(a.message).not.toContain('never reach disk');
    expect(a.message).toContain('gbrain sources writer status default --json');
    expect(a.message).toContain('storage.db_only');
    expect(a.message).toContain('docs/guides/shared-checkout-git.md#untrack');
  });

  test('managed collision preserves the sharedPages duplicate-import warning', () => {
    const a = assessDefaultSourcePath({ ...BASE, managed: true, sharedPages: 3 });
    expect(a.status).toBe('warn');
    expect(a.message).toContain('3 default-source page(s) share a file path with a live "brain" page');
    expect(a.message).toContain('Compare those files');
  });

  test('unknown persistence mode warns without emitting the unmanaged set-path repair command', () => {
    const a = assessDefaultSourcePath({ ...BASE, managed: 'unknown', sharedPages: 1 });
    expect(a.status).toBe('warn');
    expect(a.message).not.toContain('Fix with `gbrain sources set-path default <path>`');
    expect(a.message).toContain('gbrain sources writer status --probe --json');
    expect(a.message).toContain('1 default-source page(s) share a file path with a live "brain" page');
  });
});

describe('defaultSourceLocalPathCheck integration on PGLite (#11025 ask 1)', () => {
  let engine: PGLiteEngine;
  let repoDir: string;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    repoDir = mkdtempSync(join(tmpdir(), 'gbrain-dsp-managed-'));
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(repoDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.setConfig('sync.repo_path', repoDir);
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('brain', 'brain', $1, '{}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path`,
      [repoDir],
    );
    await engine.putPage('actions/2026/12/a1', {
      type: 'note',
      title: 'Action 1',
      compiled_truth: 'Action body',
      timeline: '',
      frontmatter: {},
      source_path: 'actions/2026/12/a1.md',
    }, { sourceId: 'default' });
  });

  test('managed brain emits managed-correct guidance and preserves sharedPages evidence', async () => {
    await engine.putPage('actions/2026/12/a1', {
      type: 'note',
      title: 'Action 1',
      compiled_truth: 'Action body',
      timeline: '',
      frontmatter: {},
      source_path: 'actions/2026/12/a1.md',
    }, { sourceId: 'brain' });
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = true WHERE singleton = 1`);

    const check = await defaultSourceLocalPathCheck(engine);
    expect(check?.status).toBe('warn');
    expect(check?.message).not.toContain('Fix with `gbrain sources set-path default <path>`');
    expect(check?.message).toContain('storage.db_only');
    expect(check?.message).toContain('1 default-source page(s) share a file path with a live "brain" page');
  });

  test('unreadable persistence mode falls back to unknown warning, never unmanaged set-path advice', async () => {
    const failing = Object.create(engine) as BrainEngine;
    failing.executeRaw = async (sql, params, opts) => {
      if (/persistence_brain/.test(sql)) throw new Error('persistence_brain read refused');
      return engine.executeRaw(sql, params, opts);
    };
    const check = await defaultSourceLocalPathCheck(failing);
    expect(check?.status).toBe('warn');
    expect(check?.message).not.toContain('Fix with `gbrain sources set-path default <path>`');
    expect(check?.message).toContain('gbrain sources writer status --probe --json');
  });

  test('unmanaged brain keeps the legacy leak-guard set-path guidance', async () => {
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
    const check = await defaultSourceLocalPathCheck(engine);
    expect(check?.status).toBe('warn');
    expect(check?.message).toContain('Fix with `gbrain sources set-path default <path>`');
  });
});
