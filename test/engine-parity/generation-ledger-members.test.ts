/**
 * BrainEngine parity: the derived generation ledger members of generations/publish.ts, managed.ts and ledger-scrub.ts
 * answer PGLite's output on Postgres and on a Rust brain: the publish walk (identical replay, activation, held rows of one
 * input, attempt counter, retirement valve), the managed activation (record, flip, member gate, settle, the two operator
 * lists) and the purge scrubs, with rows in byte order and JSON text as Postgres keeps it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each case gives the same answer on PGLite, Postgres (en_US collation) and the Rust engine, and the Rust arm
 *    serves every member (the closing pin fails on a typed refusal). Master's statements order text by the
 *    database collation (the publish walk's item keys by bytes), and the Rust engine sorts bytes (RUST_ENGINE_INTERFACES.md "Text order"),
 *    so the source ids, owner keys and slugs of the incarnation and activation lists are plain ASCII letters that sort the
 *    same under byte order and en_US: no `-`, `_`, case or punctuation ties. Only the publish walk's item keys keep `a-z`.
 *  - Regression: these statements were `executeRaw` calls, which the Rust engine refuses (`raw_sql`), so a Rust brain stopped
 *    at its first ledger read of a publication; the activation lists and the scrubs ordered or matched differently there.
 *  - Why existing coverage misses it: test/engine-parity/generation-reads-direct.test.ts covers the four reads that landed
 *    first (readLiveGenerationRow, readGenerationRestored, listHeldGenerationRows, clearTieHeldGenerationRows) and seeds the
 *    Rust arm through the store directly.
 *  - Seam: none. Typed members only, plus the harness `createSource` fixture. Postgres runs when DATABASE_URL is set
 *    (testBackends); the Rust arm runs through test/engine-parity/harness.ts.
 */
import { expect, test } from 'bun:test';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { currentHoldIds, recordHeld } from '../../src/core/generations/publish.ts';
import { readGenerationsConfig } from '../../src/core/generations/config.ts';

const { parityTest } = parityArms(testBackends());

/** Item keys whose heap order (as written) is neither their byte order (`a-z, ab, b`) nor their en_US order (`ab, a-z, b`). */
const KEYS = ['b', 'ab', 'a-z'];
const BYTE_ORDER = ['a-z', 'ab', 'b'];
/** The same shape for the lists master orders by the database collation: letters only, so byte order and en_US agree. */
const PLAIN_KEYS = ['b', 'ab', 'az'];
const PLAIN_ORDER = ['ab', 'az', 'b'];

/** 'ok', or the part of the refusal message `pattern` matches (the whole message when it does not match). */
async function outcome<T>(run: () => Promise<T>, pattern: RegExp): Promise<T | string> {
  try {
    return await run();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return pattern.exec(message)?.[0] ?? message;
  }
}

const activation = (generation: number, operationId: string, completeness: string, activationId: string | null = null) => ({ generation, runId: null,
  operationId, inputPin: 'p', inputSize: 1, completeness, setHash: 'h', restoreOf: null, activationId, locator: null });
const ledger = (keys: readonly string[], pending = false) =>
  keys.map(item_key => ({ item_key, identity_hash: `id-${item_key}`, action: 'published', preimage: null, preimage_bytes: null, pending }));
const held = (holdId: string, context: string, proposal: string | null, inputPin: string | null = holdId) => ({ holdId, runId: null, inputPin, inputSize: 1,
  setHash: 'h', reason: 'no_proof', context, proposal, proposalBytes: 2 });

parityTest('listGenerationSourceIncarnations lists the source ids in id order', {
  methods: ['listGenerationSourceIncarnations'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'ab');
  await createSource(engine, backend, 'az');
  const rows = await engine.listGenerationSourceIncarnations(['ab', 'default', 'az', 'missing', 'ab']);
  expect(rows.map(row => row.id)).toEqual(['ab', 'az', 'default']);
  for (const row of rows) expect(row.incarnation).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(await engine.listGenerationSourceIncarnations([])).toEqual([]);
  return rows.map(row => row.id);
});

