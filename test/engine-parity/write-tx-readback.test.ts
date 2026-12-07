/**
 * BrainEngine parity — the write's read-back inside its transaction, and the read-only transaction clone (MF5, lane
 * ruling TAG:EMBER-mu-l4-carbon:0915-PST-1207).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract (F8, pinned here with the write-transaction mark): a member a folder rule over the stub prefix does
 *    not name still creates its stub (the rule decides the stub's readers), the stub's content_chunks are stored
 *    and match its body, the write's read-back leaves no write-verify-guard ingest_log row, and the member the
 *    rule lists recalls the stub's chunks — on every arm.
 *  - Contract (the read-back seam): a page read inside a transaction that has taken a page write answers the raw
 *    row (the write's own read-back sees the row it saved), on every arm.
 *  - Contract (MF5): a READ-ONLY transaction clone keeps the caller's read policy — a member session's read of a
 *    page its policy hides answers as a missing page inside a read-only transaction on the Rust store, exactly as
 *    the member-session floor (inNonOwnerMemberSession) answers outside one. The SQL engines apply no floor of
 *    their own (the caller's own excludePrivate governs there), so their expectation is the raw row.
 *  - Regression (MF5): the Rust store keyed the in-transaction raw-row answer on the mere presence of a
 *    transaction scope (`_txScope != null`), so EVERY transaction clone — read-only ones included — answered raw
 *    rows, and a member session's read-only transaction served pages the member's read policy hides.
 *  - Why existing coverage misses it: member-write-rechecks.test.ts F8 pins the stub-creation half (the write
 *    transaction's read-back); no test reads inside a transaction that has taken no write.
 *  - Seam: none. The member's token through mintLegacyToken and bindCredential, extract_entities through
 *    dispatchToolCall, the rule through the typed proposeRevision; the read-only transaction is a plain
 *    engine.transaction whose callback only reads.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, resetArm, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import type { FolderRule } from '../../src/core/access/folder-rules.ts';
import { proposeRevision } from '../../src/core/access/policy.ts';
import { requestRemotePolicy, withCallerAccess } from '../../src/core/search/private-visibility.ts';

const { arms } = parityArms(testBackends());
const SRC = 'work';
const STUB = 'people/kim-example';
const PRIVATE = 'notes/alice-private';

async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, SRC);
  await addMember(engine, 'alice-example');
  await addMember(engine, 'bob-example');
  await engine.putPage('notes/lunch', { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
}

async function seedPrivate(engine: BrainEngine): Promise<void> {
  await engine.putPage(PRIVATE, { type: 'note', title: 'Private', compiled_truth: 'Alice private notes.', timeline: '',
    frontmatter: { readable_by: ['member:alice-example'] } } as never, { sourceId: SRC });
}

/** extract_entities by `member`'s bound token (the real bearer check and dispatchToolCall). */
async function extract(engine: BrainEngine, member: string, text: string): Promise<string> {
  const minted = await mintLegacyToken(engine, { name: `k-${member}-${Math.random().toString(36).slice(2)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
  return dispatchToolCall(engine, 'extract_entities', { text, source_slug: 'notes/lunch' }, { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] })
    .then(out => out.isError ? String((JSON.parse(out.content.map(c => c.text).join('')) as { code?: unknown }).code) : 'written',
      (e: { code?: string }) => String(e.code));
}

/** The member session record of `member` (the fresh remote policy included), under which the store floors its reads. */
async function memberSession(engine: BrainEngine, member: string): Promise<Parameters<typeof withCallerAccess>[0]> {
  return { identity: [`member:${member}`], restricted: true, hidePrivate: true, remotePolicy: await requestRemotePolicy(engine) };
}

describe('engine parity: F8 with the write-transaction mark, a member a folder rule does not name still writes its stub', () => {
  test('the stub is stored with the rule deciding its readers, its chunks stored and recalling for the member the rule lists, and no write-verify-guard row, on every arm', async () => {
    const rule = (id: string, prefix: string, readers: string[]): FolderRule => ({ id, prefix, readable_by: readers.map(r => `member:${r}`).sort() });
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      // A folder rule over every person stub that names alice and not bob: the rule decides the stub's readers.
      await proposeRevision(arm.engine, SRC, [rule('people', 'people/', ['alice-example'])], { origin: 'cli', store: 'database' });
      const outcome = await extract(arm.engine, 'bob-example', 'Lunch with Kim Example went well.');
      const page = await arm.engine.getPage(STUB, { sourceId: SRC } as never);
      // The write's read-back answered the raw row: no write-verify-guard ingest_log row, and the chunks are stored.
      const guards = (await arm.engine.getIngestLog({ limit: 100 })).filter(row => row.source_type === 'write-verify-guard');
      const chunks = await arm.engine.getChunks(STUB, { sourceId: SRC } as never);
      // Chunk recall for the member the rule lists, in that member's own session.
      const recalled = await withCallerAccess(await memberSession(arm.engine, 'alice-example'),
        () => arm.engine.getChunks(STUB, { sourceId: SRC } as never));
      expect({ backend: arm.backend, outcome, stored: page !== null, readers: (page?.frontmatter as Record<string, unknown> | undefined)?.readable_by ?? null,
        guards: guards.length, chunks: chunks.length > 0 && chunks.some(c => c.chunk_text.includes('Kim Example')),
        recalledForAlice: recalled.length > 0 })
        .toEqual({ backend: arm.backend, outcome: 'written', stored: true, readers: null, guards: 0, chunks: true, recalledForAlice: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 240_000);
});

describe('engine parity: a read inside the write transaction answers the raw row', () => {
  test('a member session that writes a page the policy hides from it still reads the row it saved back, on every arm', async () => {
    const rule = (id: string, prefix: string, readers: string[]): FolderRule => ({ id, prefix, readable_by: readers.map(r => `member:${r}`).sort() });
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await proposeRevision(arm.engine, SRC, [rule('people', 'people/', ['alice-example'])], { origin: 'cli', store: 'database' });
      // bob writes a stub the rule hides from bob (the rule decides the readers), and reads it back in the same transaction.
      const readBack = await withCallerAccess(await memberSession(arm.engine, 'bob-example'), async () =>
        await arm.engine.transaction(async tx => {
          await tx.putPage(STUB, { type: 'person', title: 'Kim Example', compiled_truth: 'Kim Example notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
          return (await tx.readPageSnapshot(STUB, { sourceId: SRC })) !== null;
        }));
      expect({ backend: arm.backend, readBack }).toEqual({ backend: arm.backend, readBack: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 240_000);
});

describe('engine parity: MF5, a read-only transaction clone keeps the caller read policy', () => {
  test('a member session reading a page its policy hides inside a read-only transaction answers as a missing page on the Rust store; the SQL arms keep their caller-governed read, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await seedPrivate(arm.engine);
      const read = await withCallerAccess(await memberSession(arm.engine, 'bob-example'), async () =>
        await arm.engine.transaction(async tx => {
          const row = await tx.getPage(PRIVATE, { sourceId: SRC } as never);
          const snapshot = await tx.readPageSnapshot(PRIVATE, { sourceId: SRC });
          return { row: row !== null, snapshot: snapshot !== null };
        }));
      // The Rust store floors a member session's page reads with the caller's page policy; a read-only
      // transaction clone keeps that floor. The SQL engines apply no floor of their own: the read the caller
      // asked for (no excludePrivate) is the row.
      const raw = { row: true, snapshot: true };
      expect({ backend: arm.backend, read }).toEqual({ backend: arm.backend, read: arm.backend === 'rust' ? { row: false, snapshot: false } : raw });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 240_000);

  test('the same member session reads the page it may read inside a read-only transaction, on every arm', async () => {
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      await seedPrivate(arm.engine);
      const read = await withCallerAccess(await memberSession(arm.engine, 'alice-example'), async () =>
        await arm.engine.transaction(async tx => (await tx.getPage(PRIVATE, { sourceId: SRC } as never)) !== null));
      expect({ backend: arm.backend, read }).toEqual({ backend: arm.backend, read: true });
    }
    expect(arms().length).toBeGreaterThan(0);
  }, 240_000);
});
