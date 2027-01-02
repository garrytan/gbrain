/**
 * #13058: a conversation page's links to custom entity types declared by
 * mentions.entity_types are offered as hints; private ones stay out of
 * world-visible facts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { conversationEntityHints } from '../src/core/facts/conversation-entity-hints.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const MEETING = 'meetings/2026-08-12-acme-sync';
let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

describe('#13058 custom entity types hint', () => {
  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.setConfig('mentions.entity_types', 'account');
    const page = (slug: string, type: string, frontmatter: Record<string, unknown> = {}) =>
      engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `# ${slug}`, timeline: '', frontmatter });
    await page(MEETING, 'meeting', { date: '2026-08-12' });
    await page('accounts/acme', 'account');
    await page('accounts/hush', 'account', { visibility: 'private' });
    await engine.addLink(MEETING, 'accounts/acme', '', 'mentions', 'markdown');
    await engine.addLink(MEETING, 'accounts/hush', '', 'mentions', 'markdown');
  });

  test('configured custom type is hinted; private one only for private facts', async () => {
    const world = await conversationEntityHints(engine, 'default', MEETING, 'world');
    const priv = await conversationEntityHints(engine, 'default', MEETING, 'private');
    expect(world).toEqual(['accounts/acme']);
    expect(priv.sort()).toEqual(['accounts/acme', 'accounts/hush']);
  });
});