parityTest('listHeldGenerationInputRows lists the pinned held rows of one kind across sources in byte order, and currentHoldIds reads them in one call', {
  methods: ['transaction', 'recordHeldGenerationRow', 'listHeldGenerationInputRows', 'getConfig'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'ab');
  await createSource(engine, backend, 'az');
  const at = (sourceId: string, kind: string, ownerKey: string) => ({ sourceId, kind, ownerKey });
  // Heap order is neither byte order (`B` before `a`) nor en_US order (`a` before `B`); one row has no pin, one is another kind.
  const config = await readGenerationsConfig(engine);
  const rows: Array<[string, string, string, string, string | null]> = [
    ['az', 'hold_inputs', 'input:a', 'h-az-a', 'pin-az-a'],
    ['default', 'hold_inputs', 'input:b', 'h-default-b', 'pin-default-b'],
    ['ab', 'hold_inputs', 'input:b', 'h-ab-b', 'pin-ab-b'],
    ['ab', 'hold_inputs', 'input:B', 'h-ab-upper', 'pin-ab-upper'],
    ['ab', 'hold_inputs', 'input:unpinned', 'h-ab-none', null],
    ['ab', 'hold_other_kind', 'input:a', 'h-ab-other', 'pin-ab-other'],
  ];
  for (const [sourceId, kind, ownerKey, holdId, pin] of rows) {
    await engine.transaction(tx => tx.recordHeldGenerationRow(at(sourceId, kind, ownerKey), held(holdId, '{"partial":false}', '[{"key":"x"}]', pin)));
  }
  // A hold recorded the way a producer does, so its id matches its input and the current policy.
  const realKey = at('ab', 'hold_inputs', 'input:real');
  const real = await engine.transaction(tx => recordHeld(tx, realKey, config, { key: realKey, items: [], input: { pin: 'pin-real', size: 1 } } as never, 'set-real', 'no_proof', {}));
  const listed = await engine.listHeldGenerationInputRows('hold_inputs');
  const none = await engine.listHeldGenerationInputRows('hold_missing');
  // `currentHoldIds` keeps the holds whose id still matches the input and the current policy: only the producer-recorded one does.
  const current = await currentHoldIds(engine, 'hold_inputs');
  const answers = { listed, none, current };
  expect(listed.map(row => `${row.source_id} ${row.owner_key} ${row.hold_id} ${row.input_pin}`)).toEqual([
    'ab input:B h-ab-upper pin-ab-upper', 'ab input:b h-ab-b pin-ab-b', 'ab input:real ' + (real as { holdId: string }).holdId + ' pin-real', 'az input:a h-az-a pin-az-a', 'default input:b h-default-b pin-default-b']);
  expect(listed[0]).toEqual({ source_id: 'ab', owner_key: 'input:B', input_pin: 'pin-ab-upper', hold_id: 'h-ab-upper', item_set_hash: 'h', held_reason: 'no_proof' });
  expect(none).toEqual([]);
  expect(current).toEqual([(real as { holdId: string }).holdId]);
  return answers;
});

