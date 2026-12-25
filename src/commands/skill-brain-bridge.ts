/**
 * Lazy brain bridge for G2 (personal skill follow) and G6 (team skill share).
 *
 * Nothing in this module runs until a skill-loop command actually needs the
 * brain (personal-source, follow-dir, share, check --target shared, or
 * post-activate/undo/retire auto-publish when skills.follow.enabled is on).
 * Supports three transports transparently:
 *   1. Thin client (remote_mcp): calls existing MCP tools via callRemoteTool.
 *   2. Local resident serve (PGLite lock held): delegates supported ops via
 *      maybeDelegateLocalOperation without contending for the PGLite lock.
 *   3. Local direct engine: opens the configured engine once, runs ops with
 *      trusted local OperationContext, and always disposes + disconnects cleanly.
 */
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { isThinClient, loadConfig, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import { noBrainError } from '../core/engine-connect.ts';
import { callRemoteTool, RemoteMcpError, unpackToolResult } from '../core/mcp-client.ts';
import { opError, OperationError, type Operation, type OperationContext } from '../core/ops/contract.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { knownNamesOperations, type KnownPerson } from '../core/ops/known-names.ts';
import { skillsCatalogOperations } from '../core/ops/skills-catalog.ts';
import { brainMembershipOperations } from '../core/ops/brain-membership.ts';
import { sourcesOperations } from '../core/ops/sources.ts';
import { persistenceOperations } from '../core/ops/persistence.ts';
import { brainServes, brainShared } from '../core/access/serves.ts';
import { ownerMemberId } from '../core/access/owner.ts';
import { isOwnerOnlySourceConfig } from '../core/access/owner-only.ts';
import { isConnectorSourceKind } from '../core/persistence/connector-identity.ts';
import { skillsSettingsLostOnRestore } from '../core/backup/restored-sources.ts';
import { SOURCE_CONFIG_OBJECT_SQL } from '../core/source-config-sql.ts';
import { writeThroughConfigured } from '../core/persistence/switches.ts';
import { NOT_PAGE_EMBEDDING_LEASE } from '../core/page-embedding-lease.ts';
import { gitChildEnv } from '../core/git-env.ts';
import { spawnSync } from '../core/spawn.ts';
import { maybeDelegateLocalOperation } from '../core/persistence/local-client.ts';
import { PersistenceIpcTransportError } from '../core/persistence/ipc.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import { claimWorktree, getWorktreeBinding, readPersistenceBrain } from '../core/persistence/ownership.ts';
import { runManagedSourceLifecycle } from '../core/persistence/source-lifecycle.ts';
import { activateSharedSkillPersistence } from '../core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../core/persistence/service.ts';
import { hostIdFor } from '../core/persistence/identity.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots } from '../core/persistence/filesystem-guard.ts';
import { publicationEnabled, setSharedSkillPolicy } from '../core/shared-skills/policy.ts';
import type { SharedSkillPolicy } from '../core/shared-skills/model.ts';
import { resolverHome } from '../core/skills/resolver/paths.ts';
import { PERSONAL_SKILLS_SOURCE_DEFAULT, SKILL_SOURCE_ID_RE } from '../core/skills/sync-bundle.ts';
import { redactedErrorMessage } from '../core/audit/redact-connection-info.ts';

export interface SkillBrainCallResult<T = Record<string, unknown>> {
  result: T;
  transport: 'thin_client' | 'local_ipc' | 'local_engine';
}

export interface SkillBrainClient {
  readonly mode: 'thin_client' | 'local_host';
  readonly config: GBrainConfig;
  call<T = Record<string, unknown>>(opName: string, params?: Record<string, unknown>, opts?: { source?: string }): Promise<T>;
  /** Connect or return the local BrainEngine (refuses on thin clients). */
  localEngine(): Promise<BrainEngine>;
  /** Trusted local OperationContext for the local BrainEngine. */
  localContext(sourceId?: string): Promise<OperationContext>;
  /** Dispose persistence consumer and disconnect any engine this client opened. */
  close(): Promise<void>;
}

export interface OpenSkillBrainOptions {
  /** Reuse a pre-opened engine (tests); client will NOT disconnect it on close(). */
  engine?: BrainEngine;
  /** Reuse CLI's connectEngine thunk when dispatched through handleCliOnly. */
  connectEngine?: () => Promise<BrainEngine>;
  /** Override config (tests). */
  config?: GBrainConfig | null;
  /** Override timeout for thin-client MCP calls. */
  timeoutMs?: number;
  /** Override env for paths. */
  env?: NodeJS.ProcessEnv;
}

const LOCAL_OPS: ReadonlyMap<string, Operation> = new Map(
  [
    ...knownNamesOperations,
    ...skillsCatalogOperations,
    ...brainMembershipOperations,
    ...sourcesOperations.filter(op => op.name === 'whoami'),
    ...persistenceOperations.filter(op => op.name === 'get_write_request'),
  ].map(op => [op.name, op]),
);

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };

