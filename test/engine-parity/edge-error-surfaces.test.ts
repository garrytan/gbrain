/**
 * BrainEngine parity: what a refusal of odd input looks like where a person or an agent reads it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the three engine refusals that edge-inputs.test.ts pins (an empty body written over a stored page, a slug
 *    with a next-line character, a NaN fact confidence) reach `gbrain --json` (renderCliError) and an MCP tool result
 *    (errorResult, which is toAgentError then toolErrorResult) as the very same envelope on every engine arm. The Rust
 *    store also attaches a typed code to the first two (`empty_overwrite`, `invalid_slug`; rust/README.md "Error codes");
 *    that code lives on the engine member only and must never show in either envelope. The user-facing refusal of the
 *    first two is an OperationError (`invalid_params`) raised before the engine, on every engine that serves the
 *    operation.
 *  - Regression: the Rust adapter lets its typed code, a different message or a different class reach a surface (an
 *    envelope with another `code`, `message`, `suggestion` or `detail`), or an operation reaches the engine's own
 *    refusal where it should have refused first.
 *  - Why existing coverage misses it: edge-inputs.test.ts compares the thrown error's class, code and message, not the
 *    document a command or tool call writes from it, and no case drives put_page with these inputs on three engines.
 *  - Seam: none. Real engines; the envelopes are rendered by the production functions.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { OperationError, operationsByName } from '../../src/core/operations.ts';
import { renderCliError } from '../../src/core/agent-output.ts';
import { errorResult } from '../../src/mcp/dispatch.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const NEL = String.fromCharCode(0x85);
const GRINNING_FACE = String.fromCodePoint(0x1f600);

/** The error `run` throws. A case that does not refuse fails here, so a refusal that stopped happening cannot pass. */
async function thrown(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (e) {
    if (e instanceof Error) return e;
    throw e;
  }
  throw new Error('expected a refusal, but the call succeeded');
}

/** The two documents an error becomes: `gbrain --json` stdout (renderCliError) and the MCP tool result (errorResult), as the bytes written. */
function surfaces(e: unknown, op: string) {
  return {
    cliJson: renderCliError(e, { json: true, command: op, tty: false }).stdout,
    mcp: JSON.stringify(errorResult(e, { remote: false }, { op, mutating: op === 'put_page' })),
  };
}

/** One request id for the operation cases, so the envelopes that name it are comparable. */
const REQUEST_ID = '0b3c1f7e-5d0a-4c1e-9a55-2f4d6a8b1c01';
/** A write receipt carries the times it was created and updated; they are the one thing that cannot match between two runs. */
const withoutTimes = (text: string | undefined) => text?.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>');

const stored = { type: 'note', title: 'Kept', compiled_truth: `kept body ${GRINNING_FACE}`, timeline: '' } as const;

describe('engine parity: error surfaces of edge-input refusals', () => {
  parityTest(
    'an empty body over a stored page: the engine refusal renders as the same CLI --json and MCP envelopes',
    { methods: ['putPage'] },
    async (engine) => {
      await engine.putPage('notes/surface-empty', stored);
      const e = await thrown(() => engine.putPage('notes/surface-empty', { ...stored, compiled_truth: '' }));
      return surfaces(e, 'put_page');
    },
  );

  parityTest(
    'a slug with a next-line character: the engine refusal renders as the same CLI --json and MCP envelopes',
    { methods: ['putPage'] },
    async (engine) => {
      const e = await thrown(() => engine.putPage(`notes/surface${NEL}x`, { ...stored, compiled_truth: 'body' }));
      return surfaces(e, 'put_page');
    },
  );

  parityTest(
    'a NaN fact confidence: the database error renders as the same CLI --json and MCP envelopes',
    { methods: ['putPage', 'insertFact'] },
    async (engine) => {
      await engine.putPage('people/surface-nan', { type: 'person', title: 'Nan', compiled_truth: 'x', timeline: '' });
      const e = await thrown(() => engine.insertFact({ fact: 'confidence NaN', source: 'parity', entity_slug: 'people/surface-nan', confidence: NaN }, { source_id: 'default' }));
      // `insert_fact` is only the label the two renderers print: no registered operation takes this input, so this case
      // compares how each arm's engine error renders, not an operation's own envelope.
      return surfaces(e, 'insert_fact');
    },
  );

  /**
   * The user-facing path: the put_page operation, called as a local caller. Both refusals are the operation's own
   * OperationError (`invalid_params`), raised before the engine's putPage, so the engine's typed codes cannot reach it.
   * The operation needs `raw_sql`, which the Rust engine does not serve yet: there the case stops on the typed
   * `engine_capability_missing` refusal (counted as refused), and the SQL arms prove the user-facing contract.
   */
  const putPageOp = (engine: BrainEngine, params: Record<string, unknown>) =>
    operationsByName.put_page!.handler(
      { engine, sourceId: 'default', remote: false, dryRun: false, config: { engine: engine.kind, embedding_disabled: true }, logger: console } as never,
      { ...params, request_id: REQUEST_ID },
    );

  async function userFacingRefusal(engine: BrainEngine, params: Record<string, unknown>) {
    const e = await thrown(() => putPageOp(engine, params));
    if ((e as { code?: unknown }).code === 'engine_capability_missing') throw e;
    expect(e).toBeInstanceOf(OperationError);
    const { cliJson, mcp } = surfaces(e, 'put_page');
    return { code: (e as OperationError).code, message: e.message, cliJson: withoutTimes(cliJson), mcp: withoutTimes(mcp) };
  }

  parityTest(
    'put_page with an empty body over a stored page is refused by the operation (invalid_params) before the engine',
    { methods: ['putPage', 'readPageSnapshot', 'getPage'], requires: 'raw_sql' },
    async (engine) => {
      await engine.putPage('notes/surface-op-empty', stored);
      const snap = await engine.readPageSnapshot('notes/surface-op-empty', { sourceId: 'default' });
      const refused = await userFacingRefusal(engine, { slug: 'notes/surface-op-empty', content: '---\ntype: note\ntitle: Kept\n---\n', expected_revision: snap!.revision });
      expect(refused.code).toBe('invalid_params');
      expect(refused.message).toContain('Refusing to overwrite existing non-empty page');
      const after = await engine.getPage('notes/surface-op-empty');
      return { refused, body: after?.compiled_truth };
    },
  );

  parityTest(
    'put_page with a next-line character in the slug is refused by the operation (invalid_params) before the engine',
    { methods: ['putPage', 'getPage'], requires: 'raw_sql' },
    async (engine) => {
      await engine.putPage('notes/surface-op-ok', stored);
      const refused = await userFacingRefusal(engine, { slug: `notes/surface${NEL}x`, content: '---\ntype: note\ntitle: Kept\n---\nbody\n' });
      expect(refused.code).toBe('invalid_params');
      return { refused, other: (await engine.getPage('notes/surface-op-ok'))?.title };
    },
  );

  // The Rust arm compares the three engine-error cases and stops on the typed refusal of the two operation cases.
  test('the Rust arm compares the three engine-error cases and stops on the capability refusal of the two operation cases', () => {
    if (!rustArmRequested()) return;
    expect(rustArmTally('test/engine-parity/edge-error-surfaces.test.ts')).toEqual({ compared: 3, refused: 2, diverged: 0 });
  });
});