parityTest('the publish walk: replay, activation, held rows of one input, attempt counter and valve', {
  methods: ['transaction', 'liveGenerationForOperation', 'activateGenerationRows', 'readLiveGenerationRow', 'recordHeldGenerationRow',
    'heldGenerationRowsForInput', 'readHeldGenerationContext', 'countGenerationAttempt', 'clearGenerationAttempts', 'readGenerationValve',
    'bumpGenerationValve'],
}, async (engine) => {
  const key = { sourceId: 'default', kind: 'publish_walk', ownerKey: 'input:walk' };
  const replayBefore = await engine.liveGenerationForOperation('walk-1');
  const first = await engine.transaction(tx => tx.activateGenerationRows(key, null, activation(1, 'walk-1', '{"complete":true}'), ledger(KEYS)));
  const replayAfter = await engine.liveGenerationForOperation('walk-1');
  const live1 = await engine.readLiveGenerationRow(key);
  // A held row of one input, then the same hold counts an attempt and a different hold replaces it.
  await engine.transaction(tx => tx.recordHeldGenerationRow(key, held('hold-1', '{"partial":false}', '[{"key":"x"}]', 'pin-1')));
  const heldRows = await engine.heldGenerationRowsForInput(key, 'pin-1');
  const heldOther = await engine.heldGenerationRowsForInput(key, 'pin-other');
  const context = await engine.readHeldGenerationContext(key, 'hold-1');
  const contextMissing = await engine.readHeldGenerationContext(key, 'hold-missing');
  const attempts = [] as Array<{ attempts: number; codes: string[] }>;
  for (const code of ['E1', 'E2', 'E3']) attempts.push(await engine.transaction(tx => tx.countGenerationAttempt(key, 'hold-1', code)));
  await engine.transaction(tx => tx.clearGenerationAttempts('hold-1'));
  const afterClear = await engine.transaction(tx => tx.countGenerationAttempt(key, 'hold-1', 'E4'));
  // An activation answers the held row and the attempt counters.
  const second = await engine.transaction(tx => tx.activateGenerationRows(key, first, activation(2, 'walk-2', '{}'), ledger(['a-z', 'b'])));
  const afterActivate = {
    held: await engine.heldGenerationRowsForInput(key, 'pin-1'),
    counter: await engine.transaction(tx => tx.countGenerationAttempt(key, 'hold-1', 'E5')),
    live: (await engine.readLiveGenerationRow(key))!,
  };
  const valve = {
    empty: await engine.readGenerationValve(key, 'run:r1'),
    other: await engine.readGenerationValve({ ...key, kind: 'publish_other' }, 'run:r1'),
  };
  await engine.transaction(tx => tx.bumpGenerationValve(key, 'run:r1', 2));
  await engine.transaction(tx => tx.bumpGenerationValve(key, 'run:r1', 3));
  await engine.transaction(tx => tx.bumpGenerationValve(key, 'run:r2', 1));
  const bumped = { r1: await engine.readGenerationValve(key, 'run:r1'), r2: await engine.readGenerationValve(key, 'run:r2') };
  const answers = {
    replayBefore, replayAfter, firstIsNumber: typeof first === 'number', secondAfterFirst: second > first,
    live1: { generation: live1!.generation, items: live1!.items, input: [live1!.input_pin, live1!.input_size] },
    heldRows, heldOther, context, contextMissing, attempts, afterClear,
    afterActivate: { held: afterActivate.held, counter: afterActivate.counter, generation: afterActivate.live.generation, items: afterActivate.live.items },
    valve, bumped,
  };
  expect(answers).toEqual({
    replayBefore: null, replayAfter: 1, firstIsNumber: true, secondAfterFirst: true,
    live1: { generation: 1, items: BYTE_ORDER.map(item_key => ({ item_key, identity_hash: `id-${item_key}` })), input: ['p', 1] },
    heldRows: [{ hold_id: 'hold-1', item_set_hash: 'h', held_reason: 'no_proof' }], heldOther: [],
    context: { held_context: { partial: false } }, contextMissing: null,
    attempts: [{ attempts: 1, codes: ['E1'] }, { attempts: 2, codes: ['E1', 'E2'] }, { attempts: 3, codes: ['E1', 'E2', 'E3'] }],
    afterClear: { attempts: 1, codes: ['E4'] },
    afterActivate: { held: [], counter: { attempts: 1, codes: ['E5'] }, generation: 2, items: [{ item_key: 'a-z', identity_hash: 'id-a-z' }, { item_key: 'b', identity_hash: 'id-b' }] },
    valve: { empty: { retired: null, owned: 2 }, other: { retired: null, owned: 0 } },
    bumped: { r1: { retired: 5, owned: 2 }, r2: { retired: 1, owned: 2 } },
  });
  return answers;
});

