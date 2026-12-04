import { describe, expect, test } from 'bun:test';
import { assessDefaultSourcePath } from '../src/core/default-source-path-check.ts';

describe('assessDefaultSourcePath on a managed brain', () => {
  test('colliding checkout does not advise set-path, which a managed rebind rejects', () => {
    const a = assessDefaultSourcePath({
      defaultSource: { local_path: null },
      livePages: 1,
      fileBackedPages: 1,
      repoPath: '/tmp/brain-fixture',
      repoPathIsDir: true,
      collidingSourceId: 'brain',
      managed: true,
    });
    expect(a.status).toBe('warn');
    expect(a.message).not.toContain('Fix with `gbrain sources set-path default <path>`');
    expect(a.message).not.toContain('never reach disk');
    expect(a.message).toContain('storage.db_only');
  });
});