async function openDirectEngine(config: GBrainConfig): Promise<BrainEngine> {
  const { createEngine } = await import('../core/engine-factory.ts');
  const { connectWithRetry } = await import('../core/db.ts');
  const { hasPendingMigrations } = await import('../core/migrate-pending.ts');
  const engineConfig = toEngineConfig(config);
  const engine = await createEngine(engineConfig);
  await connectWithRetry(engine, engineConfig, { noRetry: process.env.GBRAIN_NO_RETRY_CONNECT === '1' });
  try {
    const { getDbUrlSource } = await import('../core/config.ts');
    const { assertNotForeignDatabase } = await import('../core/foreign-database-guard.ts');
    await assertNotForeignDatabase(engine, { source: getDbUrlSource() });
    if (await hasPendingMigrations(engine)) await engine.initSchema({ ifNeeded: true });
  } catch (e) {
    await engine.disconnect().catch(() => {});
    throw e;
  }
  return engine;
}

export function openSkillBrain(opts: OpenSkillBrainOptions = {}): SkillBrainClient {
  const cfg = opts.config !== undefined ? opts.config : loadConfig();
  if (!cfg && !opts.engine) throw noBrainError();
  const effectiveCfg: GBrainConfig = cfg ?? { engine: 'pglite' };
  const thin = !opts.engine && isThinClient(effectiveCfg);

  let ownedEngine: BrainEngine | null = null;
  const externalEngine = opts.engine ?? null;

  const ensureEngine = async (): Promise<BrainEngine> => {
    if (externalEngine) return externalEngine;
    if (thin) {
      throw opError(
        'requires_local_engine',
        `This install is a thin client of ${effectiveCfg.remote_mcp!.mcp_url}; run this command on the brain host.`,
        'Host-side provisioning and publisher proposal approvals run on the brain host where the canonical database and source roots live.',
      );
    }
    if (!ownedEngine) {
      ownedEngine = opts.connectEngine ? await opts.connectEngine() : await openDirectEngine(effectiveCfg);
    }
    return ownedEngine;
  };

  const makeCtx = async (sourceId?: string): Promise<OperationContext> => {
    const engine = await ensureEngine();
    return {
      engine,
      config: effectiveCfg,
      remote: false,
      sourceId: sourceId ?? 'default',
      dryRun: false,
      logger: NOOP_LOGGER,
    };
  };

  return {
    mode: thin ? 'thin_client' : 'local_host',
    config: effectiveCfg,

    async call<T = Record<string, unknown>>(opName: string, params: Record<string, unknown> = {}, callOpts: { source?: string } = {}): Promise<T> {
      if (thin) {
        try {
          const raw = await callRemoteTool(effectiveCfg, opName, params, { timeoutMs: opts.timeoutMs ?? 60_000 });
          return unpackToolResult<T>(raw);
        } catch (err) {
          if (err instanceof RemoteMcpError && err.reason === 'tool_error') {
            const d = err.detail ?? {};
            const code = typeof d.canonical_code === 'string' ? d.canonical_code : (typeof d.code === 'string' ? d.code : 'remote_error');
            const message = typeof d.message === 'string' ? d.message : err.message;
            const suggestion = typeof d.suggestion === 'string' ? d.suggestion : 'Inspect the remote server error and retry.';
            const opErr = new OperationError(code, message, suggestion);
            if (typeof d.server_detail === 'string') opErr.detail = d.server_detail;
            throw opErr;
          }
          throw err;
        }
      }
      if (!externalEngine && !ownedEngine) {
        try {
          const delegated = await maybeDelegateLocalOperation(opName, { ...params }, effectiveCfg, {
            source: callOpts.source ?? (typeof params.source_id === 'string' ? params.source_id : undefined),
            timeoutMs: opts.timeoutMs ?? 60_000,
          });
          if (delegated.handled) { (await import('../cli/op-notices.ts')).keepHostNotices(delegated.meta?.gbrain_notices); return delegated.result as T; }
        } catch (err) {
          // If PGLite lock is held by a resident serve that refused, errored, or failed IPC transport, propagate; never race PGLite.
          if (err instanceof OperationError || err instanceof PersistenceIpcTransportError) throw err;
        }
      }
      const op = LOCAL_OPS.get(opName);
      if (!op) {
        if (opName === 'get_brain_identity') {
          const engine = await ensureEngine();
          const brain = await readPersistenceBrain(engine);
          return { brain_id: brain.brain_id } as unknown as T;
        }
        throw opError('invalid_params', `Operation "${opName}" is not supported by the local skill bridge.`, 'Check the operation name and retry.');
      }
      const ctx = await makeCtx(callOpts.source ?? (typeof params.source_id === 'string' ? params.source_id : undefined));
      return (await op.handler(ctx, params)) as T;
    },

    localEngine: ensureEngine,
    localContext: makeCtx,

    async close(): Promise<void> {
      if (!ownedEngine) return;
      const eng = ownedEngine;
      ownedEngine = null;
      await disposePersistenceConsumer(eng).catch(() => {});
      await eng.disconnect().catch(() => {});
    },
  };
}

