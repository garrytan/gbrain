/**
 * #10508: bootstrap AGENTS.md and GITHUB.md templates (and vendored template-repo
 * copies) document the managed canonical worktree exception to `gbrain sources push`
 * so agents do not loop on `writer_coordinator_required`.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..');

describe('#10508 bootstrap templates document managed canonical worktree exception', () => {
  const files = [
    'templates/bootstrap/AGENTS.md.template',
    'templates/bootstrap/GITHUB.md.template',
    'templates/bootstrap/template-repo/AGENTS.md',
    'templates/bootstrap/template-repo/GITHUB.md',
  ];

  for (const rel of files) {
    test(`${rel} names writer_coordinator_required and the managed-worktree path`, () => {
      const text = readFileSync(join(REPO, rel), 'utf8');
      expect(text).toContain('writer_coordinator_required');
      expect(text).toContain('put_page');
      expect(text).toContain('gbrain sources writer status --probe --json');
      expect(text).toContain('gbrain git commit-push');
    });
  }
});
