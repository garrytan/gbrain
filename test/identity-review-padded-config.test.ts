import { beforeAll, afterAll, test, expect } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readIdentityReviews, writeIdentityReviews } from '../src/core/apple-contacts/identity-match.ts';
import { identityLinksOn, IDENTITY_LINKS_CONFIG_KEY as key } from '../src/core/google/contact-identity.ts';

let db: PGLiteEngine;
beforeAll(async () => {
  db = new PGLiteEngine();
  await db.connect({ engine: 'pglite' });
  await db.initSchema();
});
afterAll(async () => { await db.disconnect(); });

test('guarded review insert and removal agree with identityLinksOn on padded values', async () => {
  const reviews = [{ slug: 'people/fern', contact_id: 'fern' }] as Parameters<typeof writeIdentityReviews>[2];
  const count = async () => (await readIdentityReviews(db, 'default')).length;
  const results: Array<[string, boolean, number, number]> = [];
  for (const pad of ['', ' ', '\f', ' ', '﻿']) {
    await db.setConfig(key, pad + 'ON' + pad);
    const on = await identityLinksOn(db);
    await writeIdentityReviews(db, 'default', [], key);
    await writeIdentityReviews(db, 'default', reviews, key);
    const inserted = await count();
    await writeIdentityReviews(db, 'default', reviews);
    await writeIdentityReviews(db, 'default', [], key);
    results.push([JSON.stringify(pad), on, inserted, await count()]);
    await writeIdentityReviews(db, 'default', [], undefined as unknown as string);
  }
  expect(results.map(r => [r[1], r[2], r[3]])).toEqual(results.map(() => [true, 1, 0]));
  await db.setConfig(key, 'off');
  await writeIdentityReviews(db, 'default', reviews, key);
  expect(await count()).toBe(0);
});