parityTest('the managed activation records, flips, gates and settles a member, and the lists order by the engine text order', {
  methods: ['transaction', 'putPage', 'activateGenerationRows', 'recordGenerationActivation', 'markGenerationActivated',
    'readGenerationActivationState', 'settleGenerationMember', 'listPendingGenerationMembers', 'listGenerationOrphanCandidates'],
}, async (engine) => {
  const key = { sourceId: 'default', kind: 'managed_walk', ownerKey: 'input:managed' };
  const activationId = '00000000-0000-8000-a000-0000000000a1';
  await engine.transaction(tx => tx.recordGenerationActivation(key, { activationId, expectedGeneration: 0, inputPin: 'p', setHash: 'h',
    members: [{ slug: 'notes/m1', action: 'overwrite', identity: 'id-m1', before: null }, { slug: 'notes/m2', action: 'retire', identity: 'id-m2', before: 'was' }] }));
  // Recording the same id twice keeps the first row.
  await engine.transaction(tx => tx.recordGenerationActivation(key, { activationId, expectedGeneration: 9, inputPin: 'q', setHash: 'other', members: [] }));
  const pendingState = await engine.readGenerationActivationState(activationId, 'notes/m1', 'default');
  const unknownState = await engine.readGenerationActivationState('00000000-0000-8000-a000-0000000000ff', 'notes/m1', 'default');
  const wrongSource = await engine.readGenerationActivationState(activationId, 'notes/m1', 'elsewhere');
  const generationId = await engine.transaction(tx => tx.activateGenerationRows(key, null,
    activation(1, 'managed-1', '{"managed":true}', activationId), [
      { item_key: 'notes/m1', identity_hash: 'id-m1', action: 'published', preimage: null, preimage_bytes: null, pending: true },
      { item_key: 'notes/m2', identity_hash: 'id-m2', action: 'retired', preimage: null, preimage_bytes: null, pending: true },
      { item_key: 'notes/done', identity_hash: 'id-done', action: 'published', preimage: null, preimage_bytes: null, pending: false },
    ]));
  await engine.transaction(tx => tx.markGenerationActivated(activationId, generationId));
  const states = {
    pending: pendingState, unknown: unknownState, wrongSource,
    m1: await engine.readGenerationActivationState(activationId, 'notes/m1', 'default'),
    done: await engine.readGenerationActivationState(activationId, 'notes/done', 'default'),
    noItem: await engine.readGenerationActivationState(activationId, 'notes/none', 'default'),
  };
  const pendingBefore = (await engine.listPendingGenerationMembers(['default'], 'managed_walk')).map(row => `${row.slug} ${row.item_action} ${row.activation_id}`);
  const allKinds = (await engine.listPendingGenerationMembers(['default'], null)).map(row => row.slug);
  const noSource = await engine.listPendingGenerationMembers([], 'managed_walk');
  await engine.transaction(tx => tx.settleGenerationMember(activationId, 'notes/m1'));
  const settled = await engine.readGenerationActivationState(activationId, 'notes/m1', 'default');
  const pendingAfter = (await engine.listPendingGenerationMembers(['default'], 'managed_walk')).map(row => row.slug);
  // The orphan candidates: a pending activation whose `create` member page exists and no live generation owns.
  for (const slug of PLAIN_KEYS) await engine.putPage(`notes/${slug}`, { type: 'note', title: slug, compiled_truth: `${slug} body` });
  const record = (ownerKey: string, id: string) => engine.transaction(tx => tx.recordGenerationActivation(
    { sourceId: 'default', kind: 'orphan_walk', ownerKey },
    { activationId: id, expectedGeneration: 0, inputPin: 'p', setHash: 'h', members: PLAIN_KEYS.map(k => ({ slug: `notes/${k}`, action: 'create', identity: `id-${k}`, before: null })) }));
  await record('input:ab', '00000000-0000-8000-a000-0000000000b1');
  await record('input:az', '00000000-0000-8000-a000-0000000000a2');
  const orphans = (await engine.listGenerationOrphanCandidates(['default'], 'orphan_walk')).map(row => `${row.owner_key} ${row.slug} ${row.activation_id.slice(-2)}`);
  const orphanOtherKind = await engine.listGenerationOrphanCandidates(['default'], 'managed_walk');
  const answers = { states, pendingBefore, allKinds, noSource, settled, pendingAfter, orphans, orphanOtherKind };
  expect(states.pending).toEqual({ state: 'pending', generation_state: null, pending: null });
  expect(states.unknown).toBeNull();
  expect(states.wrongSource).toBeNull();
  expect(states.m1).toEqual({ state: 'activated', generation_state: 'live', pending: true });
  expect(states.done).toEqual({ state: 'activated', generation_state: 'live', pending: false });
  expect(states.noItem).toEqual({ state: 'activated', generation_state: 'live', pending: null });
  expect(pendingBefore).toEqual([`notes/m1 published ${activationId}`, `notes/m2 retired ${activationId}`]);
  expect(settled).toEqual({ state: 'activated', generation_state: 'live', pending: false });
  expect(pendingAfter).toEqual(['notes/m2']);
  expect(orphans).toEqual([...PLAIN_ORDER.map(k => `input:ab notes/${k} b1`), ...PLAIN_ORDER.map(k => `input:az notes/${k} a2`)]);
  expect(orphanOtherKind).toEqual([]);
  return answers;
});

