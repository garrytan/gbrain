/**
 * The shared-skill catalog's `source_status.owner_only` reads a source config's `owner_only` flag as Postgres reads
 * `COALESCE((config->>'owner_only')::boolean, false)`: boolean input accepts, case-insensitively and after trimming only
 * ASCII whitespace, t/tr/tru/true, f/fa/fal/fals/false, y/ye/yes, n/no, on, of/off, 1 and 0; any other text raises
 * `invalid input syntax for type boolean` (22P02), which the catalog read turns into `catalog_unavailable`. A JSON boolean,
 * a JSON null and a missing key are the plain controls.
 *
 * Every arm answers the same per input: the SQL engines run the SQL, and the Rust store has no raw SQL, so its typed read
 * applies the same input rules (a text that is not a boolean ends in the same refusal, never a quiet false).
 */
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { listSharedSkills } from '../../src/core/shared-skills/catalog.ts';
import { withEnv } from '../helpers/with-env.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const local = (engine: BrainEngine): OperationContext => ({ engine, config: { engine: engine.kind }, remote: false, dryRun: false,
  logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;

/** Fixture: the arm reset empties the singletons a brain gets at schema install; put them back (the Rust brain keeps its own). */
async function installSingletons(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  if (backend === 'rust') return;
  await engine.executeRaw('INSERT INTO trust_policy_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
  await engine.executeRaw('INSERT INTO shared_skill_state(singleton) VALUES(1) ON CONFLICT DO NOTHING');
}

/** [label, config]: the label is the case's name in the answer; `owner_only` is absent where the config says so. */
const MISSING = Symbol('missing');
const FLAGS: ReadonlyArray<readonly [string, unknown]> = [
  ['json true', true], ['json false', false], ['json null', null], ['missing', MISSING],
  ['t', 't'], ['tr', 'tr'], ['tru', 'tru'], ['true', 'true'], ['TRUE', 'TRUE'], ['True', 'True'], ['trux', 'trux'], ['truee', 'truee'],
  ['f', 'f'], ['fa', 'fa'], ['fal', 'fal'], ['fals', 'fals'], ['false', 'false'], ['FALSE', 'FALSE'], ['falsee', 'falsee'],
  ['y', 'y'], ['ye', 'ye'], ['yes', 'yes'], ['YES', 'YES'], ['yess', 'yess'],
  ['n', 'n'], ['no', 'no'], ['NO', 'NO'], ['noo', 'noo'],
  ['o', 'o'], ['on', 'on'], ['ON', 'ON'], ['of', 'of'], ['off', 'off'], ['OFF', 'OFF'], ['offf', 'offf'], ['onn', 'onn'],
  ['text 1', '1'], ['text 0', '0'], ['text 10', '10'], ['text 01', '01'], ['text 2', '2'],
  ['maybe', 'maybe'], ['empty', ''], ['space only', '   '],
  ['spaces around true', ' true '], ['tabs and newline around yes', '\tyes\n'], ['vertical tab and form feed around off', '\u000boff\u000c'], ['carriage return around 1', '\r1\r'],
  ['space inside', 't rue'], ['nbsp before true', '\u00a0true'], ['nbsp after true', 'true\u00a0'], ['ideographic space around on', '\u3000on\u3000'],
  ['zero width space in true', 'tr\u200bue'], ['kelvin sign', '\u212a'],
  ['number 1', 1], ['number 0', 0], ['number 2', 2], ['number -1', -1], ['object', {}], ['array', []], ['array of true', [true]],
];

/**
 * What Postgres answers for each case (`SELECT COALESCE((config->>'owner_only')::boolean, false)`, checked on a Postgres 17 database):
 * true, false, or `invalid input syntax for type boolean` (22P02), which the catalog read reports as catalog_unavailable.
 */
const PG_TRUE: readonly string[] = [
  'json true', 't', 'tr', 'tru', 'true', 'TRUE', 'True', 'y', 'ye', 'yes', 'YES', 'on', 'ON', 'text 1', 'spaces around true',
  'tabs and newline around yes', 'carriage return around 1', 'number 1',
];
const PG_FALSE: readonly string[] = [
  'json false', 'json null', 'missing', 'f', 'fa', 'fal', 'fals', 'false', 'FALSE', 'n', 'no', 'NO', 'of', 'off', 'OFF', 'text 0',
  'vertical tab and form feed around off', 'number 0',
];
const PG_REFUSED: readonly string[] = [
  'trux', 'truee', 'falsee', 'yess', 'noo', 'o', 'offf', 'onn', 'text 10', 'text 01', 'text 2', 'maybe', 'empty', 'space only', 'space inside',
  'nbsp before true', 'nbsp after true', 'ideographic space around on', 'zero width space in true', 'kelvin sign', 'number 2', 'number -1', 'object',
  'array', 'array of true',
];

parityTest('the catalog reads a source config\'s owner_only flag as Postgres boolean input does, and refuses what Postgres refuses', {
  methods: ['readSourceMembership', 'readSourceIncarnation', 'readSharedSkillPolicyRow'], timeout: 240_000,
}, async (engine, backend) => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-owner-only-flag-'));
  try {
    return await withEnv({ GBRAIN_HOME: home }, async () => {
      await installSingletons(engine, backend);
      const out: Record<string, unknown> = {};
      let n = 0;
      for (const [label, flag] of FLAGS) {
        const id = `flag-${++n}`;
        await createSource(engine, backend, id, flag === MISSING ? { kind: 'shared_skills' } : { kind: 'shared_skills', owner_only: flag });
        try {
          const list = await listSharedSkills(local(engine), { source_id: id });
          out[label] = { owner_only: list.source_status?.owner_only ?? null };
        } catch (e) { out[label] = { code: (e as { code?: string }).code ?? 'error' }; }
      }
      const expected: Record<string, unknown> = {};
      for (const label of PG_TRUE) expected[label] = { owner_only: true };
      for (const label of PG_FALSE) expected[label] = { owner_only: false };
      for (const label of PG_REFUSED) expected[label] = { code: 'catalog_unavailable' };
      expect(Object.keys(expected).sort()).toEqual(FLAGS.map(([label]) => label).sort());
      expect(out).toEqual(expected);
      return out;
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
