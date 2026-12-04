import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { digest } from './digest.ts';
import { nativeBaselineHeader, frozenNativeResourceBinding, NATIVE_BASELINE_OP, type FrozenNativePage, type NativeSource, type NativeBaselineHeader, type NativeBaselineAnchor, type NativeRawProof } from './native-raw-baseline.ts';
import { nativeRawProof, NativeRawProofError } from './native-raw-proof.ts';
import { GitHubClient, fetchItemData, AppTokenProvider, parseRetryAfterMs } from '../github-source.ts';
import { parseGitHubSourceConfig } from '../github-source-config.ts';
import { parseGoogleSourceConfig } from '../google/source-config.ts';
import { GoogleApiClient, GmailClient, CalendarClient, PeopleClient } from '../google/google-clients.ts';
import { EnvAccessProvider, CommandAccessProvider, type GoogleAccessProvider } from '../google/access.ts';
import { googleUserinfo } from '../google/api-access.ts';
import { GOOGLE_PROVIDER, GoogleTokenProvider } from '../creds/providers/google.ts';
import { credentialId, openVault } from '../creds/vault.ts';
import { resolveGoogleAccount, resolveGitHubAccount } from './connector-account.ts';
import { readManagedConnectorState, sameConnectorAccount } from './connector-state.ts';
import { currentSubmissionAuthority } from '../minions/submission-authority.ts';
import { syncLockId, withRefreshingLock } from '../db-lock.ts';
import { readBoundedHttpBody, HttpBodyError } from '../guarded-http.ts';

