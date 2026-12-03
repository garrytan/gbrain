/**
 * BrainEngine parity: the link reads a remote entity card and a remote record continuation make over the served wire: the
 * relationship note of a card (listRelationshipNoteRows) and the record metadata of the referrers get_backlinks pages
 * (listRecordMetadataRows).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) a remote caller (read policy
 *    world-only, excludePrivate true) gets the same answer from the loaders those operations call, and the answer names no private page.
 *    - loadRelationshipNotes (link-relationship-notes.ts, the card's note) names the company a person left, never a private company
 *      (a private target).
 *    - readRecordMetadata (mentions/referrers.ts, the record continuation) carries the amends link of a referrer to a readable record,
 *      never the amends link to a private page, and none of a private referrer.
 *  - Regression: on the served arm each member was refused for a remote caller (not on OWNER_IPC_REMOTE_TYPED_READS), so the card lost
 *    its note (the loader fails open) and the record continuation failed with a typed engine_capability_missing refusal.
 *  - Why existing coverage misses it: link-temporal.test.ts calls the members and the loaders on the arm's own engine with a scope the
 *    test builds; no case marked the caller remote, so the served wire never carried either.
 *  - The caller carries the member claim a remote operation sends (operation-load.ts): on the served arm the brain server
 *    narrows these members to the claim's sources, and a call with no claim reads nothing.
 *  - Seam: none. Pages, links and transitions are written with putPage, addLink and writeManualLinkTransitions. The whole entity and
 *    get_backlinks operations are not the proof: on the served arm they also need members no served group owns (readReferrerGroupRows,
 *    readReferrerTypes, readReferrerTargetCounts), so the loaders are called directly under a remote world-only caller.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withMemberClaim } from '../../src/core/member-claim.ts';
import { loadRelationshipNotes, relationshipNoteKey } from '../../src/core/link-relationship-notes.ts';
import { readRecordMetadata } from '../../src/core/mentions/referrers.ts';
import { writeManualTransitions } from '../../src/core/link-temporal-apply.ts';
import { servedConnectionOf } from '../../src/core/rust-engine/served/store-returning.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, type: string, frontmatter: Record<string, unknown> = {}) => ({ type: type as never, title, compiled_truth: `${title}.`, timeline: '', frontmatter });

/** A remote world-only caller in the source `default`, with the member claim a remote operation carries (operation-load.ts). */
const CLAIM = { clientId: 'link-notes-client', sourceId: 'default', allowedSources: null };
const worldOnly = <T>(fn: () => Promise<T>) =>
  withRemoteCaller(true, () => withCallerAccess({ identity: [], audience: null, audienceIdentities: [] }, () => withMemberClaim(CLAIM, fn)));

parityTest('a remote world-only read of the relationship note names no dated relationship, and its rows name the readable company only', {
  methods: ['putPage', 'addLink', 'writeManualLinkTransitions', 'listRelationshipNoteRows'], timeout: 240_000,
}, async (engine: BrainEngine) => {
  await engine.putPage('people/notemark-alice', page('Notemark Alice', 'person'));
  await engine.putPage('companies/notemark-open-co', page('Notemark Open Co', 'company'));
  await engine.putPage('companies/notemark-hidden-co', page('Notemark Hidden Co', 'company', { visibility: 'private' }));
  for (const to of ['companies/notemark-open-co', 'companies/notemark-hidden-co']) {
    await engine.addLink('people/notemark-alice', to, 'works at', 'works_at', 'manual');
    await writeManualTransitions(engine, { from: 'people/notemark-alice', to, linkType: 'works_at', sourceId: 'default' }, { validFrom: '2020-01-01', validUntil: '2022-06-30' });
  }
  const subjects = [{ slug: 'people/notemark-alice', source_id: 'default', summary: 'Alice summary.' }];
  const notes = await worldOnly(() => loadRelationshipNotes(engine, subjects, { excludePrivate: true }));
  // A remote row carries no date, so the note has no ended relationship to name (and no stale-summary warning): it reads nothing.
  expect(notes.get(relationshipNoteKey('default', 'people/notemark-alice'))).toBeUndefined();
  const rows = await worldOnly(() => engine.listRelationshipNoteRows(subjects, { excludePrivate: true }));
  expect(rows.map(r => r.to_slug)).toEqual(['companies/notemark-open-co']);
  expect(JSON.stringify(rows)).not.toMatch(/notemark-hidden-co|2020-01-01|2022-06-30/);
  return { notes: [...notes.entries()], rows: rows.map(r => r.to_slug) };
});

parityTest('a remote world-only read of the record metadata carries the amends link to a readable record, never one to a private page or from a private referrer', {
  methods: ['putPage', 'getPage', 'addLink', 'listRecordMetadataRows'], timeout: 240_000,
}, async (engine: BrainEngine) => {
  await engine.putPage('crm/recmark-acme', page('Recmark Acme', 'company'));
  await engine.putPage('contracts/recmark-msa', page('Recmark MSA', 'contract'));
  await engine.putPage('contracts/recmark-amend', page('Recmark Amend', 'contract'));
  await engine.putPage('contracts/recmark-hidden-original', page('Recmark Hidden Original', 'contract', { visibility: 'private' }));
  await engine.putPage('contracts/recmark-private-amend', page('Recmark Private Amend', 'contract', { visibility: 'private' }));
  for (const from of ['contracts/recmark-msa', 'contracts/recmark-amend', 'contracts/recmark-private-amend']) {
    await engine.addLink(from, 'crm/recmark-acme', 'for Acme', 'mentions', 'manual');
  }
  await engine.addLink('contracts/recmark-amend', 'contracts/recmark-msa', 'amends', 'amends', 'manual');
  await engine.addLink('contracts/recmark-amend', 'contracts/recmark-hidden-original', 'amends', 'amends', 'manual');
  await engine.addLink('contracts/recmark-private-amend', 'contracts/recmark-msa', 'amends', 'amends', 'manual');
  const ids = new Map<string, number>();
  for (const slug of ['contracts/recmark-msa', 'contracts/recmark-amend', 'contracts/recmark-private-amend']) ids.set(slug, Number((await engine.getPage(slug))!.id));
  const meta = await worldOnly(() => readRecordMetadata(engine, [...ids.values()], { referrerSources: ['default'], excludePrivate: true }));
  // The private referrer's own row is not compared: the brain server drops a page id the caller may not read
  // (served/remote-arg-scope.ts), while a store in process answers it; in process no caller sends one, because
  // get_backlinks reads the referrers under the caller's policy first.
  const view = [...ids].filter(([slug]) => slug !== 'contracts/recmark-private-amend').map(([slug, id]) => ({ slug, amends: meta.get(id)?.amends?.map(a => a.slug) ?? null }));
  expect(view.find(r => r.slug === 'contracts/recmark-amend')?.amends).toEqual(['contracts/recmark-msa']);
  expect(JSON.stringify(view)).not.toContain('recmark-hidden-original');
  // On the served arm the brain server answers nothing for the private referrer: no status and no link.
  if (servedConnectionOf(engine)) expect(meta.has(ids.get('contracts/recmark-private-amend')!)).toBe(false);
  return view;
});
