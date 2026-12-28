/**
 * #10980 & #9526:
 * - #10980: bulk-ingestion directs bulk media/meeting requests to existing
 *   type skills (media-ingest / meeting-ingestion) for page templates while
 *   preserving its locked v0.60.781.0 4,096-byte prefix and <=16,384 B cap;
 *   media-ingest advertises channel/playlist/bulk triggers.
 * - #9526: docs/guides/repo-architecture.md reconciles personal tasks to brain
 *   slug `ops/tasks` (matching daily-task-manager) and fixes the inverted
 *   Boundary Test row; daily-task-manager distinguishes personal tasks from
 *   project engineering backlogs past its locked 4,096-byte prefix.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..');

describe('#10980: bulk-ingestion and media-ingest routing for bulk media', () => {
  test('bulk-ingestion routes existing-type bulk requests to media-ingest / meeting-ingestion within 16 KiB cap', () => {
    const raw = readFileSync(join(REPO, 'skills/bulk-ingestion/SKILL.md'), 'utf8');
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(16_384);
    expect(raw).toContain('media-ingest');
    expect(raw).toContain('meeting-ingestion');
    expect(raw).toContain('published-works');
  });

  test('media-ingest includes YouTube channel / playlist / bulk video triggers', () => {
    const raw = readFileSync(join(REPO, 'skills/media-ingest/SKILL.md'), 'utf8');
    expect(raw).toMatch(/ingest this YouTube channel/i);
    expect(raw).toMatch(/ingest this playlist/i);
    expect(raw).toMatch(/bulk-ingestion/i);
  });
});

describe('#9526: repo-architecture and daily-task-manager agree on ops/tasks', () => {
  test('docs/guides/repo-architecture.md routes personal tasks to ops/tasks and fixes the Boundary Test row', () => {
    const raw = readFileSync(join(REPO, 'docs/guides/repo-architecture.md'), 'utf8');
    expect(raw).toContain('ops/tasks');
    expect(raw).not.toContain('agent-repo/tasks/');
    expect(raw).not.toContain('tasks/                 # Current task list');
    // Boundary Test row must place switching AI agents under Brain Repo (not Agent Repo).
    expect(raw).not.toMatch(/\|\s*Would this file transfer if you switched AI agents\?\s*\|\s*YES\s*\|\s*--\s*\|/);
    expect(raw).toMatch(/\|[^\n]*switched AI agents\?\s*\|\s*--\s*\|\s*YES\s*\|/);
  });

  test('daily-task-manager clarifies personal task list vs project backlog scope', () => {
    const raw = readFileSync(join(REPO, 'skills/daily-task-manager/SKILL.md'), 'utf8');
    expect(raw).toMatch(/personal task list/i);
    expect(raw).toMatch(/project.*backlog|engineering backlog/i);
  });
});
