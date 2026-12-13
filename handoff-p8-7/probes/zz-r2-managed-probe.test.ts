// SCRATCH PROBE (not committed): does the R2 Rust failure need a managed brain? Same writes, managed vs not.
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, type ParityBackend } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const RESERVED = '$serde_json::private::RawValue';
const outcome = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? 'ok' : { code: out.code, message: out.message };
};
const NOTE = (title: string, frontmatter: Record<string, unknown>) => ({ type: 'note' as const, title, compiled_truth: 'body', timeline: '', frontmatter });
const inScope = (engine: BrainEngine, write: (tx: BrainEngine) => Promise<unknown>) => outcome(() => engine.transaction(async (tx) => {
  await tx.applyTransactionSettings(['gbrain.write_sources'], ['["default"]']);
  await write(tx);
}));
async function enableManaged(engine: BrainEngine, backend: ParityBackend) {
  if (backend === 'rust') {
    const rust = engine as unknown as RustEngine;
    Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
  } else await engine.executeRaw('INSERT INTO git_canonical_brain(singleton, strict_sources) VALUES (1, 0) ON CONFLICT (singleton) DO NOTHING');
  await (await engine.writerReleaseStore()).setBrainEnabled(true);
}
const SHAPES: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['first', { [RESERVED]: { inner: 1 } }],
  ['nested', { data: { [RESERVED]: { inner: 1 } } }],
];
for (const managed of [false, true]) for (const [shape, fm] of SHAPES) {
  parityTest(`R2probe managed=${managed} ${shape}`, { methods: ['writerReleaseStore', 'transaction', 'applyTransactionSettings', 'putPage', 'getPage', 'addTag', 'getTags'] }, async (engine, backend) => {
    // Seed the tag page before managing, as the R2 test does.
    const seed = await outcome(() => engine.putPage('notes/p-tag', NOTE('tag', fm)));
    if (managed) await enableManaged(engine, backend);
    else await outcome(async () => { await engine.writerReleaseStore(); });
    // Proof the guard is live: a plain page written OUTSIDE any scope must be refused only when managed.
    const outOfScopePlain = await outcome(() => engine.putPage('notes/p-plain', NOTE('plain', { k: 1 })));
    const inScopePlain = await inScope(engine, (tx) => tx.putPage('notes/p-plain2', NOTE('plain2', { k: 1 })));
    const put = await inScope(engine, (tx) => tx.putPage('notes/p-put', NOTE('put', fm)));
    const putRead = await outcome(async () => { await engine.getPage('notes/p-put'); });
    const tag = await inScope(engine, (tx) => tx.addTag('notes/p-tag', 't'));
    const tags = await outcome(async () => { await engine.getTags('notes/p-tag'); });
    console.log(`R2P ${backend} managed=${managed} ${shape} ${JSON.stringify({ seed, outOfScopePlain, inScopePlain, put, putRead, tag, tags })}`);
    expect(true).toBe(true);
    return { done: true };
  });
}