parityTest('an activation id that is not a uuid refuses on every engine, before anything is written', {
  methods: ['transaction', 'putPage', 'recordGenerationActivation', 'listGenerationOrphanCandidates'],
}, async (engine) => {
  await engine.putPage('notes/u', { type: 'note', title: 'U', compiled_truth: 'u body' });
  const record = (activationId: string) => outcome(() => engine.transaction(tx => tx.recordGenerationActivation(
    { sourceId: 'default', kind: 'uuid_parity', ownerKey: 'input:u' },
    { activationId, expectedGeneration: 0, inputPin: 'p', setHash: 'h', members: [{ slug: 'notes/u', action: 'create', identity: 'id-u', before: null }] })),
  /activation id must be a uuid[^:]*: "[^"]*"/);
  const recorded = { bad: await record('not-a-uuid'), braces: await record('{00000000-0000-8000-a000-0000000000c1}'),
    upper: await record('00000000-0000-8000-A000-0000000000C2') };
  const orphans = (await engine.listGenerationOrphanCandidates(['default'], 'uuid_parity')).map(row => row.activation_id);
  const refused = 'activation id must be a uuid (8-4-4-4-12 hex digits): ';
  const answers = { recorded, orphans };
  expect(answers).toEqual({ recorded: { bad: `${refused}"not-a-uuid"`, braces: `${refused}"{00000000-0000-8000-a000-0000000000c1}"`, upper: undefined },
    orphans: ['00000000-0000-8000-A000-0000000000C2'] });
  return answers;
});