export type KnownNamesFetchResult =
  | { ok: true; people: KnownPerson[]; brain_scope: string; digest: string }
  | { ok: false; code: string; message: string };

/**
 * Fetch the full G8 known_names roster from the active brain (local host,
 * resident PGLite serve, or thin client over MCP). Never writes to disk and
 * never logs a name. Fails closed when the brain is unreachable or changes mid-page.
 */
export async function fetchKnownNamesFromBrain(
  opts: OpenSkillBrainOptions & { source?: string; maxPages?: number } = {},
): Promise<KnownNamesFetchResult> {
  let client: SkillBrainClient;
  try {
    client = openSkillBrain(opts);
  } catch (err) {
    return {
      ok: false,
      code: err instanceof OperationError ? err.code : 'no_brain',
      message: redactedErrorMessage(err),
    };
  }
  try {
    const people: KnownPerson[] = [];
    let cursor: string | undefined;
    let brainScope = '';
    let digest = '';
    const maxPages = opts.maxPages ?? 100;
    for (let page = 0; page < maxPages; page++) {
      const params: Record<string, unknown> = {
        ...(opts.source ? { source_id: opts.source } : {}),
        ...(cursor ? { cursor } : {}),
      };
      const res = await client.call<{
        brain_scope?: string;
        digest?: string;
        people?: KnownPerson[];
        next_cursor?: string;
      }>('known_names', params, { source: opts.source });
      if (typeof res?.brain_scope !== 'string' || typeof res?.digest !== 'string' || !Array.isArray(res?.people)) {
        return { ok: false, code: 'known_names_unavailable', message: 'The brain returned an unexpected known_names response.' };
      }
      brainScope = res.brain_scope;
      digest = res.digest;
      people.push(...res.people);
      if (!res.next_cursor) return { ok: true, people, brain_scope: brainScope, digest };
      cursor = res.next_cursor;
    }
    return { ok: false, code: 'known_names_truncated', message: `known_names exceeded ${maxPages} pages; refusing partial names list.` };
  } catch (err) {
    return {
      ok: false,
      code: err instanceof OperationError ? err.code : 'known_names_unavailable',
      message: redactedErrorMessage(err),
    };
  } finally {
    await client.close();
  }
}

export interface BrainSharingStatus {
  is_shared: boolean;
  reasons: string[];
  serves: 'one' | 'several';
  owner_member: string | null;
  enabled_members: string[];
}

/**
 * Determine whether a local brain is a single-owner personal brain or a
 * shared/team brain using GBrain's canonical access primitives.
 */
function isPreAccessSchemaError(err: unknown): boolean {
  return isMissingSchemaObject(err, 'table', ['access_members', 'access_tokens', 'oauth_clients'])
    || isMissingSchemaObject(err, 'column', ['member_id', 'disabled_at', 'tombstoned_at']);
}

