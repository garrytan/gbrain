/**
 * BrainEngine parity — what a member's remote extract_entities stores, read again at the write.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract (F2): the text a remote extract_entities stores (the excerpt around each name, in a new stub's body and in
 *    the timeline entry an existing page takes) passes the brain's secrets.on_write screen as put_page's text does:
 *    under block the call is refused with secret_in_write and nothing is written; under redact the stored text holds
 *    the `<REDACTED:pattern>` token and never the value.
 *  - Regression: on a repo-less brain the stub and the timeline entry were written straight from the caller's text,
 *    so a credential in the excerpt reached the page (and, with embeddings on, the embedding provider).
 *  - Why existing coverage misses it: test/secrets-on-write.test.ts covers put_page and the page tools; the managed
 *    extract_entities path screens through submitPageMutations, so only the repo-less path skipped the screen.
 *  - Seam: none. A member's token through mintLegacyToken and bindCredential, the real bearer check and
 *    dispatchToolCall; the policy is the file-plane config a fresh GBRAIN_HOME holds.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, resetArm, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';

const { arms } = parityArms(testBackends());
const SRC = 'work';
const TOKEN = 'ghp_' + 'Zx8Kq2Lm4Np6Rs8Tu0Vw2Xy4Za6Bc8De0Fg2';
const TEXT = `Lunch with Kim Example, key ${TOKEN} shared.`;
const STUB = 'people/kim-example';

let home: string;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-member-rechecks-')); });
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

/** Runs `fn` with secrets.on_write set to `mode` in a fresh file-plane config. */
async function withOnWrite<T>(mode: 'block' | 'redact', fn: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(home, 'case-'));
  mkdirSync(join(dir, '.gbrain'), { recursive: true });
  writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: mode } }));
  return await withEnv({ GBRAIN_HOME: dir }, fn);
}

async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, SRC);
  await addMember(engine, 'bob-example');
  await engine.putPage('notes/lunch', { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
}

/** extract_entities by `member`'s bound token: 'written' with the reply text, or the error code it was refused with. */
async function extract(engine: BrainEngine, member: string, text: string, sourceSlug = 'notes/lunch'): Promise<{ outcome: string; reply: string }> {
  const minted = await mintLegacyToken(engine, { name: `k-${member}-extract-${Math.random().toString(36).slice(2)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
  return dispatchToolCall(engine, 'extract_entities', { text, source_slug: sourceSlug }, { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] })
    .then(out => {
      const reply = out.content.map(c => c.text).join('');
      return { outcome: out.isError ? String((JSON.parse(reply) as { code?: unknown }).code) : 'written', reply };
    }, (e: { code?: string; message?: string }) => ({ outcome: String(e.code), reply: String(e.message) }));
}

/** Every text the call could have stored at `slug`: body, timeline column and timeline rows. */
async function storedText(engine: BrainEngine, slug: string): Promise<string | null> {
  const page = await engine.getPage(slug, { sourceId: SRC });
  if (!page) return null;
  const rows = await engine.getTimeline(slug, { limit: 100, sourceId: SRC } as never);
  return [page.compiled_truth, page.timeline ?? '', ...rows.map(r => r.summary)].join('\n');
}

describe('engine parity: F2, the excerpt a member\'s extract_entities stores passes secrets.on_write', () => {
  test('under block a member\'s extract_entities whose excerpt holds a credential is refused with secret_in_write and writes nothing, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const { outcome, reply } = await withOnWrite('block', () => extract(arm.engine, 'bob-example', TEXT));
      expect({ backend: arm.backend, outcome, leaks: reply.includes(TOKEN), stub: await storedText(arm.engine, STUB) })
        .toEqual({ backend: arm.backend, outcome: 'secret_in_write', leaks: false, stub: null });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('under redact a member\'s new stub keeps the redaction token and never the credential, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      const { outcome, reply } = await withOnWrite('redact', () => extract(arm.engine, 'bob-example', TEXT));
      const stored = await storedText(arm.engine, STUB);
      expect({ backend: arm.backend, outcome, leaks: reply.includes(TOKEN) || (stored ?? '').includes(TOKEN), redacted: (stored ?? '').includes('<REDACTED:') })
        .toEqual({ backend: arm.backend, outcome: 'written', leaks: false, redacted: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);

  test('under redact the timeline entry an existing page takes keeps the redaction token and never the credential, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await arm.engine.putPage(STUB, { type: 'person', title: 'Kim Example', compiled_truth: 'Kim Example notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
      const { outcome, reply } = await withOnWrite('redact', () => extract(arm.engine, 'bob-example', TEXT));
      const stored = await storedText(arm.engine, STUB);
      expect({ backend: arm.backend, outcome, leaks: reply.includes(TOKEN) || (stored ?? '').includes(TOKEN), redacted: (stored ?? '').includes('<REDACTED:') })
        .toEqual({ backend: arm.backend, outcome: 'written', leaks: false, redacted: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 120_000);
});
