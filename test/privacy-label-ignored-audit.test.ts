/**
 * GST-4426 audit of the privacy_label_ignored doctor check (red-first):
 * - a negated or unrelated value ("unrestricted", "non-confidential", "not private", "secretary") is information, not a
 *   private-sounding warning, and a plainly private word the old list missed ("sensitive", "classified", "PII") warns;
 * - with visibility.honor_aliases off gbrain reads no alias, so a page labelled only `access: private` is readable by
 *   remote callers: the check reports it instead of staying ok;
 * - on a repo-less brain the message does not claim the label fails to keep pages out of git.
 * Label values are invented; slugs are placeholders.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { CLASSIFY_ROWS, privacyLabelIgnoredCheck } from '../src/commands/doctor/checks/privacy-label-ignored.ts';
import { plainlyPrivate } from '../src/core/search/ignored-privacy-labels.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  __resetPrivateVisibilityCacheForTests();
});

async function labelled(slug: string, frontmatter: Record<string, unknown>, type = 'note'): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash, created_at, updated_at)
     VALUES ($1, 'default', $3, $1, '', $2::jsonb, $1, now(), now())`, [slug, JSON.stringify(frontmatter), type]);
}

describe('plainlyPrivate', () => {
  test('negated and unrelated words are not private; plainly private words are', () => {
    for (const value of ['unrestricted', 'non-confidential', 'not private', 'Not Confidential', 'nonpersonal', 'impersonal', 'secretary notes', 'team-only', 'public'])
      expect([value, plainlyPrivate(value)]).toEqual([value, false]);
    for (const value of ['personal', 'health record (invented)', 'PRIVATE - share with alice-example only', 'Sensitive', 'classified', 'PII',
      'privileged', 'medical', 'do not share', 'owner-only', 'restricted', 'confidentially kept', 'trade secrets', 'healthcare', 'privateNotes', 'PrivateNotes'])
      expect([value, plainlyPrivate(value)]).toEqual([value, true]);
  });
});

describe('privacy_label_ignored check', () => {
  test('a negated value is information and a missed private word warns', async () => {
    await labelled('notes/open-plan', { access: 'unrestricted' });
    const info = await privacyLabelIgnoredCheck(engine);
    expect(info.status).toBe('ok');
    expect(info.severity).toBe('info');
    await labelled('notes/hr-file', { confidentiality: 'sensitive' });
    const warned = await privacyLabelIgnoredCheck(engine);
    expect(warned.status).toBe('warn');
    expect(warned.message).toContain('confidentiality: "sensitive"');
  });

  test('with visibility.honor_aliases off, a page labelled only access: private is reported', async () => {
    await labelled('notes/alias-only', { access: 'private' });
    expect((await privacyLabelIgnoredCheck(engine)).status).toBe('ok');
    await engine.setConfig('visibility.honor_aliases', 'false');
    const off = await privacyLabelIgnoredCheck(engine);
    expect(off.status).toBe('warn');
    expect(off.message).toContain('access: "private"');
    expect(off.message).toContain('visibility.honor_aliases is off');
    expect(off.details?.honor_aliases).toBe(false);
  });

  test('a repo-less brain gets no git sentence; a brain with a repo keeps it', async () => {
    await labelled('notes/personal-plan', { access: 'personal' });
    const repoLess = await privacyLabelIgnoredCheck(engine);
    expect(repoLess.status).toBe('warn');
    expect(repoLess.message).not.toContain('git');
    expect(repoLess.details?.git).toBe(false);
    await engine.setConfig('sync.repo_path', '/tmp/brain-example');
    const withRepo = await privacyLabelIgnoredCheck(engine);
    expect(withRepo.message).toContain('does not keep them out of git');
    expect(withRepo.details?.git).toBe(true);
  });

  test('an event page with no captured_via is counted (null-safe exclusion)', async () => {
    await labelled('events/offsite', { confidentiality: 'secret plans' }, 'event');
    const ev = await privacyLabelIgnoredCheck(engine);
    expect(ev.status).toBe('warn');
    expect(ev.details?.pages).toBe(1);
  });

  test('a private-sounding value below the 50 most frequent values still warns', async () => {
    for (let i = 0; i < 55; i++) for (let j = 0; j < 2; j++) await labelled(`notes/team-${i}-${j}`, { access: `team-${i}` });
    await labelled('notes/hr-one', { access: 'medical' });
    const c = await privacyLabelIgnoredCheck(engine);
    expect(c.details?.values_truncated).toBe(true);
    expect(c.status).toBe('warn');
    expect(c.message).toContain('access: "medical"');
  });

  test('past CLASSIFY_ROWS distinct non-private values without private stems resolves to ok/info; >CLASSIFY_ROWS stem-matching negated values stays bounded unknown', async () => {
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash, created_at, updated_at)
      SELECT 'notes/t-' || g, 'default', 'note', 'notes/t-' || g, '', jsonb_build_object('access', 'team-' || g), 'h' || g, now(), now()
      FROM generate_series(0, $1::int) AS g`, [CLASSIFY_ROWS]);
    const clean = await privacyLabelIgnoredCheck(engine);
    expect(clean.status).toBe('ok');
    expect(clean.severity).toBe('info');
    expect(clean.details?.health).toBeUndefined();

    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, content_hash, created_at, updated_at)
      SELECT 'notes/u-' || g, 'default', 'note', 'notes/u-' || g, '', jsonb_build_object('access', 'unrestricted-' || g), 'hu' || g, now(), now()
      FROM generate_series(0, $1::int) AS g`, [CLASSIFY_ROWS]);
    const overflow = await privacyLabelIgnoredCheck(engine);
    expect(overflow.status).toBe('warn');
    expect([overflow.details?.health, overflow.details?.reason, overflow.details?.bound]).toEqual(['unknown', 'bound', 'classify_cap']);
  });
});