export async function detectBrainSharing(engine: BrainEngine): Promise<BrainSharingStatus> {
  const [servesView, shared, owner, companyRows] = await Promise.all([
    brainServes(engine).catch(err => {
      rethrowCapabilityRefusal(err);
      if (!isPreAccessSchemaError(err)) throw err;
      return { serves: 'one' as const, from: 'members' as const, enabled_members: [] as string[], since: null };
    }),
    brainShared(engine).catch(err => {
      rethrowCapabilityRefusal(err);
      if (!isPreAccessSchemaError(err)) throw err;
      return false;
    }),
    ownerMemberId(engine),
    engine.executeRaw<{ id: string }>("SELECT id FROM sources WHERE NOT archived AND config->'company_brain' IS NOT NULL LIMIT 1"),
  ]);
  const reasons: string[] = [];
  if (servesView.serves === 'several') reasons.push(`brain serves several people (from ${servesView.from})`);
  if (shared) reasons.push('non-owner member or credential holds access to this brain');
  if (companyRows.length > 0) reasons.push(`company_brain profile configured on source "${companyRows[0]!.id}"`);
  return {
    is_shared: reasons.length > 0,
    reasons,
    serves: servesView.serves,
    owner_member: owner,
    enabled_members: servesView.enabled_members,
  };
}

export interface ProvisionSkillSourceResult {
  source_id: string;
  source_incarnation: string;
  root: string;
  created_source: boolean;
  activated_persistence: boolean;
  policy_epoch: string;
  default_untouched: true;
}

const FULL_SKILL_POLICY: SharedSkillPolicy = {
  version: 1,
  enabled: true,
  classes: ['prose', 'reference', 'asset', 'script'],
  audiences: ['readers'],
  requirements: [],
  allow_follow: true,
};

function ensureSafeRootDir(rootPath: string): string {
  const abs = resolve(rootPath);
  if (!existsSync(abs)) {
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    mkdirSync(abs, { recursive: true, mode: 0o700 });
  }
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw opError('local_conflict', `Skill source root ${abs} must be a real directory, not a symlink.`, 'Pass a real local directory path.');
  }
  const real = realpathSync(abs);
  if (real !== abs) return real;
  return abs;
}