export const NATIVE_BASELINE_SOURCES = ['google-personal', 'google-myriad', 'google-peakpos', 'google-cmu', 'github-personal', 'github-peak'] as const;
export class NativeBaselineReadStop extends Error {
  constructor(public readonly reason: string, public readonly retryAt?: string) { super(reason); this.name = 'NativeBaselineReadStop'; }
}
/** Never logs URLs, bodies, accounts or credential material. PR checks use at most two concurrent reads. */
export function nativeBaselineTransport(fetchImpl: typeof fetch, now: () => number = Date.now): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (!['api.github.com', 'gmail.googleapis.com', 'www.googleapis.com', 'people.googleapis.com', 'openidconnect.googleapis.com'].includes(url.hostname) ||
        (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase() !== 'GET') throw new NativeBaselineReadStop('provider_read_scope_blocked');
    const res = await fetchImpl(input, init);
    const retry = parseRetryAfterMs(res.headers.get('retry-after'), now());
    const remaining = res.headers.get('x-ratelimit-remaining');
    const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
    let googleQuota = false;
    if (res.status === 403 && url.hostname !== 'api.github.com') {
      const body = await readBoundedHttpBody(new Response(res.clone().body), 64 * 1024, init?.signal ?? new AbortController().signal);
      const failure = JSON.parse(body.toString('utf8')) as { error?: { status?: string; errors?: Array<{ reason?: string }> } };
      googleQuota = failure.error?.status === 'RESOURCE_EXHAUSTED' || !!failure.error?.errors?.some(error =>
        ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded'].includes(error.reason ?? ''));
    }
    if (res.status === 429 || res.status === 403 && (googleQuota || retry !== null || remaining !== null && Number(remaining) <= 2)) {
      await res.body?.cancel();
      throw new NativeBaselineReadStop('rate_limited', new Date(now() + Math.max(1000, retry ?? (reset > now() ? reset - now() + 1000 : 60_000))).toISOString());
    }
    if (res.status === 401 || res.status === 403) { await res.body?.cancel(); throw new NativeBaselineReadStop('authorization_blocked'); }
    if (res.status === 404 || res.status === 410) { await res.body?.cancel(); throw new NativeBaselineReadStop('resource_unavailable'); }
    if (!res.ok) { await res.body?.cancel(); throw new NativeBaselineReadStop('provider_unavailable', new Date(now() + 60_000).toISOString()); }
    // Do not let the ordinary client's in-memory rate sleeper occupy a worker.
    if (remaining !== null && Number(remaining) <= 20 && reset > now()) {
      await res.body?.cancel(); throw new NativeBaselineReadStop('rate_limited', new Date(reset + 1000).toISOString());
    }
    // fetch has already decoded content encoding; bound the decoded body once.
    let bytes: Buffer;
    try { bytes = await readBoundedHttpBody(new Response(res.body), 16 * 1024 * 1024, init?.signal ?? new AbortController().signal); }
    catch (error) { if (error instanceof HttpBodyError) throw new NativeBaselineReadStop('provider_payload_limit'); throw error; }
    const headers = new Headers(res.headers); headers.delete('content-encoding'); headers.delete('content-length');
    const body = bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
    return new Response(body, { status: res.status, headers });
  }) as typeof fetch;
}
async function resourceReader(engine: BrainEngine, source: NativeSource, transport: typeof fetch, authFetch: typeof fetch, signal: AbortSignal): Promise<(resource: string) => Promise<NativeRawProof>> {
  const pin = (await readManagedConnectorState(engine, source.id, source.incarnation)).account;
  if (source.config.kind === 'github') {
    const cfg = parseGitHubSourceConfig(source.config, source.local_path ?? '');
    const app = cfg.app ? new AppTokenProvider(cfg.app, authFetch) : null;
    if (!app && !process.env[cfg.tokenEnv]) throw new NativeBaselineReadStop('authorization_blocked');
    const client = new GitHubClient(app ?? process.env[cfg.tokenEnv]!, transport);
    const account = await resolveGitHubAccount(cfg, client, app, signal);
    if (pin && !sameConnectorAccount(pin, account)) throw new NativeBaselineReadStop('account_mismatch');
    return async resource => {
      const [, repo, kind, number] = JSON.parse(resource) as [string, string, string, number?];
      if (cfg.scope === 'repos' && !cfg.repos.includes(repo)) throw new NativeBaselineReadStop('resource_scope_blocked');
      if (kind === 'repo') {
        const raw = await client.fetchJSON<Record<string, unknown>>(`/repos/${repo}`, { signal });
        if (typeof raw.full_name !== 'string' || raw.full_name.toLowerCase() !== repo.toLowerCase()) throw new NativeBaselineReadStop('resource_identity_mismatch');
        return nativeRawProof(resource, raw);
      }
      const data = await fetchItemData(repo, number!, kind as 'issue' | 'pr', client, { signal });
      if (!data.nativeRawProof) throw new NativeBaselineReadStop('resource_incomplete');
      return data.nativeRawProof;
    };
  }
  const cfg = parseGoogleSourceConfig(source.config, source.local_path ?? '');
  let tokens: GoogleAccessProvider;
  if (cfg.access === 'env') tokens = new EnvAccessProvider(cfg.tokenEnv ?? '');
  else if (cfg.access === 'command') tokens = new CommandAccessProvider(cfg.tokenCommand ?? '');
  else {
    const vault = openVault();
    const id = credentialId(GOOGLE_PROVIDER, cfg.account);
    const entry = await vault.get(id);
    if (!entry) throw new NativeBaselineReadStop('authorization_blocked');
    const scopes: Record<string, string> = { gmail: 'https://www.googleapis.com/auth/gmail.readonly', calendar: 'https://www.googleapis.com/auth/calendar.readonly', contacts: 'https://www.googleapis.com/auth/contacts.readonly' };
    if (entry.meta.scopes?.length && cfg.services.some(service => !entry.meta.scopes!.includes(scopes[service]))) throw new NativeBaselineReadStop('scope_missing');
    tokens = new GoogleTokenProvider(vault, id, authFetch);
  }
  let accountReadStop: unknown;
  const accountTransport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    try { return await transport(input, init); }
    catch (error) { accountReadStop = error; throw error; }
  }) as typeof fetch;
  const gmail = new GmailClient(tokens, accountTransport), calendar = new CalendarClient(tokens, accountTransport), people = new PeopleClient(tokens, accountTransport);
  // Same account probe as the connector sync, including its OAuth userinfo fallback.
  const { email: account } = await resolveGoogleAccount({ gmail, calendar, people, userinfo: googleUserinfo(tokens, accountTransport) }, cfg.services, signal);
  if (accountReadStop) throw accountReadStop;
  if (!account || account !== cfg.account.toLowerCase() || pin && !sameConnectorAccount(pin, { kind: 'google', email: account })) throw new NativeBaselineReadStop('account_mismatch');
  const api = new GoogleApiClient(tokens, transport);
  return async resource => {
    const parts = JSON.parse(resource) as string[];
    const service = parts[2], id = parts.at(-1)!;
    let url: string;
    if (service === 'gmail') url = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(id)}?format=full`;
    else if (service === 'calendar') url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cfg.calendarId)}/events/${encodeURIComponent(id)}`;
    else url = `https://people.googleapis.com/v1/${id}?personFields=names,emailAddresses,organizations`;
    const raw = await api.fetchJSON<Record<string, unknown>>(url, service === 'gmail' ? 'gmail' : service === 'calendar' ? 'calendar-json' : 'people', { signal, retries: 0, rateLimitRetries: 0 });
    if ((service === 'contacts' ? raw.resourceName : raw.id) !== id) throw new NativeBaselineReadStop('resource_identity_mismatch');
    const revision = service === 'gmail' ? raw.historyId : raw.etag;
    return nativeRawProof(resource, raw, typeof revision === 'string' ? revision : undefined);
  };
}
async function saveHeader(engine: BrainEngine, header: NativeBaselineHeader): Promise<void> {
  const changed = await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()
    WHERE op_checkpoints.completed_keys->0->>'completed_at' IS NULL RETURNING op`,
    [NATIVE_BASELINE_OP, `${header.source_id}:${header.incarnation}`, JSON.stringify([header])]);
  if (!changed.length) throw new Error('Native baseline completion is immutable.');
}
/** Bounded, source-local slice. Only checkpoint hashes/identities are persisted, never raw private content. */
export async function captureNativeSourceBaseline(engine: BrainEngine, sourceId: string, opts: {
  signal?: AbortSignal; maxPages?: number; fetchImpl?: typeof fetch; expectedIncarnation?: string;
} = {}): Promise<NativeBaselineHeader> {
  if (!(NATIVE_BASELINE_SOURCES as readonly string[]).includes(sourceId)) throw new Error('Native baseline is restricted to the six approved existing sources.');
  const authority = currentSubmissionAuthority();
  if (authority && authority.kind !== 'application') throw new Error('Native baseline requires the existing local root operator.');
  if (opts.expectedIncarnation) {
    const [live] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1 AND archived=false', [sourceId]);
    if (!live || live.incarnation !== opts.expectedIncarnation) throw new Error('Native baseline admission source incarnation changed.');
  }
  return withRefreshingLock(engine, syncLockId(sourceId), async lockSignal => {
    const signal = opts.signal ? AbortSignal.any([lockSignal, opts.signal]) : lockSignal;
    const [source] = await engine.executeRaw<NativeSource>('SELECT id,incarnation,local_path,config,archived FROM sources WHERE id=$1', [sourceId]);
    if (!source || source.archived || !['google', 'github'].includes(String(source.config.kind))) throw new Error('Approved native source is unavailable.');
    if (opts.expectedIncarnation && source.incarnation !== opts.expectedIncarnation) throw new Error('Native baseline admission source incarnation changed.');
    const [stopped] = await engine.executeRaw<{ record: { capture_id: string; pages: number } }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', ['incremental-embedding-baseline', `${sourceId}:${source.incarnation}`]);
    if (!stopped) throw new Error('Native baseline requires the installed immutable stopped page census.');
    let header = await nativeBaselineHeader(engine, sourceId, source.incarnation);
    if (header && (header.config_digest !== digest(source.config) || header.capture_id !== stopped.record.capture_id)) throw new Error('Native source incarnation/configuration changed; baseline remains held.');
    if (header?.completed_at || header?.retry_at && Date.parse(header.retry_at) > Date.now()) return header;
    if (!header) {
      header = { version: 1, source_id: sourceId, incarnation: source.incarnation, capture_id: stopped.record.capture_id,
        config_digest: digest(source.config), total: stopped.record.pages, scanned: 0, anchored: 0, held: 0, after_page_id: 0, started_at: new Date().toISOString(), attempts: 0 };
      await saveHeader(engine, header);
    }
    if (!header.census_ready) {
      // Bind the whole immutable old census before any partial provider capture can admit new resources.
      let after = 0, bound = 0, invalid = 0;
      while (true) {
        const rows = await engine.executeRaw<{ old: FrozenNativePage; page: Page | null }>(`SELECT c.completed_keys->0 AS old,to_jsonb(p) AS page FROM op_checkpoints c
          LEFT JOIN pages p ON p.id=(c.completed_keys->0->>'page_id')::bigint AND p.source_id=$2
          WHERE c.op=$1 AND c.fingerprint LIKE $3 AND (c.completed_keys->0->>'page_id')::bigint>$4
          ORDER BY (c.completed_keys->0->>'page_id')::bigint LIMIT 100`, ['incremental-embedding-baseline-page', sourceId, `${sourceId}:${source.incarnation}:%`, after]);
        if (!rows.length) break;
        for (const row of rows) {
          signal.throwIfAborted(); after = row.old.page_id;
          const resource = frozenNativeResourceBinding(source, row.old, row.page);
          if (resource) {
            bound++;
            await engine.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb) ON CONFLICT(op,fingerprint) DO NOTHING',
              [`${NATIVE_BASELINE_OP}-known`, `${sourceId}:${source.incarnation}:${digest(resource)}`, JSON.stringify([{ source_id: sourceId, incarnation: source.incarnation, ...row.old, resource }])]);
          } else invalid++;
        }
      }
      header.census_binding_held = invalid;
      header.census_ready = bound === header.total && invalid === 0;
      await saveHeader(engine, header);
    }
    header = { ...header, attempts: header.attempts + 1, retry_at: undefined, blocked: undefined };
    let read: (resource: string) => Promise<NativeRawProof>;
    try { read = await resourceReader(engine, source, nativeBaselineTransport(opts.fetchImpl ?? fetch), opts.fetchImpl ?? fetch, signal); }
    catch (error) {
      if (signal.aborted) throw error;
      header.blocked = error instanceof NativeBaselineReadStop ? error.reason : 'authorization_blocked';
      if (error instanceof NativeBaselineReadStop) header.retry_at = error.retryAt;
      await saveHeader(engine, header); return header;
    }
    const limit = opts.maxPages ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Native baseline slice must contain 1-1000 pages.');
    const rows = await engine.executeRaw<{ old: FrozenNativePage; page: Page | null }>(`SELECT c.completed_keys->0 AS old,to_jsonb(p) AS page FROM op_checkpoints c
      LEFT JOIN pages p ON p.id=(c.completed_keys->0->>'page_id')::bigint AND p.source_id=$2 WHERE c.op=$1 AND c.fingerprint LIKE $3
      AND ((c.completed_keys->0->>'page_id')::bigint>$4 OR ($6 AND EXISTS (
        SELECT 1 FROM op_checkpoints held WHERE held.op=$7 AND held.fingerprint=$2||':'||$8||':'||(c.completed_keys->0->>'page_id'))))
      ORDER BY CASE WHEN (c.completed_keys->0->>'page_id')::bigint>$4 THEN 0 ELSE 1 END,
        CASE WHEN (c.completed_keys->0->>'page_id')::bigint<=$4 THEN (
          SELECT held.completed_keys->0->>'observed_at' FROM op_checkpoints held
          WHERE held.op=$7 AND held.fingerprint=$2||':'||$8||':'||(c.completed_keys->0->>'page_id')) ELSE NULL END,
        (c.completed_keys->0->>'page_id')::bigint LIMIT $5`,
      ['incremental-embedding-baseline-page', sourceId, `${sourceId}:${source.incarnation}:%`, header.after_page_id, limit,
        header.scanned >= header.total, `${NATIVE_BASELINE_OP}-held`, String(source.incarnation)]);
    for (const row of rows) {
      signal.throwIfAborted();
      const retryHeld = row.old.page_id <= header.after_page_id;
      const heldKey = `${sourceId}:${source.incarnation}:${row.old.page_id}`;
      const hold = async (reason: string) => {
        if (!retryHeld) header.held++;
        await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
          ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys`,
          [`${NATIVE_BASELINE_OP}-held`, heldKey, JSON.stringify([{ source_id: sourceId, incarnation: source.incarnation,
            page_id: row.old.page_id, reason, observed_at: new Date().toISOString() }])]);
      };
      const page = row.page;
      const resource = frozenNativeResourceBinding(source, row.old, page);
      if (!resource || !page?.content_hash || !page.knowledge_revision) { await hold('invalid_stored_resource_binding'); }
      else {
        try {
          const proof = await read(resource);
          if (proof.version !== 1 || proof.resource !== resource || !/^[a-f0-9]{64}$/.test(proof.rawSha256)) throw new NativeBaselineReadStop('resource_identity_mismatch');
          let anchor: NativeBaselineAnchor = { version: 1, source_id: sourceId, incarnation: source.incarnation, capture_id: header.capture_id,
            page_id: page.id, slug: page.slug, origin: page.source_path ?? null, resource, canonical_hash: page.content_hash,
            canonical_revision: page.knowledge_revision, proof, captured_at: new Date().toISOString(),
            original_native_origin: row.old.native_origin, stopped_canonical_sha256: row.old.canonical_sha256 };
          await engine.transaction(async tx => {
            const [liveSource] = await tx.executeRaw<NativeSource>('SELECT id,incarnation,local_path,config,archived FROM sources WHERE id=$1', [sourceId]);
            if (!liveSource || liveSource.archived || liveSource.incarnation !== source.incarnation || digest(liveSource.config) !== header.config_digest) throw new NativeBaselineReadStop('source_identity_mismatch');
            await tx.lockPageKeys([{ sourceId, slug: page.slug }]);
            const live = await tx.readPageSnapshot(page.slug, { sourceId, includeDeleted: true });
            if (!live || live.sourceIncarnation !== source.incarnation || live.page.id !== page.id || live.revision !== page.knowledge_revision || live.page.content_hash !== page.content_hash) throw new NativeBaselineReadStop('page_identity_mismatch');
            const inserted = await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
              ON CONFLICT(op,fingerprint) DO NOTHING RETURNING op`, [`${NATIVE_BASELINE_OP}-resource`, `${sourceId}:${source.incarnation}:${digest(resource)}`, JSON.stringify([anchor])]);
            if (!inserted.length) {
              const [prior] = await tx.executeRaw<{ record: NativeBaselineAnchor }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [`${NATIVE_BASELINE_OP}-resource`, `${sourceId}:${source.incarnation}:${digest(resource)}`]);
              if (prior.record.page_id !== page.id || prior.record.slug !== page.slug) throw new NativeBaselineReadStop('duplicate_resource_binding');
              anchor = prior.record;
            }
            await tx.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb) ON CONFLICT(op,fingerprint) DO NOTHING',
              [`${NATIVE_BASELINE_OP}-page`, `${sourceId}:${source.incarnation}:${page.id}`, JSON.stringify([anchor])]);
          });
          header.proof_chain = digest([header.proof_chain ?? null, anchor]);
          header.anchored++;
          if (retryHeld) {
            header.held--;
            await engine.transaction(async tx => {
              await tx.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [`${NATIVE_BASELINE_OP}-held`, heldKey]);
              await saveHeader(tx, header);
            });
          }
        } catch (error) {
          if (signal.aborted) throw error;
          const stop = error instanceof NativeBaselineReadStop ? error : error instanceof NativeRawProofError
            ? new NativeBaselineReadStop('provider_payload_incomplete')
            : new NativeBaselineReadStop('provider_unavailable', new Date(Date.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(header.attempts, 6))).toISOString());
          if (stop.retryAt || ['authorization_blocked', 'account_mismatch', 'scope_missing'].includes(stop.reason)) {
            header.blocked = stop.reason; header.retry_at = stop.retryAt; await saveHeader(engine, header); return header;
          }
          await hold(stop.reason);
        }
      }
      if (!retryHeld) { header.scanned++; header.after_page_id = row.old.page_id; }
      await saveHeader(engine, header);
    }
    if (header.scanned === header.total && header.held === 0 && header.census_ready) {
      header.completed_at = new Date().toISOString();
      header.completion_sha256 = digest(header);
    }
    else if (header.scanned >= header.total) header.blocked = 'unresolved_resource_bindings';
    await saveHeader(engine, header);
    return header;
  });
}