parityTest('a generation JSON number past the double range refuses on every engine, before anything is written', {
  methods: ['transaction', 'recordHeldGenerationRow', 'activateGenerationRows', 'listHeldGenerationRows', 'readHeldGenerationContext', 'readLiveGenerationRow'],
}, async (engine) => {
  const key = (kind: string, ownerKey: string) => ({ sourceId: 'default', kind, ownerKey });
  const refused = /[^:]*: a JSON number in [a-z_]+ is past the double range/;
  const hold = (kind: string, context: string, proposal: string | null) =>
    outcome(() => engine.transaction(tx => tx.recordHeldGenerationRow(key(kind, 'input:h'), held(`h-${kind}`, context, proposal))), refused);
  const written = {
    context: await hold('huge_context', '{"n":1e400}', null),
    proposal: await hold('huge_proposal', '{}', '[1, -1e400]'),
    completeness: await outcome(() => engine.transaction(tx =>
      tx.activateGenerationRows(key('huge_completeness', 'page:notes/h'), null, activation(1, 'huge-op', '{"fence":1e309}'), [])), refused),
    largest: await hold('largest_context', '{"n":1.7976931348623157e308,"tiny":1e-400}', null),
  };
  const kept = {
    held: await Promise.all(['huge_context', 'huge_proposal'].map(async kind => (await engine.listHeldGenerationRows(['default'], kind, {})).length)),
    live: await engine.readLiveGenerationRow(key('huge_completeness', 'page:notes/h')),
    largest: await engine.readHeldGenerationContext(key('largest_context', 'input:h'), 'h-largest_context'),
  };
  const answers = { written, kept };
  expect(answers).toEqual({
    written: { context: 'recordHeldGenerationRow: a JSON number in held_context is past the double range',
      proposal: 'recordHeldGenerationRow: a JSON number in proposal is past the double range',
      completeness: 'activateGenerationRows: a JSON number in completeness is past the double range', largest: undefined },
    kept: { held: [0, 0], live: null, largest: { held_context: { n: 1.7976931348623157e308, tiny: 0 } } },
  });
  return answers;
});

parityTest('the text scrub reads jsonb numbers as Postgres keeps them and a JSON null column is a value', {
  methods: ['transaction', 'activateGenerationRows', 'recordHeldGenerationRow', 'scrubGenerationTextRows', 'readHeldGenerationContext'],
}, async (engine) => {
  const key = (ownerKey: string, kind = 'number_parity') => ({ sourceId: 'default', kind, ownerKey });
  await engine.transaction(tx => tx.recordHeldGenerationRow(key('input:scale'), held('h-scale', '{"n":1.0}', null)));
  await engine.transaction(tx => tx.recordHeldGenerationRow(key('input:proposal'), held('h-proposal', '{}', '[{"key":"x","n":1.50}]')));
  await engine.transaction(tx => tx.recordHeldGenerationRow(key('input:big'), held('h-big', '{"n":123456789012345678901234567890}', null)));
  await engine.transaction(tx => tx.recordHeldGenerationRow(key('input:exp'), held('h-exp', '{"n":1.0e2,"m":-0.0}', null)));
  await engine.transaction(tx => tx.activateGenerationRows(key('page:notes/f'), null, activation(1, 'number-fence', '{"fence":{"n":100e-2}}'), []));
  const scrub = (needle: string) => engine.transaction(tx => tx.scrubGenerationTextRows('default', [needle]));
  const answers: Record<string, unknown> = { context: await engine.readHeldGenerationContext(key('input:scale'), 'h-scale') };
  for (const needle of ['"n": 1.0}', '1.50', '67890123456789012345678', '1.0e2', '"m": 0.0', '"n": 100', '1.00}']) answers[needle] = await scrub(needle);
  const one = { derived_generation_items: 0, derived_generations: 1 };
  const none = { derived_generation_items: 0, derived_generations: 0 };
  expect(answers).toEqual({ context: { held_context: { n: 1 } }, '"n": 1.0}': one, '1.50': one, '67890123456789012345678': one, '1.0e2': none,
    '"m": 0.0': one, '"n": 100': none, '1.00}': one });
  // A JSON null held context and proposal is a stored value that a needle `null` scrubs once.
  await engine.transaction(tx => tx.recordHeldGenerationRow(key('input:n', 'null_parity'), held('h-null', 'null', 'null')));
  const nullScrub = { first: await scrub('null'), again: await scrub('null'), context: await engine.readHeldGenerationContext(key('input:n', 'null_parity'), 'h-null') };
  expect(nullScrub).toEqual({ first: one, again: none, context: { held_context: null } });
  return { answers, nullScrub };
});

