/**
 * Wave A PR A3 (ossgb-1206 C1 Part 1, GST-5396):
 * Privacy-safe dangling-link advisories in page-advisories.ts (sync + pending polls).
 *
 * Proves:
 *  - Broken [text](path) and [[wikilink]] detection reusing link-extraction.ts resolvers
 *  - Zero existence oracle on private, quarantined, below-minTrust, rederive-hidden,
 *    and out-of-scope targets (identical target_unavailable advisory to missing slug
 *    for restricted callers; resolves cleanly for authorized owners/callers)
 *  - Pending writes (wait_ms=0 / write_pending) unchanged (no delay, no premature advisory)
 *  - Authorized terminal get_write_request poll/replay computes live caller-scoped advisories
 *    against the committed revision; never persists daemon-privileged target names into
 *    persistence_requests.outcome; never consumes durable diff reservation
 *  - Non-blocking save guarantee (advisory error never fails or rolls back write)
 *  - Quiet & actionable: 5-finding cap + truncated_count + one-hop readFix + 50-target cap
 *    + optional MCP per-session warning dedup (only newly introduced warnings shown)
 *  - PGLite (repo-less default) + Postgres parity
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { operations, OperationError, type Operation, type OperationContext } from '../src/core/operations.ts';
import { extractInternalLinkTargets, linkValidator } from '../src/core/output/validators/link.ts';
import {
  createSessionAdvisoryDedup,
  DANGLING_LINKS_FINDINGS_MAX,
  type DanglingLinksAdvisory,
} from '../src/core/persistence/page-advisories.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { readServesPolicy, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { heldRowsForCaller } from '../src/core/eligibility/fence-overlay.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { CORE_OPS } from '../src/mcp/surface.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, requirePostgresTestDatabase } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const op = (name: string): Operation => {
  const found = operations.find(o => o.name === name);
  if (!found) throw new Error(`operation missing: ${name}`);
  return found;
};

const put_page = op('put_page');
const edit_page = op('edit_page');
const append_page = op('append_page');
const capture = op('capture');
const get_write_request = op('get_write_request');

function md(body: string, extraFm: string[] = []): string {
  return ['---', 'type: concept', 'title: Test Page', ...extraFm, '---', '', body].join('\n');
}

function normalizeOracleShape(adv: DanglingLinksAdvisory | undefined, slugToReplace: string) {
  expect(adv).toBeDefined();
  const raw = JSON.stringify(adv);
  // Replace only the caller's own authored slug token; every other byte must be identical.
  return JSON.parse(raw.split(slugToReplace).join('<TARGET>'));
}

for (const backend of testBackends()) {
  describe(`dangling-link advisories (${backend}, repo-less)`, () => {
    let harness: { engine: BrainEngine; reset: () => Promise<void>; close: () => Promise<void> };

    const makeCtx = (overrides: Partial<OperationContext> = {}): OperationContext => ({
      engine: harness.engine,
      config: { engine: backend } as any,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      dryRun: false,
      remote: false,
      sourceId: 'default',
      ...overrides,
    });

    beforeAll(async () => {
      if (backend === 'pglite') {
        const engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        harness = {
          engine,
          reset: async () => { await resetPgliteState(engine); resetGateway(); },
          close: async () => { await engine.disconnect(); resetGateway(); },
        };
      } else {
        const url = requirePostgresTestDatabase();
        let current = await isolatedPersistencePostgres(url);
        harness = {
          get engine() { return current.engine; },
          reset: async () => {
            await current.close();
            current = await isolatedPersistencePostgres(url);
            resetGateway();
          },
          close: async () => { await current.close(); resetGateway(); },
        };
      }
    }, 60_000);

    afterAll(async () => {
      if (harness) await harness.close();
    }, 60_000);

    const seedOAuthClient = async (clientId: string, scope = 'read write') => {
      await harness.engine.executeRaw(
        `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, scope, token_endpoint_auth_method, client_id_issued_at, source_id, federated_read)
         VALUES ($1, 'x', $1, '{}', '{client_credentials}', $2, 'client_secret_post', 0, 'default', '{default}')
         ON CONFLICT (client_id) DO NOTHING`,
        [clientId, scope],
      );
    };

    beforeEach(async () => {
      await harness.reset();
    }, 30_000);

    test('detects broken [text](path) and [[wikilink]] targets while passing valid targets & ignoring code/external URLs', async () => {
      await harness.engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Bio.', frontmatter: {} });
      await harness.engine.putPage('wiki/concepts/valid-concept', { type: 'concept', title: 'Valid', compiled_truth: 'Body.', frontmatter: {} });
      await harness.engine.putPage('notes/root-ok', { type: 'note', title: 'Root Ok', compiled_truth: 'Ok.', frontmatter: {} });

      // Clean write: zero dangling_links key.
      const clean = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'wiki/sources/clean-page',
        content: md([
          'Valid markdown [Alice](../../people/alice-example.md) and [Concept](../concepts/valid-concept.md).',
          'Valid wikilinks [[people/alice-example|Alice]] and [[notes/root-ok]].',
          'External [Site](https://example.com/nope) and [Mail](mailto:a@example.com) and [Anchor](#sec).',
          'Image ![Diagram](images/not-a-page.png).',
          'Inline code `[[people/not-checked]]` and `[x](people/not-checked.md)`.',
          '```md',
          '[Fenced](people/fenced-missing.md)',
          '[[people/fenced-wiki]]',
          '```',
        ].join('\n')),
      }) as Record<string, unknown>;
      expect(clean.dangling_links).toBeUndefined();

      // Broken write: detects both markdown and wikilink targets.
      const broken = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'wiki/sources/broken-page',
        content: md([
          'See [Missing Bob](../people/missing-bob.md).',
          'Also [[people/missing-carol|Carol]] and [[notes/missing-note]].',
          'And bare [[missing-root-note]].',
        ].join('\n')),
      }) as { dangling_links?: DanglingLinksAdvisory; request_id: string };

      expect(broken.dangling_links).toBeDefined();
      const adv = broken.dangling_links!;
      expect(adv.code).toBe('target_unavailable');
      expect(adv.total).toBe(4);
      expect(adv.truncated_count).toBe(0);
      expect(adv.findings.map(f => ({ target: f.target, syntax: f.syntax, code: f.code }))).toEqual([
        { target: 'wiki/people/missing-bob', syntax: 'markdown', code: 'target_unavailable' },
        { target: 'people/missing-carol', syntax: 'wikilink', code: 'target_unavailable' },
        { target: 'notes/missing-note', syntax: 'wikilink', code: 'target_unavailable' },
        { target: 'missing-root-note', syntax: 'wikilink', code: 'target_unavailable' },
      ]);
      expect(adv.fix).toBeDefined();
      expect(adv.fix.mcp?.tool).toBe('find_pages');
      expect(adv.fix.mcp?.arguments).toMatchObject({ pattern: 'wiki/people/missing-bob', source_id: 'default' });
      expect(adv.fix.argv).toEqual(['gbrain', 'find', '--source', 'default', '--', 'wiki/people/missing-bob']);

      // Never persisted in persistence_requests.outcome (stays outside durable diff reservation).
      const [persisted] = await harness.engine.executeRaw<{ outcome: Record<string, unknown> | null }>(
        'SELECT outcome FROM persistence_requests WHERE request_id=$1::uuid',
        [broken.request_id],
      );
      expect(persisted?.outcome).toBeDefined();
      expect('dangling_links' in (persisted?.outcome ?? {})).toBe(false);
    });

    test('linkValidator also validates [[wikilink]] targets and enforces excludePrivate + quarantine', async () => {
      await harness.engine.putPage('people/public-ok', { type: 'person', title: 'Public', compiled_truth: 'Ok.', frontmatter: {} });
      await harness.engine.putPage('people/private-secret', { type: 'person', title: 'Secret', compiled_truth: 'Secret.', frontmatter: { visibility: 'private' } });
      await harness.engine.putPage('people/quarantined-junk', {
        type: 'person', title: 'Junk', compiled_truth: 'Spam.',
        frontmatter: { quarantine: { reason: 'cloudflare', detail: 'interstitial', assessed_at: '2026-12-06T00:00:00Z' } },
      });

      const body = 'Links: [[people/public-ok]], [[people/private-secret]], [[people/quarantined-junk]], [[people/truly-missing]].';
      const restricted = await linkValidator.validate({
        slug: 'notes/check', type: 'note', compiledTruth: body, timeline: '', frontmatter: {},
        engine: harness.engine, sourceId: 'default', excludePrivate: true, canReadQuarantined: false,
      });
      expect(restricted).toHaveLength(3);
      expect(restricted.every(f => f.severity === 'error')).toBe(true);
      // Messages for private, quarantined, and missing are identical up to target slug (zero oracle).
      const norm = (msg: string, slug: string) => msg.split(slug).join('<SLUG>');
      const privMsg = norm(restricted.find(f => f.message.includes('people/private-secret'))!.message, 'people/private-secret');
      const quarMsg = norm(restricted.find(f => f.message.includes('people/quarantined-junk'))!.message, 'people/quarantined-junk');
      const missMsg = norm(restricted.find(f => f.message.includes('people/truly-missing'))!.message, 'people/truly-missing');
      expect(privMsg).toBe(missMsg);
      expect(quarMsg).toBe(missMsg);

      const owner = await linkValidator.validate({
        slug: 'notes/check', type: 'note', compiledTruth: body, timeline: '', frontmatter: {},
        engine: harness.engine, sourceId: 'default', excludePrivate: false, canReadQuarantined: true,
      });
      expect(owner).toHaveLength(1);
      expect(owner[0]!.message).toContain('people/truly-missing');
    });

    test('ZERO EXISTENCE ORACLE: private & quarantined targets return identical target_unavailable to missing slug for restricted caller, resolve cleanly for owner', async () => {
      await harness.engine.putPage('people/secret-private', {
        type: 'person', title: 'Secret Person', compiled_truth: 'Private bio.',
        frontmatter: { visibility: 'private' },
      });
      await harness.engine.putPage('people/quarantined-page', {
        type: 'person', title: 'Quarantined', compiled_truth: 'Spam.',
        frontmatter: { quarantine: { reason: 'cloudflare', detail: 'challenge', assessed_at: '2026-12-06T00:00:00Z' } },
      });

      await seedOAuthClient('restricted-client', 'read write');
      await seedOAuthClient('admin-client', 'read write admin');
      const restrictedCtx = makeCtx({
        remote: true,
        auth: { token: 'tok', clientId: 'restricted-client', scopes: ['read', 'write'], sourceId: 'default', principal: { kind: 'oauth_client', id: 'restricted-client' } },
      });

      const resMissing = await put_page.handler(restrictedCtx, {
        slug: 'notes/probe-missing',
        content: md('Ref [[people/nonexistent-target]] and [m](people/nonexistent-target.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const resPrivate = await put_page.handler(restrictedCtx, {
        slug: 'notes/probe-private',
        content: md('Ref [[people/secret-private]] and [m](people/secret-private.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const resQuarantined = await put_page.handler(restrictedCtx, {
        slug: 'notes/probe-quarantined',
        content: md('Ref [[people/quarantined-page]] and [m](people/quarantined-page.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };

      const shapeMissing = normalizeOracleShape(resMissing.dangling_links, 'people/nonexistent-target');
      const shapePrivate = normalizeOracleShape(resPrivate.dangling_links, 'people/secret-private');
      const shapeQuarantined = normalizeOracleShape(resQuarantined.dangling_links, 'people/quarantined-page');
      expect(shapePrivate).toEqual(shapeMissing);
      expect(shapeQuarantined).toEqual(shapeMissing);

      // Authorized local owner: both private and quarantined targets resolve cleanly!
      const ownerRes = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/owner-links',
        content: md('Owner refs [[people/secret-private]] and [[people/quarantined-page]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(ownerRes.dangling_links).toBeUndefined();

      // Authorized remote admin/owner with quarantine read scope: quarantined target resolves cleanly!
      const adminRemoteCtx = makeCtx({
        remote: true,
        auth: { token: 'tok-admin', clientId: 'admin-client', scopes: ['read', 'write', 'admin'], sourceId: 'default', principal: { kind: 'oauth_client', id: 'admin-client' } },
      });
      const adminQuarRes = await put_page.handler(adminRemoteCtx, {
        slug: 'notes/admin-quar-link',
        content: md('Admin ref [[people/quarantined-page]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(adminQuarRes.dangling_links).toBeUndefined();
    });

    test('ZERO EXISTENCE ORACLE: minTrust floor & out-of-scope qualified wikilink return identical target_unavailable to missing slug', async () => {
      await harness.engine.putPage('people/untrusted-target', {
        type: 'person', title: 'Untrusted', compiled_truth: 'Scraped.', frontmatter: {},
      });
      await harness.engine.executeRaw(
        `UPDATE pages SET trust_tier = 'external_untrusted' WHERE source_id = 'default' AND slug = 'people/untrusted-target'`,
      );

      // Add a second source with a page outside caller's read grant.
      await harness.engine.executeRaw(
        `INSERT INTO sources (id, name) VALUES ('secret-src', 'secret-src') ON CONFLICT (id) DO NOTHING`,
      );
      await harness.engine.putPage('people/in-secret-src', {
        type: 'person', title: 'Hidden Source Page', compiled_truth: 'Secret.', frontmatter: {},
      }, { sourceId: 'secret-src' });
      await seedOAuthClient('floored-client', 'read write');

      const flooredCtx = makeCtx({
        remote: true,
        auth: {
          token: 'tok-floor', clientId: 'floored-client', scopes: ['read', 'write'],
          sourceId: 'default', allowedSources: ['default'], minTrust: 'agent_written',
          principal: { kind: 'oauth_client', id: 'floored-client' },
        },
      });

      const resUntrusted = await put_page.handler(flooredCtx, {
        slug: 'notes/trust-check-1',
        content: md('Link [[people/untrusted-target]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const resMissing = await put_page.handler(flooredCtx, {
        slug: 'notes/trust-check-2',
        content: md('Link [[people/missing-trust]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };

      expect(normalizeOracleShape(resUntrusted.dangling_links, 'people/untrusted-target'))
        .toEqual(normalizeOracleShape(resMissing.dangling_links, 'people/missing-trust'));

      // Caller without trust floor resolves the untrusted target cleanly.
      const noFloorRes = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/trust-check-owner',
        content: md('Link [[people/untrusted-target]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(noFloorRes.dangling_links).toBeUndefined();

      // Out-of-scope qualified wikilink returns identical target_unavailable to missing in nonexistent source.
      const resOutOfScope = await put_page.handler(flooredCtx, {
        slug: 'notes/src-check-1',
        content: md('Cross [[secret-src:people/in-secret-src]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const resFakeSrc = await put_page.handler(flooredCtx, {
        slug: 'notes/src-check-2',
        content: md('Cross [[secret-src:people/never-existed]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };

      expect(normalizeOracleShape(resOutOfScope.dangling_links, 'people/in-secret-src'))
        .toEqual(normalizeOracleShape(resFakeSrc.dangling_links, 'people/never-existed'));
    });

    test('pending write (wait_ms=0 / write_pending) is unchanged; authorized terminal get_write_request computes live advisories per polling caller policy', async () => {
      await harness.engine.putPage('people/secret-private', {
        type: 'person', title: 'Private', compiled_truth: 'Private.', frontmatter: { visibility: 'private' },
      });

      // 1) Genuine pending write (wait_ms=0 when queued behind an active claim): must throw write_pending
      //    with NO dangling_links field on the pending receipt.
      await registerLocalWriter(harness.engine, 'cli');
      const localCtx = makeCtx({ remote: false });
      await seedOAuthClient('poll-client', 'read write');
      const pendingReqId = randomUUID();
      const restrictedCtx = makeCtx({
        remote: true,
        auth: {
          token: 'tok-poll', clientId: 'poll-client', scopes: ['read', 'write'],
          sourceId: 'default', allowedSources: ['default'],
          principal: { kind: 'oauth_client', id: 'poll-client' },
        },
      });

      // Create a queued write directly to simulate a pending (uncommitted) write_request receipt.
      const [srcRow] = await harness.engine.executeRaw<{ incarnation: string }>(`SELECT incarnation FROM sources WHERE id='default'`);
      const queued = await admitWrite(harness.engine, {
        principal: { kind: 'oauth_client', id: 'poll-client' },
        requestId: pendingReqId,
        operation: 'put_page',
        sourceId: 'default',
        sourceIncarnation: String(srcRow!.incarnation),
        pageId: null,
        slug: 'notes/pending-page',
        worktreeId: null,
        topologyGeneration: null,
        intent: { slug: 'notes/pending-page', content: md('Link [[people/missing-pending]].') },
        callerIntent: { slug: 'notes/pending-page', content: md('Link [[people/missing-pending]].') },
        authority: {
          version: 1,
          principal: { kind: 'oauth_client', id: 'poll-client' },
          remote: true,
          // What submissionAuthority records for this unbound client; a stored authority without it is a request
          // queued before admission recorded its member, which journal admission refuses.
          admissionMember: null,
          excludePrivate: true,
          sourceId: 'default',
          sourceIncarnation: String(srcRow!.incarnation),
          scopes: ['read', 'write'],
          operations: null,
          slugPrefixes: null,
        },
      });
      expect(queued.state).toBe('queued');

      // Polling a non-terminal write returns NO dangling_links (never claims pending write was checked).
      const pendingPoll = await get_write_request.handler(restrictedCtx, { request_id: pendingReqId }) as Record<string, unknown>;
      expect(pendingPoll.state).toBe('queued');
      expect(pendingPoll.dangling_links).toBeUndefined();
      expect((pendingPoll.outcome as Record<string, unknown> | undefined)?.dangling_links).toBeUndefined();

      // Real put_page with wait_ms=0 while another claim holds the FIFO head throws write_pending
      // with NO dangling_links field on the pending receipt (zero delay, never falsely claims checked).
      const claimed = await claimNextWrite(harness.engine, randomUUID(), 60_000);
      expect(claimed).not.toBeNull();
      const queuedReqId = randomUUID();
      let pendingErr: unknown;
      try {
        await put_page.handler(restrictedCtx, {
          slug: 'notes/queued-behind-page',
          content: md('Link [[people/secret-private]] and [[people/missing-queued]].'),
          request_id: queuedReqId,
          wait_ms: 0,
        });
      } catch (e) {
        pendingErr = e;
      }
      expect(pendingErr).toBeInstanceOf(OperationError);
      const opErr = pendingErr as OperationError;
      expect(opErr.code).toBe('write_pending');
      expect(opErr.writeRequest?.state).toBe('queued');
      expect((opErr.writeRequest as Record<string, unknown> | undefined)?.dangling_links).toBeUndefined();

      // Polling get_write_request while still queued also returns NO dangling_links.
      const queuedPoll = await get_write_request.handler(restrictedCtx, { request_id: queuedReqId }) as Record<string, unknown>;
      expect(queuedPoll.state).toBe('queued');
      expect(queuedPoll.dangling_links).toBeUndefined();

      // Release the blocking claim so queuedReqId can commit when polled/replayed.
      await harness.engine.executeRaw(`UPDATE persistence_requests SET state='cancelled', completed_at=now() WHERE id=$1::uuid`, [claimed!.id]);
      const replayed = await put_page.handler(restrictedCtx, {
        slug: 'notes/queued-behind-page',
        content: md('Link [[people/secret-private]] and [[people/missing-queued]].'),
        request_id: queuedReqId,
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(replayed.dangling_links?.findings.map(f => f.target)).toEqual([
        'people/secret-private',
        'people/missing-queued',
      ]);

      // 2) Committed write polled by TWO different caller policies:
      //    restricted remote writer sees BOTH private + missing as target_unavailable;
      //    trusted local host operator reading the exact same request_id sees ONLY missing!
      const committedReqId = randomUUID();
      const syncRes = await put_page.handler(restrictedCtx, {
        slug: 'notes/shared-poll-page',
        content: md('Links: [[people/secret-private]] and [[people/actually-missing]].'),
        request_id: committedReqId,
      }) as { revision: string; dangling_links?: DanglingLinksAdvisory };

      expect(syncRes.dangling_links?.findings.map(f => f.target)).toEqual([
        'people/secret-private',
        'people/actually-missing',
      ]);

      // Verify DB outcome does NOT persist daemon-privileged target names or dangling_links.
      const [storedRow] = await harness.engine.executeRaw<{ outcome: Record<string, unknown> | null }>(
        'SELECT outcome FROM persistence_requests WHERE request_id=$1::uuid',
        [committedReqId],
      );
      expect('dangling_links' in (storedRow?.outcome ?? {})).toBe(false);

      // Poll as restricted remote writer: sees BOTH private + missing as target_unavailable.
      const remotePoll = await get_write_request.handler(restrictedCtx, { request_id: committedReqId }) as {
        state: string;
        dangling_links?: DanglingLinksAdvisory;
        outcome?: { dangling_links?: DanglingLinksAdvisory };
      };
      expect(remotePoll.state).toBe('committed');
      expect(remotePoll.dangling_links?.findings.map(f => f.target)).toEqual([
        'people/secret-private',
        'people/actually-missing',
      ]);
      // Keep outcome pure (no redundant wire duplication of dangling_links).
      expect(remotePoll.outcome?.dangling_links).toBeUndefined();

      // Poll exact same request_id as trusted local host operator (hostOperatorReceipt):
      // private target resolves cleanly; only actually-missing is flagged!
      const ownerPoll = await get_write_request.handler(localCtx, { request_id: committedReqId }) as {
        state: string;
        dangling_links?: DanglingLinksAdvisory;
      };
      expect(ownerPoll.state).toBe('committed');
      expect(ownerPoll.dangling_links?.findings.map(f => f.target)).toEqual([
        'people/actually-missing',
      ]);

      // If a newer revision overwrites the page, polling the old request_id does NOT leak the newer revision's links.
      await put_page.handler(localCtx, {
        slug: 'notes/shared-poll-page',
        content: md('Newer revision with [[people/secret-newer-rev-link]].'),
        expected_revision: syncRes.revision,
      });
      const stalePoll = await get_write_request.handler(restrictedCtx, { request_id: committedReqId }) as {
        dangling_links?: DanglingLinksAdvisory;
      };
      expect(stalePoll.dangling_links).toBeUndefined();
    });

    test('caps findings at 5 with truncated_count and caps unique targets checked at 50', async () => {
      // 7 broken links → 5 shown, truncated_count = 2.
      const sevenLinks = Array.from({ length: 7 }, (_, i) => `- [[people/missing-${i + 1}]]`).join('\n');
      const r7 = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/seven-broken',
        content: md(sevenLinks),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(r7.dangling_links).toBeDefined();
      expect(r7.dangling_links!.findings).toHaveLength(DANGLING_LINKS_FINDINGS_MAX);
      expect(r7.dangling_links!.total).toBe(7);
      expect(r7.dangling_links!.truncated_count).toBe(2);
      expect(r7.dangling_links!.targets_checked).toBe(7);
      expect(r7.dangling_links!.targets_capped).toBeUndefined();

      // 60 unique broken links → strictly capped at 50 unique targets checked.
      const sixtyLinks = Array.from({ length: 60 }, (_, i) => `- [[people/many-${i + 1}]]`).join('\n');
      const r60 = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/sixty-broken',
        content: md(sixtyLinks),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(r60.dangling_links).toBeDefined();
      expect(r60.dangling_links!.targets_checked).toBe(50);
      expect(r60.dangling_links!.targets_capped).toBe(true);
      expect(r60.dangling_links!.total).toBe(50);
      expect(r60.dangling_links!.findings).toHaveLength(5);
      expect(r60.dangling_links!.truncated_count).toBe(45);
    });

    test('edit_page, append_page, and capture emit dangling_links and never consume durable edit diff reservation', async () => {
      const created = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/lifecycle',
        content: md('Initial clean body.'),
      }) as { revision: string; dangling_links?: DanglingLinksAdvisory };
      expect(created.dangling_links).toBeUndefined();

      // edit_page introduces a broken link
      const editReqId = randomUUID();
      const edited = await edit_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/lifecycle',
        expected_revision: created.revision,
        request_id: editReqId,
        edits: [{ old_text: 'Initial clean body.', new_text: 'Updated with [[people/edit-missing]].' }],
      }) as { revision: string; dangling_links?: DanglingLinksAdvisory };
      expect(edited.dangling_links?.findings.map(f => f.target)).toEqual(['people/edit-missing']);
      const [editStored] = await harness.engine.executeRaw<{ outcome: Record<string, unknown> | null }>(
        'SELECT outcome FROM persistence_requests WHERE request_id=$1::uuid',
        [editReqId],
      );
      expect('dangling_links' in (editStored?.outcome ?? {})).toBe(false);

      // append_page adds another broken link
      const appended = await append_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/lifecycle',
        expected_revision: edited.revision,
        request_id: randomUUID(),
        text: 'Appended [Missing](people/append-missing.md).',
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(appended.dangling_links?.findings.map(f => f.target)).toContain('people/append-missing');

      // capture with broken wikilink
      const captured = await capture.handler(makeCtx({ remote: false }), {
        slug: 'notes/captured-link',
        content: md('Captured [[people/capture-missing]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(captured.dangling_links?.findings.map(f => f.target)).toEqual(['people/capture-missing']);
    });

    test('non-blocking save guarantee: advisory failure never blocks or rolls back a save', async () => {
      // Proxy engine whose getPage fails ONLY for the target lookup while letting persistence commit.
      const realEngine = harness.engine;
      let targetLookups = 0;
      const faultyEngine = new Proxy(realEngine, {
        get(target, prop, receiver) {
          if (prop === 'readLinkTargetPages') {
            return async (sourceId: string, slugs: readonly string[], policy: unknown) => {
              if (slugs.includes('people/boom-target')) {
                targetLookups++;
                throw new Error('simulated transient readLinkTargetPages failure');
              }
              return target.readLinkTargetPages(sourceId, slugs, policy as never);
            };
          }
          if (prop === 'getPage') {
            return async (slug: string, opts?: unknown) => {
              if (slug === 'people/boom-target') {
                targetLookups++;
                throw new Error('simulated transient getPage failure');
              }
              return target.getPage(slug, opts as never);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const saved = await put_page.handler(makeCtx({ engine: faultyEngine, remote: false }), {
        slug: 'notes/non-blocking',
        content: md('Link [[people/boom-target]].'),
      }) as { status: string; slug: string; dangling_links?: DanglingLinksAdvisory };
      expect(saved.status).toBe('created_or_updated');
      expect(saved.slug).toBe('notes/non-blocking');
      expect(targetLookups).toBeGreaterThan(0);
      const persistedPage = await realEngine.getPage('notes/non-blocking', { sourceId: 'default' });
      expect(persistedPage).not.toBeNull();
    });

    test('MCP per-session warning dedup surfaces only newly introduced warnings and isolates sessions/principals', async () => {
      const dedup = createSessionAdvisoryDedup();
      const baseOpts = {
        remote: true,
        transport: 'stdio' as const,
        sourceId: 'default',
        sessionId: 'sess-alpha',
        advisoryDedup: dedup,
        config: { engine: backend } as any,
      };
      const parseTool = (res: { content: Array<{ text?: string }> }) => JSON.parse(res.content[0]!.text!);

      // Turn 1: introduces people/old-broken -> reported.
      const t1 = parseTool(await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/iter',
        content: md('First draft [[people/old-broken]].'),
      }, baseOpts));
      expect(t1.dangling_links?.findings.map((f: any) => f.target)).toEqual(['people/old-broken']);
      expect(t1.dangling_links?.suppressed_count).toBeUndefined();

      // Turn 2: keeps old-broken and adds new-broken -> ONLY new-broken reported, suppressed_count = 1.
      const t2 = parseTool(await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/iter',
        expected_revision: t1.revision,
        content: md('Second draft [[people/old-broken]] and [[people/new-broken]].'),
      }, baseOpts));
      expect(t2.dangling_links?.findings.map((f: any) => f.target)).toEqual(['people/new-broken']);
      expect(t2.dangling_links?.suppressed_count).toBe(1);

      // Turn 3: edits prose without adding new broken links -> completely quiet (dangling_links omitted).
      const t3 = parseTool(await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/iter',
        expected_revision: t2.revision,
        content: md('Third draft [[people/old-broken]] and [[people/new-broken]] with extra prose.'),
      }, baseOpts));
      expect(t3.dangling_links).toBeUndefined();

      // Separate session sees standing warnings fresh (zero cross-session leakage).
      const otherSess = parseTool(await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/iter',
        expected_revision: t3.revision,
        content: md('Fourth draft [[people/old-broken]] and [[people/new-broken]] from another session.'),
      }, { ...baseOpts, sessionId: 'sess-beta' }));
      expect(otherSess.dangling_links?.findings.map((f: any) => f.target)).toEqual([
        'people/old-broken',
        'people/new-broken',
      ]);

      // Fixing old-broken then re-introducing it in sess-alpha surfaces it again.
      const t4 = parseTool(await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/iter',
        expected_revision: otherSess.revision,
        content: md('Fixed old-broken; only [[people/new-broken]] remains.'),
      }, baseOpts));
      expect(t4.dangling_links).toBeUndefined();

      const t5 = parseTool(await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/iter',
        expected_revision: t4.revision,
        content: md('Re-introduced [[people/old-broken]] alongside [[people/new-broken]].'),
      }, baseOpts));
      expect(t5.dangling_links?.findings.map((f: any) => f.target)).toEqual(['people/old-broken']);
      expect(t5.dangling_links?.suppressed_count).toBe(1);
    });

    test('remote privacy fence inside edited page never leaks hidden link targets in dangling_links', async () => {
      // Seed page with a protected takes fence containing a broken link (only owner/local can see takes).
      const seeded = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/fenced-page',
        content: md([
          'Public intro.',
          '',
          '## Takes',
          '',
          '<!--- gbrain:takes:begin -->',
          '| # | claim | kind | who | weight | since | source |',
          '|---|-------|------|-----|--------|-------|--------|',
          '| 1 | Hunch about [[people/hidden-fence-target]] | take | alice-example | 0.8 | 2026-04 | notes |',
          '<!--- gbrain:takes:end -->',
        ].join('\n')),
      }) as { revision: string };

      const remoteEdit = await edit_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/fenced-page',
        expected_revision: seeded.revision,
        edits: [{ old_text: 'Public intro.', new_text: 'Public intro updated.' }],
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(remoteEdit.dangling_links).toBeUndefined();
    });

    test('member readable_by access: authorized member resolves private target cleanly while unauthorized member gets identical target_unavailable', async () => {
      await harness.engine.putPage('people/team-only', {
        type: 'person', title: 'Team Only', compiled_truth: 'Internal.',
        frontmatter: { readable_by: ['member:alice'] },
      });

      const asAlice = await withCallerAccess(
        { identity: ['member:alice'], restricted: true, hidePrivate: true },
        () => put_page.handler(makeCtx({ remote: true }), {
          slug: 'notes/alice-note',
          content: md('Ref [[people/team-only]].'),
        }),
      ) as { dangling_links?: DanglingLinksAdvisory };
      expect(asAlice.dangling_links).toBeUndefined();

      const asBob = await withCallerAccess(
        { identity: ['member:bob'], restricted: true, hidePrivate: true },
        () => put_page.handler(makeCtx({ remote: true }), {
          slug: 'notes/bob-note',
          content: md('Ref [[people/team-only]].'),
        }),
      ) as { dangling_links?: DanglingLinksAdvisory };
      const asBobMissing = await withCallerAccess(
        { identity: ['member:bob'], restricted: true, hidePrivate: true },
        () => put_page.handler(makeCtx({ remote: true }), {
          slug: 'notes/bob-note-2',
          content: md('Ref [[people/nonexistent-bob]].'),
        }),
      ) as { dangling_links?: DanglingLinksAdvisory };
      expect(normalizeOracleShape(asBob.dangling_links, 'people/team-only'))
        .toEqual(normalizeOracleShape(asBobMissing.dangling_links, 'people/nonexistent-bob'));
    });

    test('ZERO EXISTENCE ORACLE: pageRelativeMarkdownSlugs private target, needs_rederive target, and writer_lint=true all hide private targets', async () => {
      // 1) Page-relative .md target points to a private page under wiki/concepts/hidden-rel
      await harness.engine.putPage('wiki/concepts/hidden-rel', {
        type: 'concept', title: 'Hidden Rel', compiled_truth: 'Secret.', frontmatter: { visibility: 'private' },
      });
      const relPriv = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'wiki/a/rel-probe-1',
        content: md('See [Hidden](concepts/hidden-rel.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const relMiss = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'wiki/a/rel-probe-2',
        content: md('See [Missing](concepts/missing-rel.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(normalizeOracleShape(relPriv.dangling_links, 'concepts/hidden-rel'))
        .toEqual(normalizeOracleShape(relMiss.dangling_links, 'concepts/missing-rel'));

      // Owner resolves wiki/concepts/hidden-rel cleanly via pageRelativeMarkdownSlugs!
      const relOwner = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'wiki/a/rel-owner',
        content: md('See [Hidden](concepts/hidden-rel.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(relOwner.dangling_links).toBeUndefined();

      // 2) Target marked in needs_rederive returns identical target_unavailable to missing slug
      const rederiveTarget = await harness.engine.putPage('people/rederive-target', {
        type: 'person', title: 'Rederive', compiled_truth: 'Pending.', frontmatter: {},
      });
      await harness.engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, reason) VALUES ('pages', $1, 'purge')`,
        [String(rederiveTarget.id)],
      );
      const resRederive = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/rederive-probe-1',
        content: md('Link [[people/rederive-target]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const resRederiveMiss = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/rederive-probe-2',
        content: md('Link [[people/rederive-missing]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(normalizeOracleShape(resRederive.dangling_links, 'people/rederive-target'))
        .toEqual(normalizeOracleShape(resRederiveMiss.dangling_links, 'people/rederive-missing'));

      // 3) writer.lint_on_put_page=true also has zero existence oracle for private targets
      await harness.engine.setConfig('writer.lint_on_put_page', 'true');
      const lintPriv = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/lint-priv',
        content: md('See [[wiki/concepts/hidden-rel]].'),
      }) as { writer_lint?: { error_count: number; top_findings: Array<{ validator: string; message: string }> } };
      const lintMiss = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/lint-miss',
        content: md('See [[wiki/concepts/no-such-page]].'),
      }) as { writer_lint?: { error_count: number; top_findings: Array<{ validator: string; message: string }> } };
      expect(lintPriv.writer_lint?.error_count).toBe(lintMiss.writer_lint?.error_count);
      expect(lintPriv.writer_lint?.top_findings).toEqual(lintMiss.writer_lint?.top_findings);

      // 4) writer.lint_on_put_page=true also has zero existence oracle for minTrust & needs_rederive targets
      const lowTrustLintPage = await harness.engine.putPage('people/low-trust-lint', {
        type: 'person',
        title: 'Low Trust Target',
        compiled_truth: 'External content.',
        frontmatter: { type: 'person', title: 'Low Trust Target' },
      }, { sourceId: 'default' });
      await harness.engine.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted' WHERE id = $1`, [lowTrustLintPage.id]);
      await seedOAuthClient('lint-trust-client', 'read write');
      const lintLowTrust = await put_page.handler(makeCtx({
        remote: true,
        auth: {
          token: 't-lint-trust',
          clientId: 'lint-trust-client',
          principal: { kind: 'oauth_client', id: 'lint-trust-client' },
          scopes: ['read', 'write'],
          minTrust: 'agent_written',
        },
      }), {
        slug: 'notes/lint-low-trust',
        content: md('See [[people/low-trust-lint]] and [[people/rederive-target]].'),
      }) as { writer_lint?: { error_count: number; by_validator: Record<string, number>; top_findings: unknown[] }; dangling_links?: DanglingLinksAdvisory };
      const lintMissingPair = await put_page.handler(makeCtx({
        remote: true,
        auth: {
          token: 't-lint-trust',
          clientId: 'lint-trust-client',
          principal: { kind: 'oauth_client', id: 'lint-trust-client' },
          scopes: ['read', 'write'],
          minTrust: 'agent_written',
        },
      }), {
        slug: 'notes/lint-missing-pair',
        content: md('See [[people/no-such-low]] and [[people/no-such-rederive]].'),
      }) as { writer_lint?: { error_count: number; by_validator: Record<string, number>; top_findings: unknown[] }; dangling_links?: DanglingLinksAdvisory };
      expect(lintLowTrust.writer_lint).toEqual(lintMissingPair.writer_lint);
      expect(lintLowTrust.dangling_links?.findings.map(f => f.target)).toEqual(['people/low-trust-lint', 'people/rederive-target']);
    });

    test('Round 1 review regressions: emoji UTF-16 mask, external URL wikilink, relative vs root dedup, strict validator uncapped, linear O(n) scan', async () => {
      // 1) Emoji UTF-16 offset safety: astral emoji before markdown link must not erase adjacent wikilink
      const emojiSave = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/emoji-links',
        content: md('😀😀😀 [site](https://example.org)[[people/missing-after-emoji]]'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(emojiSave.dangling_links?.findings.map(f => f.target)).toEqual(['people/missing-after-emoji']);

      // 2) External URL wrapped in wikilink syntax must not misparse scheme as qualified source
      const urlWiki = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/url-wiki',
        content: md('External [[https://example.org/wiki]] and [[mailto:test@example.org]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(urlWiki.dangling_links).toBeUndefined();

      // 3) Valid relative link must NOT conceal broken root-absolute link sharing same normalized tail
      await harness.engine.putPage('wiki/people/example', {
        type: 'person',
        title: 'Nested Example',
        compiled_truth: 'Nested under wiki/.',
        frontmatter: { type: 'person', title: 'Nested Example' },
      }, { sourceId: 'default' });
      const relVsRoot = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'wiki/review',
        content: md('Valid [relative](people/example.md) and broken [root](/people/example.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(relVsRoot.dangling_links?.findings.map(f => f.target)).toEqual(['people/example']);

      // 4) linkValidator strict mode is NOT truncated at 50 targets: 50 valid + 1 broken 51st is caught
      for (let i = 1; i <= 50; i++) {
        await harness.engine.putPage(`concepts/item-${i}`, {
          type: 'concept',
          title: `Item ${i}`,
          compiled_truth: 'Ok.',
          frontmatter: { type: 'concept', title: `Item ${i}` },
        }, { sourceId: 'default' });
      }
      const fiftyOneLinks = [
        ...Array.from({ length: 50 }, (_, i) => `- [Item ${i + 1}](concepts/item-${i + 1}.md)`),
        '- [Broken 51](concepts/broken-51.md)',
      ].join('\n');
      const strictFindings = await linkValidator.validate({
        slug: 'notes/strict-51',
        type: 'concept',
        compiledTruth: fiftyOneLinks,
        timeline: '',
        frontmatter: {},
        engine: harness.engine,
        sourceId: 'default',
      });
      expect(strictFindings.some(f => f.severity === 'error' && f.message.includes('concepts/broken-51'))).toBe(true);

      // 5) Adversarial unclosed-bracket line scans linearly without backtracking stall
      const adversarialLine = '['.repeat(20_000) + ' [[people/after-brackets]]';
      const nestedBrackets = '[a[b[c'.repeat(5_000) + ' [[people/after-brackets]]';
      expect(extractInternalLinkTargets('notes/linear-scan', adversarialLine).targets.map(t => t.target)).toEqual(['people/after-brackets']);
      expect(extractInternalLinkTargets('notes/linear-scan', nestedBrackets).targets.map(t => t.target)).toEqual(['people/after-brackets']);
      const advSave = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/linear-scan',
        content: md('[unclosed '.repeat(200) + '[[people/after-brackets]]'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(advSave.dangling_links?.findings.map(f => f.target)).toEqual(['people/after-brackets']);
    });

    test('Round 1 review regressions: global_basename + dir path-suffix wikilinks honor caller visibility', async () => {
      await harness.engine.setConfig('link_resolution.global_basename', 'true');
      await harness.engine.putPage('people/alice-example', {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: 'Public profile.',
        frontmatter: { type: 'person', title: 'Alice Example' },
      }, { sourceId: 'default' });
      await harness.engine.putPage('people/secret-example', {
        type: 'person',
        title: 'Secret Example',
        compiled_truth: 'Private profile.',
        frontmatter: { type: 'person', title: 'Secret Example', visibility: 'private' },
      }, { sourceId: 'default' });
      await harness.engine.putPage('llm-wiki/entities/ai-3-0', {
        type: 'concept',
        title: 'AI 3.0',
        compiled_truth: 'Public nested concept.',
        frontmatter: { type: 'concept', title: 'AI 3.0' },
      }, { sourceId: 'default' });
      await harness.engine.putPage('llm-wiki/entities/secret-3-0', {
        type: 'concept',
        title: 'Secret 3.0',
        compiled_truth: 'Private nested concept.',
        frontmatter: { type: 'concept', title: 'Secret 3.0', visibility: 'private' },
      }, { sourceId: 'default' });

      // Readable bare basename + readable dir path-suffix resolve cleanly (no false dangling warning)
      const okSave = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/basename-ok',
        content: md('Mentions [[alice-example]] and [[entities/ai-3-0]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(okSave.dangling_links).toBeUndefined();

      // Private basename + private dir path-suffix stay hidden to remote caller (zero oracle)
      const privBase = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/basename-priv',
        content: md('Mentions [[secret-example]] and [[entities/secret-3-0]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const missBase = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/basename-miss',
        content: md('Mentions [[absent-example]] and [[entities/absent-3-0]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(privBase.dangling_links?.findings.map(f => f.target)).toEqual(['secret-example', 'entities/secret-3-0']);
      expect(missBase.dangling_links?.findings.map(f => f.target)).toEqual(['absent-example', 'entities/absent-3-0']);
      expect(privBase.dangling_links?.code).toBe('target_unavailable');
    });

    test('Round 1 review regressions: write-only token, requester-scope gate, memberFloorScope, held fact rows, redaction, safe fix source, and audience dedup', async () => {
      // 1) Operation-bound write-only credential (allowedOperations: ['put_page'], no get_page) omits dangling_links completely
      await harness.engine.putPage('people/existing-public', {
        type: 'person',
        title: 'Existing Public',
        compiled_truth: 'Visible.',
        frontmatter: { type: 'person', title: 'Existing Public' },
      }, { sourceId: 'default' });
      await seedOAuthClient('write-only-client', 'write');
      const writeOnlyRes = await put_page.handler(makeCtx({
        remote: true,
        auth: {
          token: 'test',
          clientId: 'write-only-client',
          principal: { kind: 'oauth_client', id: 'write-only-client' },
          scopes: ['write'],
          allowedOperations: ['put_page'],
        },
      }), {
        slug: 'notes/write-only-probe',
        content: md('Link [[people/existing-public]] and [[people/missing-one]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(writeOnlyRes.dangling_links).toBeUndefined();

      // 2) No raw authored href/fragment echoed + secret redaction + safe fix source_id on out-of-scope source
      await harness.engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ('restricted-src', 'Restricted', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`,
      );
      await seedOAuthClient('scoped-client', 'read write');
      const safeShape = await put_page.handler(makeCtx({
        remote: true,
        auth: {
          token: 'test',
          clientId: 'scoped-client',
          principal: { kind: 'oauth_client', id: 'scoped-client' },
          scopes: ['read', 'write'],
          allowedSources: ['default'],
          sourceId: 'default',
        },
      }), {
        slug: 'notes/safe-shape',
        content: md('Out of scope [[restricted-src:people/secret]] and frag [link](people/missing-frag.md#frag-' + ['sk', 'proj', 'abcd'.repeat(8)].join('-') + ').'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(safeShape.dangling_links).toBeDefined();
      const serialized = JSON.stringify(safeShape.dangling_links);
      expect(serialized).not.toContain('frag-sk');
      expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(4096);
      for (const f of safeShape.dangling_links!.findings) {
        expect('raw' in (f as unknown as Record<string, unknown>)).toBe(false);
      }
      // Out-of-scope first finding must NOT offer find_pages against restricted-src (would permission_denied).
      expect((safeShape.dangling_links!.fix.mcp?.arguments as Record<string, unknown>)?.source_id).toBe('default');

      // 3) memberFloorScope hides another member's personal source on federated default writes
      await harness.engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ('personal-alice', 'Alice Personal', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`,
      );
      await harness.engine.executeRaw(
        `INSERT INTO access_members (id, display_name) VALUES ('alice', 'Alice'), ('bob', 'Bob') ON CONFLICT (id) DO NOTHING`,
      );
      await harness.engine.executeRaw(
        `INSERT INTO access_member_sources (member_id, source_id) VALUES ('alice', 'personal-alice') ON CONFLICT DO NOTHING`,
      );
      await harness.engine.putPage('people/alice-dm-target', {
        type: 'person',
        title: 'Alice DM Target',
        compiled_truth: 'In Alice personal source.',
        frontmatter: { type: 'person', title: 'Alice DM Target' },
      }, { sourceId: 'personal-alice' });

      await seedOAuthClient('bob-floor-client', 'read write');
      await bindCredential(harness.engine, { kind: 'client', id: 'bob-floor-client' }, { member: 'bob' });
      const bobProbeExist = await withCallerAccess(
        { identity: ['member:bob'], restricted: true, hidePrivate: true, owner: false, privateReadableSources: [] },
        async () => await put_page.handler(makeCtx({
          remote: true,
          sourceId: 'default',
          localFederatedSourceIds: ['default', 'personal-alice'],
          auth: {
            token: 't-bob-floor',
            clientId: 'bob-floor-client',
            principal: { kind: 'oauth_client', id: 'bob-floor-client' },
            scopes: ['read', 'write'],
            hasSourceGrant: false,
          },
        }), {
          slug: 'notes/bob-personal-probe-1',
          content: md('Probe [[personal-alice:people/alice-dm-target]].'),
        }) as { dangling_links?: DanglingLinksAdvisory },
      );
      const bobProbeMiss = await withCallerAccess(
        { identity: ['member:bob'], restricted: true, hidePrivate: true, owner: false, privateReadableSources: [] },
        async () => await put_page.handler(makeCtx({
          remote: true,
          sourceId: 'default',
          localFederatedSourceIds: ['default', 'personal-alice'],
          auth: {
            token: 't-bob-floor',
            clientId: 'bob-floor-client',
            principal: { kind: 'oauth_client', id: 'bob-floor-client' },
            scopes: ['read', 'write'],
            hasSourceGrant: false,
          },
        }), {
          slug: 'notes/bob-personal-probe-2',
          content: md('Probe [[personal-alice:people/alice-dm-nonexistent]].'),
        }) as { dangling_links?: DanglingLinksAdvisory },
      );
      expect(normalizeOracleShape(bobProbeExist.dangling_links, 'people/alice-dm-target'))
        .toEqual(normalizeOracleShape(bobProbeMiss.dangling_links, 'people/alice-dm-nonexistent'));

      // 4) Unbound credential on multi-person brain (requesterScopeRefuses) omits dangling_links
      await seedOAuthClient('unbound-new-client', 'read write');
      await harness.engine.setConfig('access.serves', 'several');
      await harness.engine.setConfig('access.serves_since', '2020-01-01T00:00:00Z');
      const servesPolicy = await readServesPolicy(harness.engine);
      expect(servesPolicy.several).toBe(true);
      expect(servesPolicy.enforce).toBe(true);
      expect(servesPolicy.since).not.toBeNull();
      const unboundRes = await withCallerAccess(
        {
          identity: [],
          restricted: true,
          hidePrivate: true,
          owner: false,
          privateReadableSources: [],
          remotePolicy: { privacyRelaxed: false, restricted: true, serves: servesPolicy, servesUnknown: false },
        },
        async () => await put_page.handler(makeCtx({
          remote: true,
          transport: 'http',
          auth: {
            token: 't-unbound',
            clientId: 'unbound-new-client',
            principal: { kind: 'oauth_client', id: 'unbound-new-client' },
            scopes: ['read', 'write'],
            readsUnscoped: false,
            createdAt: Math.floor(Date.now() / 1000),
          },
        }), {
          slug: 'notes/unbound-probe',
          content: md('Link [[people/missing-unbound]].'),
        }) as { dangling_links?: DanglingLinksAdvisory },
      );
      expect(unboundRes.dangling_links).toBeUndefined();

      // 5) Session dedup isolates different effective caller audiences (on_behalf_of) and skips idempotent replays
      const dedup = createSessionAdvisoryDedup();
      const sharedResp = {
        slug: 'notes/shared-audience',
        source_id: 'default',
        dangling_links: {
          code: 'target_unavailable' as const,
          findings: [{
            code: 'target_unavailable' as const,
            target: 'people/missing-aud',
            syntax: 'wikilink' as const,
            line: 1,
            message: 'Target "people/missing-aud" is unavailable.',
          }],
          total: 1,
          truncated_count: 0,
          targets_checked: 1,
          message: 'Page saved; 1 link target is unavailable.',
          fix: { why: 'w', argv: ['gbrain'], consent: [], actor: 'agent' as const, requires_exclusive: false },
        },
      };
      const scopeAudA = 'audience:alice';
      const scopeAudB = 'audience:bob';
      // Audience A first call -> shown and recorded under Audience A
      const audA1 = dedup.filterWriteResponse(sharedResp, {
        principal: 'oauth_client:shared-bot',
        callerAccessKey: scopeAudA,
        sessionId: 'sess-shared',
        sourceId: 'default',
        slug: 'notes/shared-audience',
      });
      expect(audA1.dangling_links?.findings).toHaveLength(1);
      // Audience B on SAME principal + session -> NOT suppressed by Audience A
      const audB1 = dedup.filterWriteResponse(sharedResp, {
        principal: 'oauth_client:shared-bot',
        callerAccessKey: scopeAudB,
        sessionId: 'sess-shared',
        sourceId: 'default',
        slug: 'notes/shared-audience',
      });
      expect(audB1.dangling_links?.findings).toHaveLength(1);
      // Idempotent replay for Audience A -> NOT suppressed (dropped-response retry still receives warning)
      const audAReplay = dedup.filterWriteResponse({ ...sharedResp, replayed: true }, {
        principal: 'oauth_client:shared-bot',
        callerAccessKey: scopeAudA,
        sessionId: 'sess-shared',
        sourceId: 'default',
        slug: 'notes/shared-audience',
      });
      expect(audAReplay.dangling_links?.findings).toHaveLength(1);
    });

    test('Round 1 review regressions: held fact row inside facts fence (heldRowsForCaller omitRows) never leaks link target', async () => {
      // Seed a real GST-2891 held restatement page:
      // 1) Local owner creates a confirmed private fact row containing [[people/held-fact-secret-target]].
      // 2) Remote writer calls remember with the same claim, creating a world fence row held private pending owner accept.
      // 3) Remote edit touching unrelated public intro must omit the held row via heldRowsForCaller and never leak the target.
      const remember = op('remember');
      const get_page = op('get_page');
      const secretClaim = 'Confidential link [[people/held-fact-secret-target]]';
      const table = renderFactsTable([
        { rowNum: 1, claim: 'Public baseline fact.', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true } as any,
        { rowNum: 2, claim: secretClaim, kind: 'fact', confidence: 1, visibility: 'private', notability: 'medium', active: true } as any,
      ]);
      const factsMd = md(`Public intro.\n\n## Facts\n\n${table}\n`);
      await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/held-facts-page',
        content: factsMd,
      });
      // Promote seeded facts to user_confirmed so remote restatement triggers the GST-2891 widening hold.
      const seededFactIds = await harness.engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = 'notes/held-facts-page'`,
      );
      expect(seededFactIds.length).toBe(2);
      for (const r of seededFactIds) {
        await harness.engine.transaction(tx =>
          withCoordinatedWrite(tx, ['default'], () =>
            withTrustPromotion(tx, 'user_confirmed', () =>
              tx.executeRaw(`UPDATE facts SET trust_tier = 'user_confirmed' WHERE id = $1`, [r.id]),
            ),
            TEST_WRITE_ATTRIBUTION,
          ),
        );
      }

      // Remote caller restates the private claim as world -> creates held row 3 in Markdown while stored private in facts.
      await remember.handler(makeCtx({ remote: true }), {
        fact: secretClaim,
        provenance: 'chat',
        entity: 'notes/held-facts-page',
      });

      // Verify the GST-2891 held row is genuinely present in Markdown and omitted by heldRowsForCaller + get_page.
      const beforePage = await harness.engine.getPage('notes/held-facts-page', { sourceId: 'default' });
      expect(beforePage?.compiled_truth).toContain('| 3 | ' + secretClaim + ' |');
      const heldBefore = await heldRowsForCaller(harness.engine, true, {
        sourceId: 'default',
        slug: 'notes/held-facts-page',
        compiled_truth: beforePage!.compiled_truth,
        timeline: beforePage!.timeline,
      });
      expect(heldBefore?.has(3)).toBe(true);
      const remoteView = await get_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/held-facts-page',
        include_content: true,
      }) as { content?: string; revision: string };
      expect(remoteView.content ?? '').not.toContain('held-fact-secret-target');

      // Remote edit touching public intro must NOT leak the held row's unavailable wikilink target.
      const edited = await edit_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/held-facts-page',
        expected_revision: remoteView.revision,
        edits: [{ old_text: 'Public intro.', new_text: 'Updated public intro.' }],
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(edited.dangling_links).toBeUndefined();

      // Confirm row 3 remained held after edit_page (test was not vacuous).
      const afterPage = await harness.engine.getPage('notes/held-facts-page', { sourceId: 'default' });
      const heldAfter = await heldRowsForCaller(harness.engine, true, {
        sourceId: 'default',
        slug: 'notes/held-facts-page',
        compiled_truth: afterPage!.compiled_truth,
        timeline: afterPage!.timeline,
      });
      expect(heldAfter?.has(3)).toBe(true);
    });

    test('Round 2 review regressions: source_id secret redaction, O(n) unclosed links, and strict linkValidator basename/suffix/alias parity', async () => {
      // 1) Credential in wikilink source-prefix position never escapes into findings[].source_id or message
      const stripeTok = ['sk', 'live', '51FakeSyntheticTokenAbCdEfGhIjKl'].join('_');
      const ghTok = 'ghp_' + 'abcd1234'.repeat(4) + 'efgh';
      const slackLowerTok = ['xoxb', '11111' + '22222', '33333' + '44444', 'abcde'].join('-'); // 32 chars, lowercase + hyphens
      const credRes = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/source-id-redaction',
        content: md([
          `One [[${stripeTok}:people/missing-1]].`,
          `Two [[${ghTok}:people/missing-2]].`,
          `Three [[${slackLowerTok}:people/missing-3]].`,
        ].join('\n')),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(credRes.dangling_links).toBeDefined();
      const serialized = JSON.stringify(credRes.dangling_links);
      expect(serialized).not.toContain(stripeTok);
      expect(serialized).not.toContain(ghTok);
      expect(serialized).not.toContain(slackLowerTok);
      for (const f of credRes.dangling_links!.findings) {
        expect(f.source_id).toBeUndefined();
      }

      // 2) Adversarial unclosed markdown links & backticks stay strictly linear O(n)
      const t0 = performance.now();
      const unclosedParen = extractInternalLinkTargets('notes/a', '[a]('.repeat(20_000));
      const unclosedNested = extractInternalLinkTargets('notes/a', '[a](('.repeat(10_000) + ')');
      const unclosedTicks = extractInternalLinkTargets('notes/a', '` '.repeat(20_000));
      const elapsedMs = performance.now() - t0;
      expect(unclosedParen.targets).toHaveLength(0);
      expect(unclosedNested.targets).toHaveLength(0);
      expect(unclosedTicks.targets).toHaveLength(0);
      expect(elapsedMs).toBeLessThan(250);

      // 3) Strict linkValidator honors global_basename, dirPathSuffix, and slug_aliases without false errors
      await harness.engine.setConfig('link_resolution.global_basename', 'true');
      await harness.engine.putPage('people/alice-example', {
        type: 'person', title: 'Alice Example', compiled_truth: 'Alice.',
      });
      await harness.engine.putPage('docs/sub/guide-example', {
        type: 'concept', title: 'Guide', compiled_truth: 'Guide.',
      });
      await harness.engine.putPage('people/renamed-canonical', {
        type: 'person', title: 'Renamed', compiled_truth: 'Canonical.',
      });
      await harness.engine.executeRaw(
        `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'people/old-alias', 'people/renamed-canonical') ON CONFLICT DO NOTHING`,
      );
      const strictFindings = await linkValidator.validate({
        engine: harness.engine,
        slug: 'notes/strict-parity',
        compiledTruth: 'See [[Alice Example]], [[sub/guide-example]], and [[people/old-alias]].',
        timeline: '',
        sourceId: 'default',
      } as any);
      expect(strictFindings.filter(f => f.severity === 'error')).toHaveLength(0);
    });

    test('Round 2 review regressions: hard 500ms timeout, privatePages write grant, aliases + cross-source fallback, 30+ substring siblings, real replay & safe dedup fix', async () => {
      // 1) global_basename resolves exact basename past 30 earlier substring siblings
      await harness.engine.setConfig('link_resolution.global_basename', 'true');
      await harness.engine.putPage('people/alice-example', {
        type: 'person', title: 'Alice Example', compiled_truth: 'Alice.',
      });
      for (let i = 0; i < 30; i++) {
        const idx = String(i).padStart(2, '0');
        await harness.engine.putPage(`meetings/a${idx}-alice-example-sync`, {
          type: 'meeting', title: `Sync ${idx}`, compiled_truth: 'Meeting.',
        });
      }
      const pastSiblings = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/past-30-siblings',
        content: md('See [[alice-example]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(pastSiblings.dangling_links).toBeUndefined();

      // 2) Live slug_aliases: resolves when canonical target is visible, zero oracle when canonical target is private
      await harness.engine.putPage('people/canonical-public', {
        type: 'person', title: 'Canonical Public', compiled_truth: 'Public.',
      });
      await harness.engine.putPage('people/canonical-private', {
        type: 'person', title: 'Canonical Private', compiled_truth: 'Private.', frontmatter: { visibility: 'private' },
      });
      await harness.engine.executeRaw(
        `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'people/old-pub', 'people/canonical-public'), ('default', 'people/old-priv', 'people/canonical-private') ON CONFLICT DO NOTHING`,
      );
      const aliasPub = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/alias-pub-check',
        content: md('See [[people/old-pub]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(aliasPub.dangling_links).toBeUndefined();
      const aliasPriv = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/alias-priv-check',
        content: md('See [[people/old-priv]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const aliasMiss = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/alias-miss-check',
        content: md('See [[people/old-never]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(normalizeOracleShape(aliasPriv.dangling_links, 'people/old-priv'))
        .toEqual(normalizeOracleShape(aliasMiss.dangling_links, 'people/old-never'));

      // 3) privatePages grant on remote non-owner write matches get_page visibility
      const privReadGrantRes = await withCallerAccess(
        { identity: ['member:alice'], restricted: false, hidePrivate: true, owner: false, privateReadableSources: [] },
        async () => await put_page.handler(makeCtx({
          remote: true,
          auth: {
            token: 'test',
            clientId: 'priv-read-client',
            scopes: ['read', 'write'],
            privatePages: { mode: 'granted_sources', sources: ['default'] },
          },
        }), {
          slug: 'notes/priv-grant-write',
          content: md('Link [[people/canonical-private]].'),
        }) as { dangling_links?: DanglingLinksAdvisory },
      );
      expect(privReadGrantRes.dangling_links).toBeUndefined();

      // 4) Cross-source default-source fallback on a federated secondary source
      await harness.engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ('secondary', 'Secondary', '{"federated":true}'::jsonb) ON CONFLICT (id) DO NOTHING`,
      );
      await harness.engine.setConfig('link_resolution.cross_source', 'true');
      const crossFallbackRes = await put_page.handler(makeCtx({
        remote: true,
        sourceId: 'secondary',
        localFederatedSourceIds: ['secondary', 'default'],
      }), {
        slug: 'notes/cross-fallback',
        source_id: 'secondary',
        content: md('Ref [[people/canonical-public]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(crossFallbackRes.dangling_links).toBeUndefined();

      // 5) Hard 500ms wall-clock deadline: stalled read does not hang committed write reply
      let releaseStall!: () => void;
      const stallGate = new Promise<void>(resolve => { releaseStall = resolve; });
      let stallReadDone: Promise<unknown> = Promise.resolve();
      const stalledEngine = Object.create(harness.engine) as BrainEngine;
      stalledEngine.getPage = async (...args: Parameters<BrainEngine['getPage']>) => {
        if (args[0] === 'notes/stalled-advisory') {
          const p = stallGate.then(() => null);
          stallReadDone = p;
          return p;
        }
        return harness.engine.getPage(...args);
      };
      const seedStalled = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/stalled-advisory',
        content: md('Broken [[people/missing-stalled]].'),
      }) as { revision: string };
      const { danglingLinksForCommittedWrite } = await import('../src/core/persistence/page-advisories.ts');
      const tStart = performance.now();
      try {
        const timedOut = await danglingLinksForCommittedWrite(
          { ...makeCtx({ remote: true }), engine: stalledEngine },
          { state: 'committed', operation: 'put_page', source_id: 'default', slug: 'notes/stalled-advisory', outcome: { revision: seedStalled.revision }, intent: null },
        );
        const stallElapsed = performance.now() - tStart;
        expect(timedOut).toBeUndefined();
        expect(stallElapsed).toBeLessThan(1100);
      } finally {
        releaseStall();
        await stallReadDone.catch(() => undefined);
        // Drain the timed-out background scan's .finally() microtasks (getPage returned null -> immediate exit, 0 follow-up DB calls).
        await new Promise(resolve => setImmediate(resolve));
      }

      // 6) Real prepared.prior idempotent replay through dispatchToolCall is NOT suppressed by SessionAdvisoryDedup
      const dedup = createSessionAdvisoryDedup();
      const replayReqId = randomUUID();
      const firstCall = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/real-replay-test',
        content: md('Link [[people/missing-real-replay]].'),
        request_id: replayReqId,
      }, { remote: true, transport: 'http', sessionId: 'sess-replay', sourceId: 'default', advisoryDedup: dedup });
      const firstJson = JSON.parse(firstCall.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(firstJson.dangling_links?.findings.map(f => f.target)).toEqual(['people/missing-real-replay']);

      const replayCall = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/real-replay-test',
        content: md('Link [[people/missing-real-replay]].'),
        request_id: replayReqId,
      }, { remote: true, transport: 'http', sessionId: 'sess-replay', sourceId: 'default', advisoryDedup: dedup });
      const replayJson = JSON.parse(replayCall.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(replayJson.dangling_links?.findings.map(f => f.target)).toEqual(['people/missing-real-replay']);

      // 7) SessionAdvisoryDedup rebuild preserves canReadSource so fix never targets out-of-scope source
      const dedupSafe = createSessionAdvisoryDedup();
      const restrictedAuth = {
        token: 'test',
        clientId: 'scoped-dedup-client',
        scopes: ['read', 'write'],
        sourceId: 'default',
        allowedSources: ['default'],
      };
      const stand1 = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/dedup-safe-fix',
        content: md('Standing [[people/standing-miss]].'),
      }, { remote: true, transport: 'http', sessionId: 'sess-safe-fix', sourceId: 'default', auth: restrictedAuth as any, advisoryDedup: dedupSafe });
      const stand1Json = JSON.parse(stand1.content.map(c => c.text).join('\n')) as { revision: string; dangling_links?: DanglingLinksAdvisory };
      expect(stand1Json.dangling_links?.findings.map(f => f.target)).toEqual(['people/standing-miss']);

      const stand2 = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/dedup-safe-fix',
        content: md('Standing [[people/standing-miss]] and new [[secret-src:people/out-of-scope-miss]].'),
        expected_revision: stand1Json.revision,
      }, { remote: true, transport: 'http', sessionId: 'sess-safe-fix', sourceId: 'default', auth: restrictedAuth as any, advisoryDedup: dedupSafe });
      const stand2Json = JSON.parse(stand2.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(stand2Json.dangling_links?.findings.map(f => f.target)).toEqual(['people/out-of-scope-miss']);
      expect((stand2Json.dangling_links?.fix.mcp?.arguments as Record<string, unknown>)?.source_id).toBe('default');
    });

    test('Pass 3 Captain waiver regressions: multi-member on_behalf_of boundIdentity, quarantined origin skip, 4-scan cap, upfront maxChars, readOnly access parity, markdown aliases, federated || fallback, missing revision, shown-only dedup, dedup fail-open', async () => {
      const {
        applySessionAdvisoryDedup,
        danglingLinksForCommittedWrite,
        MAX_INFLIGHT_ADVISORIES_PER_ENGINE,
      } = await import('../src/core/persistence/page-advisories.ts');

      // 1) Multi-member on_behalf_of (access.identity = []) still drops other members' personal sources via boundIdentity
      await harness.engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ('personal-alice-p3', 'Alice P3', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`,
      );
      await harness.engine.executeRaw(
        `INSERT INTO access_members (id, display_name) VALUES ('alice', 'Alice'), ('bob', 'Bob'), ('carol', 'Carol') ON CONFLICT (id) DO NOTHING`,
      );
      await harness.engine.executeRaw(
        `INSERT INTO access_member_sources (member_id, source_id) VALUES ('alice', 'personal-alice-p3') ON CONFLICT DO NOTHING`,
      );
      await harness.engine.putPage('people/alice-p3-secret', {
        type: 'person', title: 'Alice P3 Secret', compiled_truth: 'Private DM.',
      }, { sourceId: 'personal-alice-p3' });
      await seedOAuthClient('bob-multi-aud-client', 'read write');
      await bindCredential(harness.engine, { kind: 'client', id: 'bob-multi-aud-client' }, { member: 'bob' });

      const multiAudienceAccess = {
        identity: [] as string[],
        audience: ['member:bob', 'member:carol'] as any,
        audienceIdentities: [['member:bob'], ['member:carol']],
        restricted: true,
        hidePrivate: true,
        owner: false,
        privateReadableSources: [] as string[],
      };
      const multiCtx = () => makeCtx({
        remote: true,
        transport: 'http',
        sourceId: 'default',
        localFederatedSourceIds: ['default', 'personal-alice-p3'],
        auth: {
          token: 't-bob-multi',
          clientId: 'bob-multi-aud-client',
          principal: { kind: 'oauth_client', id: 'bob-multi-aud-client' },
          scopes: ['read', 'write'],
          hasSourceGrant: false,
        },
      });
      const multiExist = await withCallerAccess(multiAudienceAccess, async () =>
        await put_page.handler(multiCtx(), {
          slug: 'notes/multi-aud-probe-1',
          content: md('Probe [[personal-alice-p3:people/alice-p3-secret]].'),
        }) as { dangling_links?: DanglingLinksAdvisory },
      );
      const multiMiss = await withCallerAccess(multiAudienceAccess, async () =>
        await put_page.handler(multiCtx(), {
          slug: 'notes/multi-aud-probe-2',
          content: md('Probe [[personal-alice-p3:people/alice-p3-never]].'),
        }) as { dangling_links?: DanglingLinksAdvisory },
      );
      expect(normalizeOracleShape(multiExist.dangling_links, 'people/alice-p3-secret'))
        .toEqual(normalizeOracleShape(multiMiss.dangling_links, 'people/alice-p3-never'));

      // 2) Remote admin / memory_confirm receipts NEVER auto-scan a quarantined origin page body
      const qSeed = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/quarantined-origin-p3',
        content: md('Hidden link [[people/quarantined-origin-leak]].'),
      }) as { revision: string };
      await harness.engine.executeRaw(
        `UPDATE pages SET frontmatter = coalesce(frontmatter, '{}'::jsonb) || '{"quarantine":{"reason":"cloudflare","detail":"interstitial","assessed_at":"2026-12-06T00:00:00Z"}}'::jsonb WHERE source_id = 'default' AND slug = 'notes/quarantined-origin-p3'`,
      );
      const qRow = await harness.engine.getPage('notes/quarantined-origin-p3', { sourceId: 'default' });
      expect(Boolean(qRow?.frontmatter && 'quarantine' in qRow.frontmatter)).toBe(true);
      const qRev = qRow!.knowledge_revision;
      const remoteAdminOnQuarantinedOrigin = await danglingLinksForCommittedWrite(
        makeCtx({
          remote: true,
          auth: { token: 't-admin', clientId: 'admin-client', scopes: ['read', 'write', 'admin', 'memory:confirm'] },
        }),
        { state: 'committed', operation: 'put_page', source_id: 'default', slug: 'notes/quarantined-origin-p3', outcome: { revision: qRev }, intent: null },
      );
      expect(remoteAdminOnQuarantinedOrigin).toBeUndefined();
      // Trusted local CLI can still inspect quarantined origins (proves revision matched and remote test is non-vacuous).
      const localOnQuarantinedOrigin = await danglingLinksForCommittedWrite(
        makeCtx({ remote: false }),
        { state: 'committed', operation: 'put_page', source_id: 'default', slug: 'notes/quarantined-origin-p3', outcome: { revision: qRev }, intent: null },
      );
      expect(localOnQuarantinedOrigin?.findings.map(f => f.target)).toEqual(['people/quarantined-origin-leak']);

      // 3) Per-engine 4-scan concurrency cap drops the 5th concurrent scan immediately with 0 DB calls
      const capSeed = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/cap-target-p3',
        content: md('Link [[people/missing-cap-p3]].'),
      }) as { revision: string };
      const releases: Array<() => void> = [];
      let capGetPageCalls = 0;
      let onAllCapEntered!: () => void;
      const allCapEntered = new Promise<void>(resolve => { onAllCapEntered = resolve; });
      const capEngine = Object.create(harness.engine) as BrainEngine;
      capEngine.getPage = async (...args: Parameters<BrainEngine['getPage']>) => {
        if (args[0] === 'notes/cap-target-p3') {
          capGetPageCalls++;
          if (capGetPageCalls === MAX_INFLIGHT_ADVISORIES_PER_ENGINE) onAllCapEntered();
          await new Promise<void>(resolve => { releases.push(resolve); });
        }
        return harness.engine.getPage(...args);
      };
      const rowCap = { state: 'committed' as const, operation: 'put_page' as const, source_id: 'default', slug: 'notes/cap-target-p3', outcome: { revision: capSeed.revision }, intent: null };
      const ctxCap = { ...makeCtx({ remote: true }), engine: capEngine };
      const inflight = Array.from({ length: MAX_INFLIGHT_ADVISORIES_PER_ENGINE }, () =>
        danglingLinksForCommittedWrite(ctxCap, rowCap),
      );
      try {
        await allCapEntered;
        expect(capGetPageCalls).toBe(MAX_INFLIGHT_ADVISORIES_PER_ENGINE);
        const t5 = performance.now();
        const fifth = await danglingLinksForCommittedWrite(ctxCap, rowCap);
        expect(fifth).toBeUndefined();
        expect(performance.now() - t5).toBeLessThan(100);
        expect(capGetPageCalls).toBe(MAX_INFLIGHT_ADVISORIES_PER_ENGINE);
      } finally {
        for (const r of releases) r();
        await Promise.all(inflight);
      }

      // 4) Upfront maxChars slice bounds huge single-line bodies AND still finds early links
      const hugeLine = 'See [[people/early-before-cap]] ' + 'x'.repeat(2_000_000);
      const tSlice = performance.now();
      const sliced = extractInternalLinkTargets('notes/huge', hugeLine, { maxChars: 64 * 1024 });
      expect(performance.now() - tSlice).toBeLessThan(100);
      expect(sliced.targetsCapped).toBe(true);
      expect(sliced.targets.map(t => t.target)).toEqual(['people/early-before-cap']);

      // 5) Reconstructed readOnly=true CallerAccess honors owner_reads_restricted on synchronous writes
      await harness.engine.executeRaw(`INSERT INTO access_members (id, display_name) VALUES ('owner-p3', 'Owner P3') ON CONFLICT (id) DO NOTHING`);
      await setOwner(harness.engine, 'owner-p3');
      await harness.engine.setConfig('access.owner_reads_restricted', '1');
      await harness.engine.putPage('people/bob-only-p3', {
        type: 'person',
        title: 'Bob Only',
        compiled_truth: 'Restricted to Bob.',
        frontmatter: { readable_by: ['member:bob'] },
      });
      // Verify non-vacuous: with owner_reads_restricted off, owner cannot read bob-only page; with it on, owner resolves it cleanly.
      await seedOAuthClient('owner-p3-client', 'read write');
      await bindCredential(harness.engine, { kind: 'client', id: 'owner-p3-client' }, { member: 'owner-p3' });
      const ownerReadOnlyParity = await withCallerAccess(
        {
          identity: ['member:owner-p3'],
          restricted: true,
          hidePrivate: false,
          owner: true,
          lineage: false,
          ownerReadsRestricted: false,
          privateReadableSources: [],
        },
        async () => await put_page.handler(makeCtx({
          remote: true,
          transport: 'http',
          auth: {
            token: 'test',
            clientId: 'owner-p3-client',
            principal: { kind: 'oauth_client', id: 'owner-p3-client' },
            scopes: ['read', 'write'],
          },
        }), {
          slug: 'notes/owner-restricted-ref',
          content: md('Link [[people/bob-only-p3]].'),
        }) as { dangling_links?: DanglingLinksAdvisory },
      );
      expect(ownerReadOnlyParity.dangling_links).toBeUndefined();

      // 6) Markdown links resolve through live slug_aliases (and preserve zero oracle for private canonical targets)
      await harness.engine.putPage('people/md-alias-public', {
        type: 'person', title: 'MD Public', compiled_truth: 'Public.',
      });
      await harness.engine.putPage('people/md-alias-private', {
        type: 'person', title: 'MD Private', compiled_truth: 'Private.', frontmatter: { visibility: 'private' },
      });
      await harness.engine.executeRaw(
        `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'people/md-old-pub', 'people/md-alias-public'), ('default', 'people/md-old-priv', 'people/md-alias-private') ON CONFLICT DO NOTHING`,
      );
      const mdAliasPub = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/md-alias-pub-check',
        content: md('See [Old Public](people/md-old-pub.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(mdAliasPub.dangling_links).toBeUndefined();
      const mdAliasPriv = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/md-alias-priv-check',
        content: md('See [Old Private](people/md-old-priv.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const mdAliasMiss = await put_page.handler(makeCtx({ remote: true }), {
        slug: 'notes/md-alias-miss-check',
        content: md('See [Never](people/md-old-never.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(normalizeOracleShape(mdAliasPriv.dangling_links, 'people/md-old-priv'))
        .toEqual(normalizeOracleShape(mdAliasMiss.dangling_links, 'people/md-old-never'));

      // 7) Federated secondary source resolves default-source fallback even when link_resolution.cross_source is off (|| parity)
      await harness.engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ('fed-sec-p3', 'Fed Sec P3', '{"federated":true}'::jsonb) ON CONFLICT (id) DO NOTHING`,
      );
      await harness.engine.setConfig('link_resolution.cross_source', 'false');
      const fedOnlyRes = await put_page.handler(makeCtx({
        remote: true,
        sourceId: 'fed-sec-p3',
        localFederatedSourceIds: ['fed-sec-p3', 'default'],
      }), {
        slug: 'notes/fed-only-fallback',
        source_id: 'fed-sec-p3',
        content: md('See [Public](people/md-alias-public.md).'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(fedOnlyRes.dangling_links).toBeUndefined();

      // 8) Missing row.outcome.revision (e.g. duplicate-content no-op) returns undefined instead of scanning unrelated later page
      const missingRevRes = await danglingLinksForCommittedWrite(
        makeCtx({ remote: false }),
        { state: 'committed', operation: 'put_page', source_id: 'default', slug: 'notes/cap-target-p3', outcome: { duplicate_revision: capSeed.revision }, intent: null },
      );
      expect(missingRevRes).toBeUndefined();

      // 9) Opus hardening #1: SessionAdvisoryDedup tracks only shown findings (fixing first 5 surfaces remaining 3)
      const dedupShown = createSessionAdvisoryDedup();
      const firstEight = Array.from({ length: 8 }, (_, i) => `[[people/shown-miss-${i + 1}]]`).join(' ');
      const s1 = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/shown-only-dedup',
        content: md(firstEight),
      }, { remote: true, transport: 'http', sessionId: 'sess-shown-only', sourceId: 'default', advisoryDedup: dedupShown });
      const s1Json = JSON.parse(s1.content.map(c => c.text).join('\n')) as { revision: string; dangling_links?: DanglingLinksAdvisory };
      expect(s1Json.dangling_links?.findings.map(f => f.target)).toEqual([
        'people/shown-miss-1', 'people/shown-miss-2', 'people/shown-miss-3', 'people/shown-miss-4', 'people/shown-miss-5',
      ]);
      expect(s1Json.dangling_links?.truncated_count).toBe(3);

      // Agent fixes first 5; remaining 3 (6..8) were never shown and MUST now surface!
      const remThree = Array.from({ length: 3 }, (_, i) => `[[people/shown-miss-${i + 6}]]`).join(' ');
      const s2 = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/shown-only-dedup',
        content: md(remThree),
        expected_revision: s1Json.revision,
      }, { remote: true, transport: 'http', sessionId: 'sess-shown-only', sourceId: 'default', advisoryDedup: dedupShown });
      const s2Json = JSON.parse(s2.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(s2Json.dangling_links?.findings.map(f => f.target)).toEqual([
        'people/shown-miss-6', 'people/shown-miss-7', 'people/shown-miss-8',
      ]);

      // 10) Opus hardening #2: applySessionAdvisoryDedup never turns a committed write into an error
      const throwingDedup = { filterWriteResponse: () => { throw new Error('dedup boom'); } } as any;
      const committed = { slug: 'notes/safe', revision: 'rev-1' };
      expect(applySessionAdvisoryDedup(throwingDedup, 'put_page', committed, { transport: 'http', sessionId: 's' }, {})).toBe(committed);
    });

    test('Pass 4 Astra regressions: visibility-before-limit suffix lookup, O(n) backtick scan, concurrency slot retention on error, cross_source 3rd source, concurrent replay, core-surface fix, and skipped-scan dedup preservation', async () => {
      const { danglingLinksForCommittedWrite, MAX_INFLIGHT_ADVISORIES_PER_ENGINE } = await import('../src/core/persistence/page-advisories.ts');

      // 1) Visibility applied BEFORE LIMIT on basename & dirPathSuffix for memory_confirm + excludePrivate callers
      await harness.engine.setConfig('link_resolution.global_basename', 'true');
      await harness.engine.putPage('a/hidden-one/shared-item', {
        type: 'concept', title: 'Hidden 1', compiled_truth: 'Private 1.', frontmatter: { visibility: 'private' },
      });
      await harness.engine.putPage('b/hidden-two/shared-item', {
        type: 'concept', title: 'Hidden 2', compiled_truth: 'Private 2.', frontmatter: { visibility: 'private' },
      });
      await harness.engine.putPage('z/public-three/shared-item', {
        type: 'concept', title: 'Public 3', compiled_truth: 'Public.',
      });
      await harness.engine.putPage('a/hidden-one/sub/report', {
        type: 'concept', title: 'Hidden Dir 1', compiled_truth: 'Private dir 1.', frontmatter: { visibility: 'private' },
      });
      await harness.engine.putPage('b/hidden-two/sub/report', {
        type: 'concept', title: 'Hidden Dir 2', compiled_truth: 'Private dir 2.', frontmatter: { visibility: 'private' },
      });
      await harness.engine.putPage('z/public-three/sub/report', {
        type: 'concept', title: 'Public Dir 3', compiled_truth: 'Public dir.',
      });
      await seedOAuthClient('confirm-client', 'read write memory_confirm');
      const memConfirmCtx = makeCtx({
        remote: true,
        transport: 'http',
        auth: {
          token: 'test',
          clientId: 'confirm-client',
          scopes: ['read', 'write', 'memory_confirm'],
          principal: { kind: 'oauth_client', id: 'confirm-client' },
        },
      });
      const confirmRes = await put_page.handler(memConfirmCtx, {
        slug: 'notes/confirm-suffix-check',
        content: md('Valid [[shared-item]] and [[sub/report]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(confirmRes.dangling_links).toBeUndefined();

      const validatorConfirmFindings = await linkValidator.validate({
        slug: 'notes/confirm-suffix-check',
        type: 'concept',
        compiledTruth: 'Valid [[shared-item]] and [[sub/report]].',
        timeline: '',
        frontmatter: {},
        engine: harness.engine,
        sourceId: 'default',
        excludePrivate: true,
        canReadQuarantined: true,
      });
      expect(validatorConfirmFindings.filter(f => f.severity === 'error')).toEqual([]);

      // Zero oracle: when ONLY hidden suffix matches exist, memory_confirm caller sees identical target_unavailable to missing
      await harness.engine.putPage('a/hidden-only/secret-leaf', {
        type: 'concept', title: 'Secret Leaf 1', compiled_truth: 'Private.', frontmatter: { visibility: 'private' },
      });
      await harness.engine.putPage('b/hidden-only/secret-leaf', {
        type: 'concept', title: 'Secret Leaf 2', compiled_truth: 'Private.', frontmatter: { visibility: 'private' },
      });
      const hiddenOnly = await put_page.handler(memConfirmCtx, {
        slug: 'notes/confirm-hidden-only',
        content: md('Ref [[secret-leaf]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      const missingLeaf = await put_page.handler(memConfirmCtx, {
        slug: 'notes/confirm-missing-leaf',
        content: md('Ref [[never-leaf]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(normalizeOracleShape(hiddenOnly.dangling_links, 'secret-leaf'))
        .toEqual(normalizeOracleShape(missingLeaf.dangling_links, 'never-leaf'));
      await harness.engine.setConfig('link_resolution.global_basename', 'false');

      // 2) Strictly O(n) inline-code backtick-run scanner (no quadratic stall on distinct unmatched run lengths + long run)
      const distinctRuns = Array.from({ length: 180 }, (_, k) => '`'.repeat(k + 3) + 'x').join('');
      const adversarialTicks = 'prefix ' + distinctRuns + '`'.repeat(180_000) + ' ``[[masked-by-code]]`` [[broken-after-ticks]]';
      const t0 = performance.now();
      const extractedTicks = extractInternalLinkTargets('notes/ticks', adversarialTicks, { maxChars: Infinity });
      const validatorTickFindings = await linkValidator.validate({
        slug: 'notes/ticks',
        type: 'concept',
        compiledTruth: adversarialTicks,
        timeline: '',
        frontmatter: {},
        engine: harness.engine,
        sourceId: 'default',
      });
      const elapsedTicks = performance.now() - t0;
      expect(elapsedTicks).toBeLessThan(500);
      expect(extractedTicks.targets.map(t => t.target)).toEqual(['broken-after-ticks']);
      expect(validatorTickFindings.filter(f => f.severity === 'error').map(f => f.message)).toEqual([
        expect.stringContaining('broken-after-ticks'),
      ]);

      // 3) runWithConcurrency stops assigning work on worker error and retains concurrency slot until sibling settles
      const slotTargets = Array.from({ length: 12 }, (_, i) => `[[people/slot-target-${i + 1}]]`).join(' ');
      const slotPut = await put_page.handler(makeCtx({ remote: false }), {
        slug: 'notes/slot-retention',
        content: md(slotTargets),
      }) as { revision: string };
      let releaseSibling!: () => void;
      const siblingGate = new Promise<void>(r => { releaseSibling = r; });
      let siblingStarted!: () => void;
      const siblingStartedReady = new Promise<void>(r => { siblingStarted = r; });
      let readCalls = 0;
      // Seed targets so exact batch returns 10 rows and runWithConcurrency runs readLivePageFrontmatter
      for (let i = 1; i <= 10; i++) {
        await harness.engine.putPage(`people/slot-target-${i}`, {
          type: 'person', title: `Slot ${i}`, compiled_truth: 'Bio.',
        });
      }
      const sqlErrorProxy = new Proxy(harness.engine, {
        get(target, prop, receiver) {
          if (prop === 'readLivePageFrontmatter') {
            return async (sourceId: string, slug: string, opts?: unknown) => {
              readCalls++;
              if (readCalls === 1) throw new Error('simulated frontmatter worker error');
              if (readCalls === 2) {
                siblingStarted();
                await siblingGate;
              }
              return target.readLivePageFrontmatter(sourceId, slug, opts as any);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      // Force lineage=false/excludePrivate=true path with frontmatter reads via executeRaw returning exact rows
      readCalls = 0;
      let callsWhileHeld = 0;
      const slotRow = {
        state: 'committed' as const,
        operation: 'put_page',
        source_id: 'default',
        slug: 'notes/slot-retention',
        outcome: { revision: slotPut.revision },
        intent: {},
      };
      // Hold 3 other slots on the same proxy so MAX_INFLIGHT (4) saturates if the failing scan still holds its 4th slot
      const holdGates: Array<() => void> = [];
      let heldGetCalls = 0;
      let onAllHeld!: () => void;
      const allHeld = new Promise<void>(resolve => { onAllHeld = resolve; });
      const cappedSqlErrorProxy = new Proxy(sqlErrorProxy, {
        get(target, prop, receiver) {
          if (prop === 'getPage') {
            return async (slug: string, opts?: unknown) => {
              if (slug === 'notes/slot-hold') {
                heldGetCalls++;
                if (heldGetCalls === MAX_INFLIGHT_ADVISORIES_PER_ENGINE - 1) onAllHeld();
                await new Promise<void>(r => { holdGates.push(r); });
                return null;
              }
              return target.getPage(slug, opts as any);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      // Run failing scan with excludePrivate=true so readPageFrontmatter workers run via runWithConcurrency
      const failingScan = danglingLinksForCommittedWrite(
        { ...makeCtx({ remote: true }), engine: cappedSqlErrorProxy },
        slotRow,
      );
      await siblingStartedReady;
      // Flush microtask + timer queue so a buggy Promise.all would have already rejected early
      await new Promise(r => setTimeout(r, 15));
      callsWhileHeld = readCalls;
      // Fill the remaining 3 slots and prove the 5th scan is skipped because the failing scan STILL holds its slot
      const holdScans = Array.from({ length: MAX_INFLIGHT_ADVISORIES_PER_ENGINE - 1 }, () =>
        danglingLinksForCommittedWrite(
          { ...makeCtx({ remote: false }), engine: cappedSqlErrorProxy },
          { ...slotRow, slug: 'notes/slot-hold' },
        ),
      );
      await allHeld;
      let probeGetCalled = false;
      const probeProxy = new Proxy(cappedSqlErrorProxy, {
        get(target, prop, receiver) {
          if (prop === 'getPage') {
            return async (slug: string, opts?: unknown) => {
              if (slug === 'notes/slot-probe') probeGetCalled = true;
              return target.getPage(slug, opts as any);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const saturatedProbe = await danglingLinksForCommittedWrite(
        { ...makeCtx({ remote: false }), engine: probeProxy },
        { ...slotRow, slug: 'notes/slot-probe' },
      );
      expect(saturatedProbe).toBeUndefined();
      expect(probeGetCalled).toBe(false);
      // Release the blocked sibling and held slots; verify failing scan settles cleanly and no extra items were pulled after error
      releaseSibling();
      expect(await failingScan).toBeUndefined();
      expect(readCalls).toBe(callsWhileHeld);
      for (const release of holdGates) release();
      await Promise.all(holdScans);

      void heldGetCalls;

      // 4) link_resolution.cross_source resolves third-source targets without false warnings AND preserves zero oracle
      await harness.engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ('origin-s', 'Origin S', '{}'::jsonb), ('third-s', 'Third S', '{}'::jsonb), ('a-hidden-s', 'Hidden S', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`,
      );
      await harness.engine.setConfig('link_resolution.cross_source', 'true');
      await harness.engine.putPage('shared-third', {
        type: 'concept', title: 'Shared Third', compiled_truth: 'Lives in third-s.',
      }, { sourceId: 'third-s' });
      await harness.engine.putPage('shared-third', {
        type: 'concept', title: 'Hidden Shadow', compiled_truth: 'Private in a-hidden-s.',
        frontmatter: { visibility: 'private' },
      }, { sourceId: 'a-hidden-s' });
      await harness.engine.putPage('only-in-hidden', {
        type: 'concept', title: 'Only Hidden', compiled_truth: 'Private only.',
        frontmatter: { visibility: 'private' },
      }, { sourceId: 'a-hidden-s' });

      const allThreeReadableCtx = makeCtx({
        remote: true,
        sourceId: 'origin-s',
        localFederatedSourceIds: ['origin-s', 'default', 'third-s'],
      });
      const thirdOk = await put_page.handler(allThreeReadableCtx, {
        slug: 'notes/cross-third-ok',
        source_id: 'origin-s',
        content: md('Links to [[shared-third]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(thirdOk.dangling_links).toBeUndefined();

      const validatorThirdFindings = await linkValidator.validate({
        slug: 'notes/cross-third-ok',
        type: 'concept',
        compiledTruth: 'Links to [[shared-third]].',
        timeline: '',
        frontmatter: {},
        engine: harness.engine,
        sourceId: 'origin-s',
        sourceIds: ['origin-s', 'default', 'third-s'],
        excludePrivate: true,
      });
      expect(validatorThirdFindings.filter(f => f.severity === 'error')).toEqual([]);
      const validatorUnscopedThird = await linkValidator.validate({
        slug: 'notes/cross-third-ok',
        type: 'concept',
        compiledTruth: 'Links to [[shared-third]].',
        timeline: '',
        frontmatter: {},
        engine: harness.engine,
        sourceId: 'origin-s',
        excludePrivate: true,
      });
      expect(validatorUnscopedThird.filter(f => f.severity === 'error')).toEqual([]);

      const hiddenThirdWarn = await put_page.handler(allThreeReadableCtx, {
        slug: 'notes/cross-hidden-only',
        source_id: 'origin-s',
        content: md('Links to [[only-in-hidden]].'),
      }) as { dangling_links?: DanglingLinksAdvisory };
      expect(hiddenThirdWarn.dangling_links?.findings.map(f => f.target)).toEqual(['only-in-hidden']);
      await harness.engine.setConfig('link_resolution.cross_source', 'false');

      // 5) Concurrent same-request_id admission propagates replay bit from locked admitWrite
      const dedupConcurrent = createSessionAdvisoryDedup();
      const raceReqId = randomUUID();
      const firstRace = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/concurrent-replay',
        content: md('See [[people/race-missing]].'),
        request_id: raceReqId,
      }, { remote: true, transport: 'http', sessionId: 'sess-race', sourceId: 'default', advisoryDedup: dedupConcurrent });
      const firstRaceJson = JSON.parse(firstRace.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(firstRaceJson.dangling_links?.findings.map(f => f.target)).toEqual(['people/race-missing']);

      // Simulate concurrent delivery missing the preliminary pre-admit lookup by hitting locked admitWrite directly
      const origExec = harness.engine.executeRaw.bind(harness.engine);
      let skippedFirstLookup = false;
      const raceProxy = new Proxy(harness.engine, {
        get(target, prop, receiver) {
          if (prop === 'executeRaw') {
            return async (sql: string, params?: unknown[]) => {
              if (!skippedFirstLookup && sql.includes('FROM persistence_requests') && !sql.includes('FOR UPDATE') && Array.isArray(params) && params.includes(raceReqId)) {
                skippedFirstLookup = true;
                return [];
              }
              return origExec(sql, params);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const secondRace = await dispatchToolCall(raceProxy, 'put_page', {
        slug: 'notes/concurrent-replay',
        content: md('See [[people/race-missing]].'),
        request_id: raceReqId,
      }, { remote: true, transport: 'http', sessionId: 'sess-race', sourceId: 'default', advisoryDedup: dedupConcurrent });
      const secondRaceJson = JSON.parse(secondRace.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(skippedFirstLookup).toBe(true);
      expect(secondRaceJson.dangling_links?.findings.map(f => f.target)).toEqual(['people/race-missing']);
      // Direct check on admitWrite onReplay hook (works on non-extensible engines and stamps zero own symbols)
      await seedOAuthClient('admit-replay-client', 'read write');
      const admitInc = (await harness.engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', ['default']))[0]!.incarnation;
      const admitAuth = {
        version: 1 as const,
        principal: { kind: 'oauth_client' as const, id: 'admit-replay-client' },
        remote: true,
        // As submissionAuthority records it for this unbound client (see the poll-client admission above).
        admissionMember: null,
        excludePrivate: true,
        sourceId: 'default',
        sourceIncarnation: String(admitInc),
        scopes: ['read', 'write'],
        operations: null,
        slugPrefixes: null,
      };
      let firstFired = false;
      const directReplayed = await admitWrite(harness.engine, {
        principal: admitAuth.principal,
        requestId: randomUUID(),
        operation: 'put_page',
        sourceId: 'default',
        sourceIncarnation: admitInc,
        pageId: null,
        slug: 'notes/admit-flag-test',
        worktreeId: null,
        topologyGeneration: null,
        intent: { slug: 'notes/admit-flag-test', content: md('Ok.') },
        callerIntent: { slug: 'notes/admit-flag-test', content: md('Ok.') },
        authority: admitAuth,
      }, undefined, undefined, { onReplay: () => { firstFired = true; } });
      expect(firstFired).toBe(false);
      let secondFired = false;
      const directReplaySecond = await admitWrite(harness.engine, {
        principal: admitAuth.principal,
        requestId: directReplayed.request_id,
        operation: 'put_page',
        sourceId: 'default',
        sourceIncarnation: admitInc,
        pageId: null,
        slug: 'notes/admit-flag-test',
        worktreeId: null,
        topologyGeneration: null,
        intent: { slug: 'notes/admit-flag-test', content: md('Ok.') },
        callerIntent: { slug: 'notes/admit-flag-test', content: md('Ok.') },
        authority: admitAuth,
      }, undefined, undefined, { onReplay: () => { secondFired = true; } });
      expect(secondFired).toBe(true);
      // Zero own symbols on returned WriteRequest rows (no hidden symbol pollution on toEqual).
      expect(Object.getOwnPropertySymbols(directReplayed)).toEqual([]);
      expect(Object.getOwnPropertySymbols(directReplaySecond)).toEqual([]);

      // 6) Surface-callable fix on core MCP surface (put_page, edit_page, get_write_request) + full + uncallable fallback
      await seedOAuthClient('core-surface-client', 'read write');
      const coreAuth = {
        token: 'test',
        clientId: 'core-surface-client',
        scopes: ['read', 'write'],
        principal: { kind: 'oauth_client' as const, id: 'core-surface-client' },
      };
      const coreReqId = randomUUID();
      const corePut = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/core-surface-fix',
        content: md('Broken [[people/core-miss]].'),
        request_id: coreReqId,
      }, { remote: true, transport: 'http', sessionId: 'sess-core', sourceId: 'default', surface: 'core', allowedOps: CORE_OPS, auth: coreAuth });
      const corePutJson = JSON.parse(corePut.content.map(c => c.text).join('\n')) as { revision: string; dangling_links?: DanglingLinksAdvisory };
      expect(corePutJson.dangling_links?.fix.mcp?.tool).toBe('search');
      expect((corePutJson.dangling_links?.fix as { next?: string }).next).toBe('run');
      // Prove the suggested MCP call actually succeeds on CORE_OPS!
      const coreFixExec = await dispatchToolCall(
        harness.engine,
        corePutJson.dangling_links!.fix.mcp!.tool,
        corePutJson.dangling_links!.fix.mcp!.arguments as Record<string, unknown>,
        { remote: true, transport: 'http', sessionId: 'sess-core', sourceId: 'default', surface: 'core', allowedOps: CORE_OPS, auth: coreAuth },
      );
      expect(coreFixExec.isError).not.toBe(true);

      // get_write_request on CORE_OPS also emits callable search fix (not uncallable find_pages)
      const corePoll = await dispatchToolCall(harness.engine, 'get_write_request', {
        request_id: coreReqId,
      }, { remote: true, transport: 'http', sessionId: 'sess-core', sourceId: 'default', surface: 'core', allowedOps: CORE_OPS, auth: coreAuth });
      const corePollJson = JSON.parse(corePoll.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(corePollJson.dangling_links?.fix.mcp?.tool).toBe('search');

      // Full surface keeps find_pages when callable
      const fullPut = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/full-surface-fix',
        content: md('Broken [[people/full-miss]].'),
      }, { remote: true, transport: 'http', sessionId: 'sess-full', sourceId: 'default', surface: 'full', auth: coreAuth });
      const fullPutJson = JSON.parse(fullPut.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(fullPutJson.dangling_links?.fix.mcp?.tool).toBe('find_pages');

      // Connection with neither find_pages nor search callable omits fix.mcp and degrades to tell_user_to_run
      const lockedSurface = new Set(['put_page', 'edit_page', 'get_write_request']);
      const lockedPut = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/locked-surface-fix',
        content: md('Broken [[people/locked-miss]].'),
      }, { remote: true, transport: 'http', sessionId: 'sess-locked', sourceId: 'default', allowedOps: lockedSurface, auth: coreAuth });
      const lockedPutJson = JSON.parse(lockedPut.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(lockedPutJson.dangling_links?.fix.mcp).toBeUndefined();
      expect((lockedPutJson.dangling_links?.fix as { next?: string }).next).toBe('tell_user_to_run');

      // 7) Skipped scan (concurrency saturation) preserves standing session dedup instead of erasing it
      const dedupSkip = createSessionAdvisoryDedup();
      const sk1 = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/skip-preserve',
        content: md('Keep [[people/standing-miss]].'),
      }, { remote: true, transport: 'http', sessionId: 'sess-skip', sourceId: 'default', advisoryDedup: dedupSkip });
      const sk1Json = JSON.parse(sk1.content.map(c => c.text).join('\n')) as { revision: string; dangling_links?: DanglingLinksAdvisory };
      expect(sk1Json.dangling_links?.findings.map(f => f.target)).toEqual(['people/standing-miss']);

      // Saturate MAX_INFLIGHT on harness.engine during edit #2 so advisory scan is skipped
      const skipGates: Array<() => void> = [];
      let onAllBusy!: () => void;
      const allBusy = new Promise<void>(resolve => { onAllBusy = resolve; });
      const busyProxy = new Proxy(harness.engine, {
        get(target, prop, receiver) {
          if (prop === 'getPage') {
            return async (slug: string, opts?: unknown) => {
              if (slug === 'notes/skip-hold') {
                await new Promise<void>(r => {
                  skipGates.push(r);
                  if (skipGates.length === MAX_INFLIGHT_ADVISORIES_PER_ENGINE) onAllBusy();
                });
                return null;
              }
              return target.getPage(slug, opts as any);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const busyScans = Array.from({ length: MAX_INFLIGHT_ADVISORIES_PER_ENGINE }, () =>
        danglingLinksForCommittedWrite(
          { ...makeCtx({ remote: false }), engine: busyProxy },
          { ...slotRow, slug: 'notes/skip-hold' },
        ),
      );
      let sk2Json: { revision: string; dangling_links?: DanglingLinksAdvisory };
      try {
        await allBusy;
        const sk2 = await dispatchToolCall(busyProxy, 'put_page', {
          slug: 'notes/skip-preserve',
          content: md('Keep [[people/standing-miss]] edited during saturation.'),
          expected_revision: sk1Json.revision,
        }, { remote: true, transport: 'http', sessionId: 'sess-skip', sourceId: 'default', advisoryDedup: dedupSkip });
        sk2Json = JSON.parse(sk2.content.map(c => c.text).join('\n')) as { revision: string; dangling_links?: DanglingLinksAdvisory };
        expect(sk2Json.dangling_links).toBeUndefined();
      } finally {
        for (const release of skipGates) release();
        await Promise.all(busyScans);
      }

      // Edit #3 succeeds normally with the SAME unchanged broken link: standing warning MUST still be suppressed!
      const sk3 = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/skip-preserve',
        content: md('Keep [[people/standing-miss]] edited after saturation.'),
        expected_revision: sk2Json.revision,
      }, { remote: true, transport: 'http', sessionId: 'sess-skip', sourceId: 'default', advisoryDedup: dedupSkip });
      const sk3Json = JSON.parse(sk3.content.map(c => c.text).join('\n')) as { revision: string; dangling_links?: DanglingLinksAdvisory };
      expect(sk3Json.dangling_links).toBeUndefined();

      // Edit #4 removes the broken link (genuinely clean scan) -> clears standing set -> Edit #5 re-introduces it and warns again!
      const sk4 = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/skip-preserve',
        content: md('Clean page now.'),
        expected_revision: sk3Json.revision,
      }, { remote: true, transport: 'http', sessionId: 'sess-skip', sourceId: 'default', advisoryDedup: dedupSkip });
      const sk4Json = JSON.parse(sk4.content.map(c => c.text).join('\n')) as { revision: string; dangling_links?: DanglingLinksAdvisory };
      expect(sk4Json.dangling_links).toBeUndefined();
      const sk5 = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/skip-preserve',
        content: md('Reintroduced [[people/standing-miss]].'),
        expected_revision: sk4Json.revision,
      }, { remote: true, transport: 'http', sessionId: 'sess-skip', sourceId: 'default', advisoryDedup: dedupSkip });
      const sk5Json = JSON.parse(sk5.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(sk5Json.dangling_links?.findings.map(f => f.target)).toEqual(['people/standing-miss']);

      // 8) Zero own Symbols on replayed responses & advisories (no toEqual pollution) + zero-DB receipt fast path
      const symReqId = randomUUID();
      const firstPut = await op('put_page').handler(makeCtx({ remote: false }), {
        slug: 'notes/no-symbol-pollution',
        content: md('Ref [[people/sym-missing]].'),
        request_id: symReqId,
      }) as Record<string, unknown>;
      const replayPut = await op('put_page').handler(makeCtx({ remote: false }), {
        slug: 'notes/no-symbol-pollution',
        content: md('Ref [[people/sym-missing]].'),
        request_id: symReqId,
      }) as Record<string, unknown>;
      expect(Object.getOwnPropertySymbols(firstPut)).toEqual([]);
      expect(Object.getOwnPropertySymbols(replayPut)).toEqual([]);
      expect(Object.getOwnPropertySymbols(replayPut.dangling_links as object)).toEqual([]);

      const tlReqId = randomUUID();
      const firstTl = await op('add_timeline_entry').handler(makeCtx({ remote: false }), {
        slug: 'notes/no-symbol-pollution',
        date: '2026-12-06',
        summary: 'Zero symbol check',
        request_id: tlReqId,
      }) as Record<string, unknown>;
      const replayTl = await op('add_timeline_entry').handler(makeCtx({ remote: false }), {
        slug: 'notes/no-symbol-pollution',
        date: '2026-12-06',
        summary: 'Zero symbol check',
        request_id: tlReqId,
      }) as Record<string, unknown>;
      expect(Object.getOwnPropertySymbols(firstTl)).toEqual([]);
      expect(Object.getOwnPropertySymbols(replayTl)).toEqual([]);
      expect(replayTl).toEqual(firstTl);

      // Receipt fast path: newly created link-free put_page executes 0 getPage calls; linked create and updated put still scan.
      let receiptGetPageCalls = 0;
      const countingEngine = new Proxy(harness.engine, {
        get(target, prop, receiver) {
          if (prop === 'getPage') {
            return (...args: Parameters<BrainEngine['getPage']>) => {
              receiptGetPageCalls++;
              return target.getPage(...args);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const fastCleanRes = await danglingLinksForCommittedWrite(
        { ...makeCtx({ remote: false }), engine: countingEngine },
        {
          state: 'committed',
          operation: 'put_page',
          source_id: 'default',
          slug: 'notes/no-symbol-pollution',
          page_id: null,
          compacted: false,
          outcome: { revision: firstPut.revision },
          intent: { slug: 'notes/no-symbol-pollution', content: md('Plain text without any links.') },
        },
      );
      expect(fastCleanRes).toBeUndefined();
      expect(receiptGetPageCalls).toBe(0);

      // Updated page (page_id !== null) with link-free intent.content STILL scans committedPage (e.g. preserved timeline links).
      const updatedScanRes = await danglingLinksForCommittedWrite(
        { ...makeCtx({ remote: false }), engine: countingEngine },
        {
          state: 'committed',
          operation: 'put_page',
          source_id: 'default',
          slug: 'notes/no-symbol-pollution',
          page_id: 1,
          compacted: false,
          outcome: { revision: (await harness.engine.readPageSnapshot('notes/no-symbol-pollution', { sourceId: 'default' }))!.revision },
          intent: { slug: 'notes/no-symbol-pollution', content: md('Plain update without links in intent.') },
        },
      );
      expect(receiptGetPageCalls).toBeGreaterThan(0);
      expect(updatedScanRes?.findings.map(f => f.target)).toEqual(['people/sym-missing']);

      // 9) Astra diff-confirm regressions:
      // 9a) Non-extensible / sealed engine facade never throws TypeError on advisory scans or replay tracking
      const sealedTarget = Object.preventExtensions({});
      const sealedFacade = new Proxy(sealedTarget, {
        get(_t, prop) {
          if (typeof prop === 'symbol') return undefined;
          const v = Reflect.get(harness.engine, prop, harness.engine);
          return typeof v === 'function' ? v.bind(harness.engine) : v;
        },
        defineProperty() { throw new TypeError('cannot define property on non-extensible facade'); },
      }) as unknown as BrainEngine;
      const sealedDedup = createSessionAdvisoryDedup();
      const sealedReqId = randomUUID();
      const sealed1 = await dispatchToolCall(sealedFacade, 'put_page', {
        slug: 'notes/sealed-engine',
        content: md('Ref [[people/sealed-missing]].'),
        request_id: sealedReqId,
      }, { remote: true, transport: 'http', sessionId: 'sess-sealed', sourceId: 'default', advisoryDedup: sealedDedup });
      const sealed1Json = JSON.parse(sealed1.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(sealed1Json.dangling_links?.findings.map(f => f.target)).toEqual(['people/sealed-missing']);
      // Replay through sealed engine preserves replay marker via lifecycle-owned sidecar (not suppressed by dedup!)
      const sealed2 = await dispatchToolCall(sealedFacade, 'put_page', {
        slug: 'notes/sealed-engine',
        content: md('Ref [[people/sealed-missing]].'),
        request_id: sealedReqId,
      }, { remote: true, transport: 'http', sessionId: 'sess-sealed', sourceId: 'default', advisoryDedup: sealedDedup });
      const sealed2Json = JSON.parse(sealed2.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(sealed2Json.dangling_links?.findings.map(f => f.target)).toEqual(['people/sealed-missing']);
      // Fresh sealed facade ALSO enforces the 4-scan concurrency cap (5th scan drops with 0 getPage calls).
      const sealedCapGates: Array<() => void> = [];
      let sealedCapEntered = 0;
      let onSealedCapFull!: () => void;
      const sealedCapFull = new Promise<void>(resolve => { onSealedCapFull = resolve; });
      const freshSealedCap = new Proxy(Object.preventExtensions({}), {
        get(_t, prop) {
          if (typeof prop === 'symbol') return undefined;
          if (prop === 'getPage') {
            return async (slug: string, opts?: unknown) => {
              if (slug === 'notes/sealed-cap-hold') {
                sealedCapEntered++;
                await new Promise<void>(r => {
                  sealedCapGates.push(r);
                  if (sealedCapGates.length === MAX_INFLIGHT_ADVISORIES_PER_ENGINE) onSealedCapFull();
                });
                return null;
              }
              return harness.engine.getPage(slug, opts as any);
            };
          }
          const v = Reflect.get(harness.engine, prop, harness.engine);
          return typeof v === 'function' ? v.bind(harness.engine) : v;
        },
        defineProperty() { throw new TypeError('cannot define property on fresh sealed facade'); },
      }) as unknown as BrainEngine;
      const sealedCapScans = Array.from({ length: MAX_INFLIGHT_ADVISORIES_PER_ENGINE }, () =>
        danglingLinksForCommittedWrite({ ...makeCtx({ remote: false }), engine: freshSealedCap }, { ...slotRow, slug: 'notes/sealed-cap-hold' }),
      );
      try {
        await sealedCapFull;
        expect(sealedCapEntered).toBe(MAX_INFLIGHT_ADVISORIES_PER_ENGINE);
        const fifthSealed = await danglingLinksForCommittedWrite({ ...makeCtx({ remote: false }), engine: freshSealedCap }, { ...slotRow, slug: 'notes/sealed-cap-hold' });
        expect(fifthSealed).toBeUndefined();
        expect(sealedCapEntered).toBe(MAX_INFLIGHT_ADVISORIES_PER_ENGINE);
      } finally {
        for (const r of sealedCapGates) r();
        await Promise.all(sealedCapScans);
      }

      // 9b) Rendered replay passed through filterWriteResponse a second time preserves replay marker (never suppressed)
      const { createAdvisoryCallSidecar, markReplayedWriteResponse } = await import('../src/core/persistence/page-advisories.ts');
      const reuseSidecar = createAdvisoryCallSidecar();
      const reuseDedup = createSessionAdvisoryDedup();
      const reuseBase = {
        slug: 'notes/reuse-replay',
        source_id: 'default',
        dangling_links: sealed1Json.dangling_links,
      };
      reuseDedup.filterWriteResponse(reuseBase, { principal: 'p1', sessionId: 's1', sourceId: 'default', sidecar: reuseSidecar });
      const markedReplay = markReplayedWriteResponse(reuseSidecar, { ...reuseBase });
      const dummyRender = { transport: 'http' as const, isCallable: () => true, preapproved: () => false };
      const pass1 = reuseDedup.filterWriteResponse(markedReplay, { principal: 'p1', sessionId: 's1', sourceId: 'default', render: dummyRender, sidecar: reuseSidecar });
      const pass2 = reuseDedup.filterWriteResponse(pass1, { principal: 'p1', sessionId: 's1', sourceId: 'default', render: dummyRender, sidecar: reuseSidecar });
      expect((pass2 as { dangling_links?: DanglingLinksAdvisory }).dangling_links?.findings.map(f => f.target)).toEqual(['people/sealed-missing']);

      // 9c) Projection-formed link across a protected takes fence warns identically on sync put_page and get_write_request
      const fenceBody = [
        '---',
        'title: Fence Split Link',
        'type: note',
        '---',
        '',
        '[<!--- gbrain:takes:begin -->',
        '<!-- gbrain:takes:schema v1 -->',
        '| # | Date | Holder | Kind | Weight | Claim | Source |',
        '|---|---|---|---|---|---|---|',
        '| 1 | 2026-12-06 | private-holder | take | 0.5 | Secret take | manual |',
        '<!--- gbrain:takes:end -->[notes/fence-split-missing]]',
      ].join('\n');
      await op('put_page').handler(makeCtx({ remote: false }), {
        slug: 'notes/fence-split',
        content: fenceBody,
      });
      const fenceSnap = (await harness.engine.readPageSnapshot('notes/fence-split', { sourceId: 'default' }))!;
      await seedOAuthClient('fence-split-client', 'read write');
      const fenceAuth = { token: 'test', clientId: 'fence-split-client', scopes: ['read', 'write'], principal: { kind: 'oauth_client' as const, id: 'fence-split-client' } };
      const fenceReqId = randomUUID();
      const fencePut = await dispatchToolCall(harness.engine, 'put_page', {
        slug: 'notes/fence-split',
        expected_revision: fenceSnap.revision,
        content: md('[notes/fence-split-missing]]'),
        request_id: fenceReqId,
      }, { remote: true, transport: 'http', sourceId: 'default', auth: fenceAuth });
      const fencePutJson = JSON.parse(fencePut.content.map(c => c.text).join('\n')) as { revision: string; dangling_links?: DanglingLinksAdvisory };
      // Directly store a page where takes fence sits strictly between '[' and '[notes/fence-split-missing]]' so raw bytes lack '[[' while sanitized remote body forms '[[notes/fence-split-missing]]'
      const fenceReceipt = await dispatchToolCall(harness.engine, 'get_write_request', {
        request_id: fenceReqId,
      }, { remote: true, transport: 'http', sourceId: 'default', auth: fenceAuth });
      const fenceReceiptJson = JSON.parse(fenceReceipt.content.map(c => c.text).join('\n')) as { dangling_links?: DanglingLinksAdvisory };
      expect(fenceReceiptJson.dangling_links?.findings.map(f => f.target)).toEqual(fencePutJson.dangling_links?.findings.map(f => f.target));
      // Direct receipt scan on the exact raw fence-split body verifies the post-getPage shortcut is bypassed when '<!--' is present
      await op('put_page').handler(makeCtx({ remote: false }), {
        slug: 'notes/fence-split-direct',
        content: fenceBody,
      });
      const directSnap = (await harness.engine.readPageSnapshot('notes/fence-split-direct', { sourceId: 'default' }))!;
      const splitDirectAdvisory = await danglingLinksForCommittedWrite(
        makeCtx({ remote: true, auth: fenceAuth }),
        {
          state: 'committed',
          operation: 'put_page',
          source_id: 'default',
          slug: 'notes/fence-split-direct',
          page_id: directSnap.page.id,
          compacted: false,
          outcome: { revision: directSnap.revision },
          intent: { slug: 'notes/fence-split-direct', content: md('Plain text') },
        },
      );
      expect(splitDirectAdvisory?.findings.map(f => f.target)).toEqual(['notes/fence-split-missing']);
    });
  });
}