function existingAncestor(path: string): string {
  let cur = resolve(path);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

function refuseEnclosingGitWorktree(targetRoot: string): void {
  const abs = resolve(targetRoot);
  const anc = existingAncestor(abs);
  const resolvedAbs = existsSync(abs) ? realpathSync(abs) : abs;
  let enclosingTop: string | null = null;
  const git = spawnSync('git', ['-C', anc, 'rev-parse', '--show-toplevel'], { env: gitChildEnv(), encoding: 'utf8', timeout: 15_000 });
  if (git.status === 0 && git.stdout.trim()) {
    enclosingTop = resolve(git.stdout.trim());
  } else {
    let cur = anc;
    while (true) {
      if (existsSync(join(cur, '.git'))) { enclosingTop = cur; break; }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  if (!enclosingTop) return;
  const resolvedTop = existsSync(enclosingTop) ? realpathSync(enclosingTop) : enclosingTop;
  if (resolvedTop !== resolvedAbs) {
    throw opError(
      'local_conflict',
      `Skill source root ${abs} is inside another Git worktree (${enclosingTop}); provisioning will not claim an enclosing repository.`,
      'Pass --path outside any existing Git repository, or omit --path to use the dedicated skill-sources folder.',
    );
  }
}

const DISABLED_SKILL_POLICY: SharedSkillPolicy = {
  version: 1,
  enabled: false,
  classes: ['prose'],
  audiences: [],
  requirements: [],
  allow_follow: false,
};

async function assertUnmanagedPreconditions(engine: BrainEngine, sourceId: string): Promise<void> {
  const writeThrough = writeThroughConfigured(await engine.getConfig('sync.write_through'));
  if (writeThrough) {
    const [otherSources, boundRows, fallbackRepo] = await Promise.all([
      engine.executeRaw<{ id: string; kind: string | null; local_path: string | null }>(
        "SELECT id, config->>'kind' AS kind, local_path FROM sources WHERE NOT archived AND id <> $1",
        [sourceId],
      ),
      engine.executeRaw<{ source_id: string }>(
        "SELECT b.source_id FROM persistence_source_bindings b JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation JOIN persistence_worktrees w ON w.id=b.worktree_id WHERE NOT s.archived AND w.state='active'",
      ),
      engine.getConfig('sync.repo_path'),
    ]);
    const bound = new Set(boundRows.map(r => r.source_id));
    for (const s of otherSources) {
      if (isConnectorSourceKind(s.kind)) continue;
      const root = s.local_path || (s.id === 'default' ? fallbackRepo : null);
      if (root && !bound.has(s.id)) {
        throw opError(
          'writer_registration_required',
          `Source '${s.id}' has a checkout path (${root}) without a registered canonical owner while sync.write_through is on, so provisioning stopped before making any changes.`,
          `Either claim source '${s.id}' first (gbrain sources writer claim ${s.id} --path ${root} --dry-run --json), or switch to database-only mode (gbrain config set sync.write_through false) before re-running.`,
        );
      }
    }
  }
  const [locks, pendingReq, pendingEff] = await Promise.all([
    engine.executeRaw<{ id: string }>(`SELECT id FROM gbrain_cycle_locks WHERE ${NOT_PAGE_EMBEDDING_LEASE} LIMIT 1`),
    engine.executeRaw<{ id: string }>("SELECT id FROM persistence_requests WHERE state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL LIMIT 1"),
    engine.executeRaw<{ id: string }>("SELECT id FROM persistence_effects WHERE state IN ('queued','running') OR recovery IS NOT NULL LIMIT 1"),
  ]);
  if (locks.length || pendingReq.length || pendingEff.length) {
    throw opError(
      'writer_not_quiesced',
      'Active background jobs or pending persistence writes exist on this brain, so managed skill persistence was not activated and nothing changed.',
      'Wait for background jobs and pending writes to settle (check gbrain sources writer status --json), then retry.',
    );
  }
}

/**
 * Provision a dedicated skills source on either a repo-less, --db-only, or
 * git-backed brain without ever modifying the existing `default` memory source
 * (uc7, uc14). Claims a canonical directory under GBRAIN_HOME/.gbrain/skill-sources/
 * (or the explicit rootPath), enables protocol-2 shared-skill persistence if
 * needed, and approves the source's follow/publish policy.
 */
export async function provisionSkillSource(
  engine: BrainEngine,
  ctx: OperationContext,
  opts: {
    sourceId?: string;
    name?: string;
    ownerOnly: boolean;
    rootPath?: string;
    allowPolicyUpdate?: boolean;
    enableRemotePublish?: boolean;
    initialClasses?: SharedSkillPolicy['classes'];
    initialAllowFollow?: boolean;
    env?: NodeJS.ProcessEnv;
  },
): Promise<ProvisionSkillSourceResult> {
  const sourceId = opts.sourceId?.trim() || PERSONAL_SKILLS_SOURCE_DEFAULT;
  if (!SKILL_SOURCE_ID_RE.test(sourceId)) {
    throw opError('invalid_params', `Invalid source id "${sourceId}".`, 'Use lowercase letters, digits, dashes or underscores (1-64 characters).');
  }
  if (sourceId === 'default') {
    throw opError(
      opts.ownerOnly ? 'skill_personal_source_unavailable' : 'invalid_params',
      'Skill sync and team share require a dedicated skills source so the default memory source stays untouched.',
      opts.ownerOnly ? 'Omit --source or choose a dedicated source id such as personal-skills.' : 'Pass a dedicated shared skills source id after --to (never default).',
    );
  }

  const brain = await readPersistenceBrain(engine);
  const defaultRoot = join(resolverHome(opts.env), 'skill-sources', brain.brain_id, sourceId);

  const [existing] = await engine.executeRaw<{
    id: string;
    incarnation: string;
    archived: boolean;
    local_path: string | null;
    config: unknown;
  }>(
    'SELECT id, incarnation, archived, local_path, config FROM sources WHERE id=$1',
    [sourceId],
  );

  if (existing?.archived) {
    throw opError('source_changed', `Source "${sourceId}" is archived.`, 'Pick another source id or unarchive it before enabling skills there.');
  }
  const lost = existing ? await skillsSettingsLostOnRestore(engine, sourceId, existing.config) : null;
  const existingOwnerOnly = existing ? isOwnerOnlySourceConfig(existing.config) || lost?.owner_only === true : false;
  if (!opts.ownerOnly && existingOwnerOnly) {
    throw opError(
      'invalid_params',
      `Source "${sourceId}" is owner-only; team skill sharing cannot publish into an owner-only personal skills source.`,
      'Choose a shared team skills source id after --to, or use gbrain skills personal-source / follow-dir for personal skills.',
    );
  }

  const plannedRoot = existing?.local_path ?? opts.rootPath ?? defaultRoot;
  if (!existing?.local_path) refuseEnclosingGitWorktree(plannedRoot);

  // Pre-validate unmanaged brain preconditions BEFORE inserting any source or claiming a worktree so failures leave zero orphaned state.
  if (!brain.enabled || !brain.skill_bundles_enabled || brain.writer_protocol_floor !== 2) {
    await assertUnmanagedPreconditions(engine, sourceId);
  }

  let createdSource = false;
  let incarnation: string;
  let root: string;

  const configObj = opts.ownerOnly
    ? { kind: 'personal_skills', owner_only: true }
    : { kind: 'shared_skills', owner_only: false };
  const sourceName = opts.name ?? (opts.ownerOnly ? (sourceId === PERSONAL_SKILLS_SOURCE_DEFAULT ? 'Personal skills' : `Personal skills (${sourceId})`) : sourceId);

  if (!existing) {
    root = ensureSafeRootDir(plannedRoot);
    if (brain.enabled) {
      await runManagedSourceLifecycle(engine, {
        operation: 'add',
        sourceId,
        name: sourceName,
        path: root,
        config: configObj,
        createDirectory: true,
      });
      const [row] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [sourceId]);
      incarnation = row!.incarnation;
    } else {
      const [inserted] = await engine.executeRaw<{ incarnation: string }>(
        'INSERT INTO sources(id, name, local_path, config) VALUES($1, $2, $3, $4::text::jsonb) RETURNING incarnation',
        [sourceId, sourceName, root, JSON.stringify(configObj)],
      );
      incarnation = inserted!.incarnation;
    }
    createdSource = true;
  } else {
    if (opts.ownerOnly && !existingOwnerOnly) {
      const [pageCount] = await engine.executeRaw<{ n: number }>(
        'SELECT COUNT(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL',
        [sourceId],
      );
      if (Number(pageCount?.n ?? 0) > 0) {
        throw opError(
          'skill_personal_source_unavailable',
          `Source "${sourceId}" already holds memory pages and is not marked owner_only.`,
          'Pick a dedicated source id (such as personal-skills) so existing memory sources stay untouched.',
        );
      }
      await engine.executeRaw(
        `UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"kind":"personal_skills","owner_only":true}'::jsonb WHERE id=$1 AND incarnation=$2::uuid`,
        [sourceId, existing.incarnation],
      );
    } else if (lost?.kind === configObj.kind) {
      await engine.updateSourceConfig(sourceId, { ...lost });
    }
    incarnation = existing.incarnation;
    root = ensureSafeRootDir(plannedRoot);
    if (!existing.local_path) {
      if (brain.enabled) {
        await runManagedSourceLifecycle(engine, {
          operation: 'claim',
          sourceId,
          path: root,
          createDirectory: true,
        });
      } else {
        await engine.executeRaw(
          `UPDATE sources SET local_path=$1, config=${SOURCE_CONFIG_OBJECT_SQL} - ARRAY['managed_clone', 'url_clone']::text[] WHERE id=$2 AND incarnation=$3::uuid AND local_path IS NULL`,
          [root, sourceId, incarnation],
        );
      }
    }
  }

  let binding = await getWorktreeBinding(engine, sourceId);
  if (!binding || binding.source_incarnation !== incarnation) {
    if (brain.enabled) {
      await runManagedSourceLifecycle(engine, {
        operation: 'claim',
        sourceId,
        path: root,
        createDirectory: true,
      });
      binding = await getWorktreeBinding(engine, sourceId);
    } else {
      binding = await claimWorktree(engine, sourceId, root);
    }
  }
  if (!binding) {
    throw opError('owner_unavailable', `Could not bind canonical root for source "${sourceId}".`, 'Run gbrain sources writer status --json to inspect bindings.');
  }

  let activatedPersistence = false;
  const freshBrain = await readPersistenceBrain(engine);
  if (!freshBrain.skill_bundles_enabled || !freshBrain.enabled || freshBrain.writer_protocol_floor !== 2) {
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    activatedPersistence = true;
  } else {
    const hostId = hostIdFor(engine);
    await engine.executeRaw(
      `INSERT INTO persistence_writer_protocols(worktree_id, host_id, owner_epoch, protocol_version)
        VALUES($1::uuid, $2::uuid, $3, 2)
        ON CONFLICT(worktree_id, host_id) DO UPDATE SET
          owner_epoch=excluded.owner_epoch, protocol_version=2, registered_at=now()`,
      [binding.worktree_id, hostId, binding.owner_epoch],
    );
    await refreshManagedFilesystemRoots(engine, managedFilesystemDatastorePath(engine));
  }

  if (opts.enableRemotePublish === true && !(await publicationEnabled({ ...ctx, engine }))) {
    // Before enabling mcp.publish_skills globally:
    // 1. Refuse if another active source already has an enabled shared_skill_policies row (flipping global publish would silently expose it).
    // 2. Lock down other unpolicied sources explicitly so unrelated sources never inherit legacySharedSkillPolicy(true).
    const otherSources = await engine.executeRaw<{ id: string; has_policy: boolean; policy_enabled: boolean }>(
      `SELECT s.id, (p.source_id IS NOT NULL) AS has_policy, COALESCE((p.policy->>'enabled')::boolean, false) AS policy_enabled
         FROM sources s
         LEFT JOIN shared_skill_policies p ON p.source_id=s.id AND p.source_incarnation=s.incarnation
         WHERE NOT s.archived AND s.id <> $1`,
      [sourceId],
    );
    const alreadyEnabledOthers = otherSources.filter(o => o.has_policy && o.policy_enabled).map(o => o.id);
    if (alreadyEnabledOthers.length > 0) {
      throw opError(
        'local_conflict',
        `Cannot flip mcp.publish_skills=true automatically because other source(s) already have enabled skill policies (${alreadyEnabledOthers.join(', ')}); enabling global publication would expose them.`,
        'Review or disable those sources\' skill policies first (or set mcp.publish_skills explicitly after auditing them), then retry.',
      );
    }
    for (const other of otherSources) {
      if (!other.has_policy) {
        await setSharedSkillPolicy({ ...ctx, engine, sourceId: other.id }, other.id, DISABLED_SKILL_POLICY, null);
      }
    }
    await engine.setConfig('mcp.publish_skills', 'true');
  }

  const initialPolicy: SharedSkillPolicy = opts.ownerOnly
    ? FULL_SKILL_POLICY
    : {
        version: 1,
        enabled: true,
        classes: [...new Set(['prose', ...(opts.initialClasses ?? [])])] as SharedSkillPolicy['classes'],
        audiences: ['readers'],
        requirements: [],
        allow_follow: opts.initialAllowFollow === true,
      };

  const [polRow] = await engine.executeRaw<{ epoch: string; policy: SharedSkillPolicy }>(
    'SELECT epoch, policy FROM shared_skill_policies WHERE source_id=$1 AND source_incarnation=$2::uuid',
    [sourceId, incarnation],
  );
  let policyEpoch = polRow?.epoch ?? '';
  if (!polRow && (createdSource || opts.allowPolicyUpdate === true)) {
    const res = await setSharedSkillPolicy({ ...ctx, engine, sourceId }, sourceId, initialPolicy, null);
    policyEpoch = res.policy_epoch;
  } else if (polRow && opts.allowPolicyUpdate === true && (!polRow.policy?.enabled || !polRow.policy?.allow_follow)) {
    const res = await setSharedSkillPolicy({ ...ctx, engine, sourceId }, sourceId, initialPolicy, polRow.epoch);
    policyEpoch = res.policy_epoch;
  }

  return {
    source_id: sourceId,
    source_incarnation: incarnation,
    root,
    created_source: createdSource,
    activated_persistence: activatedPersistence,
    policy_epoch: policyEpoch,
    default_untouched: true,
  };
}
