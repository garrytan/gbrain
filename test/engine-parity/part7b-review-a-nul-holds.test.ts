/**
 * Part 7b review fixes, held-row and orphaned-fence reads: a text holding a NUL byte is refused with the error the server gives
 * for it (`22021`, `invalid byte sequence for encoding "UTF8": 0x00`), not with a store-specific argument error. Every rejection
 * is compared as `{ code, message }`, never as a code alone.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listHeldFactRows', 'listHeldHomeRows', 'listOrphanedFenceRows', 'listOrphanedFenceHoldRows', 'heldEntityPageDeleted', 'heldTargetPageLive',
  'readHeldAccessState', 'listHeldMoveRows', 'listStruckHeldRows', 'readHeldRowVisibility', 'heldMoveDue', 'readHeldPageLocation', 'scanUnfencedFactRows',
  'listFencedFactsOfMissingPages'] as const;

/** Runs one call: its value, or the rejection as `{ code, message }` (a panic, a typed refusal or a JavaScript runtime error fails the case). */
async function settle<T>(b: ParityBackend, member: (typeof MEMBERS)[number], run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> {
  try {
    const value = await run();
    reached.add(`${b}:${member}`);
    return { value };
  } catch (error) {
    const { code } = rejectionOf(error);
    reached.add(`${b}:${member}`);
    return { code, message: error instanceof Error ? error.message : String(error) };
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const NUL_ERROR = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
const NUL = '\u0000';

parityTest('listHeldFactRows, listHeldHomeRows and listOrphanedFenceRows refuse a NUL byte in the source id or day count with the server\'s own error, even when nothing is held', { methods: ['listHeldFactRows', 'listHeldHomeRows', 'listOrphanedFenceRows'] }, async (e, b) => {
  const held = (source: string, days: string) => settle(b, 'listHeldFactRows', () => e.listHeldFactRows(source, days));
  const home = (source: string) => settle(b, 'listHeldHomeRows', () => e.listHeldHomeRows(source, 0));
  const orphaned = (source: string) => settle(b, 'listOrphanedFenceRows', () => e.listOrphanedFenceRows(source));
  const out = {
    heldClean: await held('default', '30'),
    heldNulSource: await held('de' + NUL + 'fault', '30'),
    heldNulDays: await held('default', '3' + NUL),
    homeClean: await home('default'),
    homeNulSource: await home('de' + NUL + 'fault'),
    orphanedClean: await orphaned('default'),
    orphanedNulSource: await orphaned('de' + NUL + 'fault'),
  };
  for (const [key, answer] of Object.entries(out)) {
    if (key.includes('Nul')) expect(answer, key).toEqual(NUL_ERROR); else expect(answer, key).toEqual({ value: [] });
  }
  return out;
});

parityTest('listOrphanedFenceHoldRows refuses a NUL byte in a source id, a kind or the owner or run filter with the server\'s own error, even with no kinds', { methods: ['listOrphanedFenceHoldRows'] }, async (e, b) => {
  const ask = (sources: string[], kinds: string[], filter: { ownerKey?: string; runId?: string } = {}) => settle(b, 'listOrphanedFenceHoldRows', () => e.listOrphanedFenceHoldRows(sources, kinds, filter));
  const out = {
    clean: await ask(['default'], ['fact_fence']),
    nulSource: await ask(['de' + NUL + 'fault'], ['fact_fence']),
    nulSourceNoKinds: await ask(['de' + NUL + 'fault'], []),
    nulKind: await ask(['default'], ['fact_' + NUL]),
    nulOwner: await ask(['default'], ['fact_fence'], { ownerKey: 'page:' + NUL }),
    nulRun: await ask(['default'], ['fact_fence'], { runId: 'run' + NUL }),
  };
  expect(out.clean).toEqual({ value: [] });
  for (const key of ['nulSource', 'nulSourceNoKinds', 'nulKind', 'nulOwner', 'nulRun'] as const) expect(out[key], key).toEqual(NUL_ERROR);
  return out;
});

parityTest('the held-row page and source reads refuse a NUL byte in a source id, slug or entity with the server\'s own error, even when nothing matches', { methods: ['heldEntityPageDeleted', 'heldTargetPageLive', 'readHeldAccessState', 'listHeldMoveRows', 'listStruckHeldRows', 'readHeldRowVisibility', 'heldMoveDue', 'readHeldPageLocation', 'scanUnfencedFactRows', 'listFencedFactsOfMissingPages'] }, async (e, b) => {
  const out = {
    entityDeletedClean: await settle(b, 'heldEntityPageDeleted', () => e.heldEntityPageDeleted('default', 'people/none')),
    entityDeletedNulSource: await settle(b, 'heldEntityPageDeleted', () => e.heldEntityPageDeleted('de' + NUL + 'fault', 'people/none')),
    entityDeletedNulSlug: await settle(b, 'heldEntityPageDeleted', () => e.heldEntityPageDeleted('default', 'people/' + NUL)),
    targetLiveClean: await settle(b, 'heldTargetPageLive', () => e.heldTargetPageLive('default', 'people/none')),
    targetLiveNulSource: await settle(b, 'heldTargetPageLive', () => e.heldTargetPageLive('de' + NUL + 'fault', 'people/none')),
    targetLiveNulSlug: await settle(b, 'heldTargetPageLive', () => e.heldTargetPageLive('default', 'people/' + NUL)),
    accessStateNulSource: await settle(b, 'readHeldAccessState', () => e.readHeldAccessState('de' + NUL + 'fault', 'people/none')),
    accessStateNulEntity: await settle(b, 'readHeldAccessState', () => e.readHeldAccessState('default', 'people/' + NUL)),
    moveRowsClean: await settle(b, 'listHeldMoveRows', () => e.listHeldMoveRows('default')),
    moveRowsNulSource: await settle(b, 'listHeldMoveRows', () => e.listHeldMoveRows('de' + NUL + 'fault')),
    struckRowsClean: await settle(b, 'listStruckHeldRows', () => e.listStruckHeldRows('default')),
    struckRowsNulSource: await settle(b, 'listStruckHeldRows', () => e.listStruckHeldRows('de' + NUL + 'fault')),
    visibilityClean: await settle(b, 'readHeldRowVisibility', () => e.readHeldRowVisibility('default', 'people/none')),
    visibilityNulSource: await settle(b, 'readHeldRowVisibility', () => e.readHeldRowVisibility('de' + NUL + 'fault', 'people/none')),
    visibilityNulSlug: await settle(b, 'readHeldRowVisibility', () => e.readHeldRowVisibility('default', 'people/' + NUL)),
    moveDueClean: await settle(b, 'heldMoveDue', () => e.heldMoveDue('default')),
    moveDueNulSource: await settle(b, 'heldMoveDue', () => e.heldMoveDue('de' + NUL + 'fault')),
    locationClean: await settle(b, 'readHeldPageLocation', () => e.readHeldPageLocation('default', 'people/none')),
    locationNulSource: await settle(b, 'readHeldPageLocation', () => e.readHeldPageLocation('de' + NUL + 'fault', 'people/none')),
    locationNulSlug: await settle(b, 'readHeldPageLocation', () => e.readHeldPageLocation('default', 'people/' + NUL)),
    unfencedClean: await settle(b, 'scanUnfencedFactRows', () => e.scanUnfencedFactRows('default')),
    unfencedNulSource: await settle(b, 'scanUnfencedFactRows', () => e.scanUnfencedFactRows('de' + NUL + 'fault')),
    missingPagesClean: await settle(b, 'listFencedFactsOfMissingPages', () => e.listFencedFactsOfMissingPages('default')),
    missingPagesNulSource: await settle(b, 'listFencedFactsOfMissingPages', () => e.listFencedFactsOfMissingPages('de' + NUL + 'fault')),
  };
  for (const [key, answer] of Object.entries(out)) {
    if (key.includes('Nul')) expect(answer, key).toEqual(NUL_ERROR); else expect(answer, key).not.toHaveProperty('code');
  }
  return out;
});
