/**
 * BrainEngine parity: the text-mention byte cap does not tell a remote caller that a page it cannot read exists (slice g3, review
 * pass 11 follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote world-only caller that reads 15 readable pages of 1 MiB titles
 *    plus one guessed slug gets the same answer (15 rows) whether the guessed slug holds no page or a private page of 2 MiB: a page
 *    the caller may not read adds no bytes to the cap, so it cannot flip the read into `probe_too_large`. A local read that names the
 *    same slugs still counts every page.
 *  - Regression: both stores counted every matched page toward the 16 MiB cap before the privacy filter ran, so the private page
 *    pushed the total past the cap and the caller saw a refusal, which told it the page existed.
 *  - Why existing coverage misses it: text-mention-pages-bounded.test.ts reads pages that are all readable.
 *  - Seam: none. Pages are written with putPage; the read is the engine's, under a remote world-only caller with the member claim a
 *    remote operation sends.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withMemberClaim } from '../../src/core/member-claim.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: 'Short.', timeline: '', frontmatter });

const CLAIM = { clientId: 'text-mention-oracle-client', sourceId: 'default', allowedSources: null };
const worldOnly = <T>(fn: () => Promise<T>) =>
  withRemoteCaller(true, () => withCallerAccess({ identity: [], audience: null, audienceIdentities: [] }, () => withMemberClaim(CLAIM, fn)));

parityTest('a private page the caller guessed counts nothing toward the text-mention cap, so the read answers as it does for an absent slug', {
  methods: ['putPage', 'readTextMentionPages'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const readable = Array.from({ length: 15 }, (_, n) => `notes/tmo-open-${String(n).padStart(2, '0')}`);
  for (const slug of readable) await engine.putPage(slug, page('o'.repeat(1024 * 1024)));
  const guess = 'notes/tmo-guess';
  const outcome = (read: () => Promise<unknown[]>) => read().then(rows => ({ rows: rows.length }), (error: unknown) => ({ error: String((error as { code?: unknown } | null)?.code) }));
  const remote = () => worldOnly(() => engine.readTextMentionPages(['default'], [...readable, guess], { excludePrivate: true }));
  const absent = await outcome(remote);
  await engine.putPage(guess, page('p'.repeat(2 * 1024 * 1024), { visibility: 'private' }));
  const hidden = await outcome(remote);
  expect({ absent, hidden }).toEqual({ absent: { rows: 15 }, hidden: { rows: 15 } });
  // A local read of the same slugs counts the private page: the bound is on what the caller may read, not on the store.
  const local = await outcome(() => engine.readTextMentionPages(['default'], [...readable, guess]));
  expect(local).toEqual({ error: 'probe_too_large' });
  return { absent, hidden, local };
});