parityTest('the page scrub nulls the preimages and proposals of one page and deletes its held fence rows', {
  methods: ['transaction', 'activateGenerationRows', 'recordHeldGenerationRow', 'scrubGenerationPageRows', 'readLiveGenerationRow', 'listHeldGenerationRows'],
}, async (engine) => {
  const owner = (slug: string) => `page:${slug}`;
  const preimage = (slug: string) => ({ item_key: slug, identity_hash: `id-${slug}`, action: 'published', preimage: { body: `${slug} before` }, preimage_bytes: 20, pending: false });
  await engine.transaction(tx => tx.activateGenerationRows({ sourceId: 'default', kind: 'fact_fence', ownerKey: owner('notes/s1') }, null,
    activation(1, 'scrub-1', '{"fence":{"rows":1}}'), [preimage('notes/s1')]));
  await engine.transaction(tx => tx.activateGenerationRows({ sourceId: 'default', kind: 'fact_fence', ownerKey: owner('notes/s2') }, null,
    activation(1, 'scrub-2', '{"fence":{"rows":2}}'), [preimage('notes/s2')]));
  // Held fence rows of the page (deleted), a held proposal that names the page by owner key suffix and one that names it as an item (nulled).
  await engine.transaction(tx => tx.recordHeldGenerationRow({ sourceId: 'default', kind: 'fact_fence', ownerKey: owner('notes/s1') }, held('h-fence', '{}', '[]')));
  await engine.transaction(tx => tx.recordHeldGenerationRow({ sourceId: 'default', kind: 'take_fence', ownerKey: owner('notes/s2') }, held('h-take', '{}', '[]')));
  await engine.transaction(tx => tx.recordHeldGenerationRow({ sourceId: 'default', kind: 'atom', ownerKey: 'input:notes/s1' }, held('h-suffix', '{}', '[{"key":"other"}]')));
  await engine.transaction(tx => tx.recordHeldGenerationRow({ sourceId: 'default', kind: 'atom', ownerKey: 'input:other' }, held('h-item', '{}', '[{"key":"notes/s1","content":"c"}]')));
  const counts = await engine.transaction(tx => tx.scrubGenerationPageRows('default', ['fact_fence', 'take_fence'], 'notes/s1'));
  const again = await engine.transaction(tx => tx.scrubGenerationPageRows('default', ['fact_fence', 'take_fence'], 'notes/s1'));
  const elsewhere = await engine.transaction(tx => tx.scrubGenerationPageRows('elsewhere', ['fact_fence', 'take_fence'], 'notes/s2'));
  const left = {
    fenceHeld: (await engine.listHeldGenerationRows(['default'], 'fact_fence', {})).length,
    takeHeld: (await engine.listHeldGenerationRows(['default'], 'take_fence', {})).length,
    atomHeld: (await engine.listHeldGenerationRows(['default'], 'atom', {})).map(row => `${row.owner_key} ${row.items}`),
    s1: (await engine.readLiveGenerationRow({ sourceId: 'default', kind: 'fact_fence', ownerKey: owner('notes/s1') }))!.items.length,
  };
  const answers = { counts, again, elsewhere, left };
  expect(counts).toEqual({ derived_generation_items: 1, derived_generations: 4 });
  expect(again).toEqual({ derived_generation_items: 0, derived_generations: 0 });
  expect(elsewhere).toEqual({ derived_generation_items: 0, derived_generations: 0 });
  expect(left).toEqual({ fenceHeld: 0, takeHeld: 1, atomHeld: ['input:notes/s1 null', 'input:other null'], s1: 1 });
  return answers;
});

// The Rust arm must serve every case above: a typed refusal here is the regression (a member left on a raw statement).
test('the Rust arm compares every generation ledger case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/generation-ledger-members.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 8, refused: 0, diverged: 0 });
});
