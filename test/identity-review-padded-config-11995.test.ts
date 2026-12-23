/**
 * #11995: writeIdentityReviews SQL config guard must use shared edgeTrimSql(value)
 * so Unicode whitespace-padded config values agree with JS trim in identityLinksOn.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readIdentityReviews, writeIdentityReviews } from '../src/core/apple-contacts/identity-match.ts';
import { identityLinksOn, IDENTITY_LINKS_CONFIG_KEY as key } from '../src/core/google/contact-identity.ts';

let db: PGLiteEngine;

beforeAll(async () => {
  db = new PGLiteEngine();
  await db.connect({ engine: 'pglite' });
  await db.initSchema();
}, 120_000);

afterAll(async () => {
  await db.disconnect();
});

test('guarded identity-review insert and delete agree with identityLinksOn across Unicode whitespace padding', async () => {
  const reviews = [{ slug: 'people/alice-example', contact_id: 'alice-example' }] as Parameters<typeof writeIdentityReviews>[2];
  const count = async () => (await readIdentityReviews(db, 'default')).length;

  for (const pad of ['', '\u00a0', '\f', '\u2003', '\ufeff']) {
    await db.setConfig(key, pad + 'ON' + pad);
    expect(await identityLinksOn(db)).toBe(true);
    await writeIdentityReviews(db, 'default', reviews, key);
    expect(await count()).toBe(1);
    await writeIdentityReviews(db, 'default', [], key);
    expect(await count()).toBe(0);
  }

  // Neighboring control: padded OFF value keeps guard closed.
  await db.setConfig(key, '\u00a0OFF\u00a0');
  expect(await identityLinksOn(db)).toBe(false);
  await writeIdentityReviews(db, 'default', reviews, key);
  expect(await count()).toBe(0);
});
