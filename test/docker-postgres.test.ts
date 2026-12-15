/**
 * docker-postgres — the PURE parts of gbrain's own-container seam only.
 * Never invokes real docker: `isGbrainDockerUrl` is string classification,
 * and the exported constants are the DRY contract between the init ladder's
 * docker rung and db-repair's conn_refused auto arm (the container name and
 * image must never fork into two drifting literals).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';

import {
  GBRAIN_PG_CONTAINER,
  GBRAIN_PG_HOST_PORT,
  GBRAIN_PG_IMAGE,
  isGbrainDockerUrl,
} from '../src/core/docker-postgres.ts';

describe('isGbrainDockerUrl', () => {
  it('matches localhost on the dedicated port, both loopback spellings', () => {
    expect(isGbrainDockerUrl('postgresql://u:p@localhost:5434/db')).toBe(true);
    expect(isGbrainDockerUrl('postgresql://u:p@127.0.0.1:5434/db')).toBe(true);
    // Both schemes classify the same way.
    expect(isGbrainDockerUrl('postgres://u:p@localhost:5434/db')).toBe(true);
  });

  it('rejects other ports — even other local Postgres servers', () => {
    expect(isGbrainDockerUrl('postgresql://u:p@localhost:5432/db')).toBe(false);
    expect(isGbrainDockerUrl('postgresql://u:p@127.0.0.1:5433/db')).toBe(false);
    expect(isGbrainDockerUrl('postgresql://u:p@localhost:59999/db')).toBe(false);
  });

  it('rejects non-loopback hosts, even on the dedicated port', () => {
    expect(isGbrainDockerUrl('postgresql://u:p@db.example.com:5434/db')).toBe(false);
    expect(isGbrainDockerUrl('postgresql://u:p@192.168.1.10:5434/db')).toBe(false);
    expect(isGbrainDockerUrl('postgresql://u:p@aws-0-us-east-1.pooler.supabase.com:5434/postgres')).toBe(false);
  });

  it('returns false (never throws) on garbage input', () => {
    expect(isGbrainDockerUrl('')).toBe(false);
    expect(isGbrainDockerUrl('not a url at all')).toBe(false);
    expect(isGbrainDockerUrl('localhost:5434')).toBe(false);
    expect(isGbrainDockerUrl('://:5434')).toBe(false);
  });
});

describe('constants pinned (the DRY seam between the init rung and the repair arm)', () => {
  it('container name, image, and host port are the published contract', () => {
    expect(GBRAIN_PG_CONTAINER).toBe('gbrain-postgres');
    expect(GBRAIN_PG_IMAGE).toBe('pgvector/pgvector:pg16-bookworm');
    // The port backs isGbrainDockerUrl's match — pin it so a drift is loud.
    expect(GBRAIN_PG_HOST_PORT).toBe(5434);
  });
});

describe('the pgvector image names its Debian release (#11866)', () => {
  // The bare `pgvector/pgvector:pg16` tag moved to Debian 13 (glibc 2.41), whose en_US.utf8 lowercases 27 code points
  // the shadow seed's en-us-v1 fold leaves alone, so `gbrain engine shadow seed` refused every brain the init rung made
  // there and the shadow E2E files failed on a local test database while CI's pinned image passed.
  const ROOT = join(import.meta.dir, '..');
  const files = ['docker-compose.test.yml', 'CONTRIBUTING.md', 'docs/TESTING.md', 'test/e2e/graduation-faults.test.ts'];

  it('the init rung, the local test database and the docs that start one use the same release-named image', () => {
    expect(GBRAIN_PG_IMAGE).toMatch(/^pgvector\/pgvector:pg\d+-bookworm$/);
    for (const file of files) {
      const refs = readFileSync(join(ROOT, file), 'utf8').match(/pgvector\/pgvector:pg\d+[\w.@:-]*/g) ?? [];
      expect(refs.length).toBeGreaterThan(0);
      expect({ file, other: refs.filter(ref => ref !== GBRAIN_PG_IMAGE) }).toEqual({ file, other: [] });
    }
  });
});
