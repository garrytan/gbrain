/**
 * #5856: atom extraction of connector email/meeting pages is on by default;
 * `cycle.extract_atoms.connector_pages=false` opts out. Discovery and the
 * backlog count agree, scoped and brain-wide; checkout-backed sources and
 * other connector page types are unaffected.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { countExtractAtomsBacklog, discoverExtractablePages } from '../src/core/cycle/extract-atoms.ts';
const CONNECTOR_ATOM_PAGES_KEY = 'cycle.extract_atoms.connector_pages';
const SKIP_BULK_EMAIL_KEY = 'cycle.extract_atoms.skip_bulk_email';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  await engine.executeRaw('DELETE FROM pages');
  await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
  await engine.executeRaw('DELETE FROM config WHERE key = ANY($1::text[])', [[CONNECTOR_ATOM_PAGES_KEY, SKIP_BULK_EMAIL_KEY]]);
  await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES('gmail','gmail',jsonb_build_object('kind','google'))");
  await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('notes','notes','/tmp/gbrain-connector-atom-notes')");
  const prose = (n: string) => `A durable decision about ${n}, recorded in prose with context. `.repeat(12);
  await engine.putPage('emails/thread-1', { type: 'email', title: 'Thread 1', compiled_truth: prose('thread 1') } as never, { sourceId: 'gmail' });
  await engine.putPage('calendar/standup', { type: 'meeting', title: 'Standup', compiled_truth: prose('standup') } as never, { sourceId: 'gmail' });
  await engine.putPage('notes/connector-note', { type: 'note', title: 'Note', compiled_truth: prose('connector note') } as never, { sourceId: 'gmail' });
  await engine.putPage('emails/forwarded', { type: 'email', title: 'Forwarded', compiled_truth: prose('forwarded') } as never, { sourceId: 'notes' });
});

const slugs = async (sourceId: string) => (await discoverExtractablePages(engine, sourceId)).map(p => p.slug).sort();

test('on by default: connector email and meeting pages are discovered and counted with no setting', async () => {
  expect(await slugs('gmail')).toEqual(['calendar/standup', 'emails/thread-1', 'notes/connector-note']);
  expect(await countExtractAtomsBacklog(engine, 'gmail')).toBe(3);
  expect(await countExtractAtomsBacklog(engine)).toBe(4);
});

test('opted out: connector email and meeting pages are neither discovered nor counted', async () => {
  for (const off of ['false', '0', 'off', 'no', ' FALSE ']) {
    await engine.setConfig(CONNECTOR_ATOM_PAGES_KEY, off);
    expect(await slugs('gmail')).toEqual(['notes/connector-note']);
    expect(await countExtractAtomsBacklog(engine, 'gmail')).toBe(1);
    expect(await slugs('notes')).toEqual(['emails/forwarded']);
    expect(await countExtractAtomsBacklog(engine, 'notes')).toBe(1);
    expect(await countExtractAtomsBacklog(engine)).toBe(2);
  }
  await engine.setConfig(CONNECTOR_ATOM_PAGES_KEY, 'true');
  expect(await countExtractAtomsBacklog(engine, 'gmail')).toBe(3);
});


describe('cycle.extract_atoms.skip_bulk_email', () => {
  const OWNER = 'owner@example.com';
  const email = (slug: string, labels: string[], senders: string[], type = 'email', sourceId = 'gmail') =>
    engine.putPage(slug, {
      type, title: slug, compiled_truth: `A durable decision about ${slug}, recorded in prose with context. `.repeat(12),
      frontmatter: { account: OWNER, labels, senders },
    } as never, { sourceId });
  beforeEach(async () => {
    await email('emails/promo', ['CATEGORY_PROMOTIONS', 'INBOX'], ['news@shop.example']);
    await email('emails/social', ['CATEGORY_SOCIAL'], ['notify@social.example']);
    await email('emails/forum', ['CATEGORY_FORUMS'], ['list@forum.example']);
    await email('emails/promo-owner-replied', ['CATEGORY_PROMOTIONS', 'INBOX'], ['news@shop.example', 'Owner@Example.com']);
    await email('emails/promo-sent-label', ['CATEGORY_PROMOTIONS', 'SENT'], ['news@shop.example', 'alias@example.com']);
    await email('emails/receipt', ['CATEGORY_UPDATES', 'INBOX'], ['billing@vendor.example']);
    await email('notes/promo-labelled-note', ['CATEGORY_PROMOTIONS'], ['news@shop.example'], 'note');
    await email('emails/promo-in-checkout', ['CATEGORY_PROMOTIONS'], ['news@shop.example'], 'email', 'notes');
  });
  const bulk = ['emails/forum', 'emails/promo', 'emails/social'];
  const all = ['calendar/standup', 'emails/forum', 'emails/promo', 'emails/promo-owner-replied', 'emails/promo-sent-label',
    'emails/receipt', 'emails/social', 'emails/thread-1', 'notes/connector-note', 'notes/promo-labelled-note'];

  test('off by default: bulk-category threads are discovered and counted', async () => {
    expect(await slugs('gmail')).toEqual(all);
    expect(await countExtractAtomsBacklog(engine, 'gmail')).toBe(all.length);
  });

  test('on: bulk threads the owner never wrote in are skipped; owner threads, Updates, other types and checkout sources stay', async () => {
    for (const on of ['true', '1', 'on', 'yes', ' TRUE ']) {
      await engine.setConfig(SKIP_BULK_EMAIL_KEY, on);
      const kept = all.filter(s => !bulk.includes(s));
      expect(await slugs('gmail')).toEqual(kept);
      expect(await countExtractAtomsBacklog(engine, 'gmail')).toBe(kept.length);
      expect(await slugs('notes')).toEqual(['emails/forwarded', 'emails/promo-in-checkout']);
      expect(await countExtractAtomsBacklog(engine)).toBe(kept.length + 2);
    }
    await engine.setConfig(SKIP_BULK_EMAIL_KEY, 'false');
    expect(await countExtractAtomsBacklog(engine, 'gmail')).toBe(all.length);
  });

  test('connector_pages=false still wins: every connector email and meeting page is skipped', async () => {
    await engine.setConfig(SKIP_BULK_EMAIL_KEY, 'true');
    await engine.setConfig(CONNECTOR_ATOM_PAGES_KEY, 'false');
    expect(await slugs('gmail')).toEqual(['notes/connector-note', 'notes/promo-labelled-note']);
  });
});
