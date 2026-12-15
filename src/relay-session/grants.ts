/**
 * Cryptographic grant minting, Ed25519 key generation, and role x resource
 * authorization helpers for GBrain Agent Relay v2.
 */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { decodeRelayV2X25519PublicKeyDer } from './mailbox-e2ee.ts';
import { writePrivateTokenFile } from './paths.ts';
import type { RelayV2Store } from './store.ts';
import {
  RELAY_V2_DEFAULT_GRANT_TTL_DAYS,
  RELAY_V2_MAILBOX_SCOPES,
  RELAY_V2_TOKEN_PREFIX,
  type RelayV2GrantRecord,
  type RelayV2IsolationLevel,
  type RelayV2MailboxScope,
  type RelayV2RequireRoute,
  type RelayV2RiskTier,
  type RelayV2Role,
  type RelayV2WorkerTrustTier,
} from './types.ts';

const ED25519_SPKI_PREFIX_HEX = '302a300506032b6570032100';
const MAILBOX_SCOPE_SET: ReadonlySet<string> = new Set(RELAY_V2_MAILBOX_SCOPES);

export const RELAY_V2_VALID_ROLES: readonly RelayV2Role[] = ['controller', 'observer', 'worker', 'admin', 'peer'] as const;
export const RELAY_V2_VALID_REQUIRE_ROUTES: readonly RelayV2RequireRoute[] = ['any', 'loopback', 'tailnet'] as const;
export const RELAY_V2_VALID_ISOLATION_LEVELS: readonly RelayV2IsolationLevel[] = [
  'os_isolated',
  'same_uid_advisory',
] as const;
export const RELAY_V2_VALID_TRUST_TIERS: readonly RelayV2WorkerTrustTier[] = [
  'owner_only',
  'standard',
  'sandboxed',
] as const;

export function hashRelayV2Token(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function mintRelayV2BearerToken(): { token: string; token_sha256: string } {
  const token = `${RELAY_V2_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
  return { token, token_sha256: hashRelayV2Token(token) };
}

export function generateRelayV2Ed25519Keypair(): {
  publicKeyB64Url: string;
  privateKeyPem: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const rawPub = spkiDer.subarray(spkiDer.length - 32);
  return {
    publicKeyB64Url: rawPub.toString('base64url'),
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }) as string,
  };
}

export function decodeRelayV2Ed25519PublicKeyDer(publicKeyB64Url: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(publicKeyB64Url)) return null;
  const raw = Buffer.from(publicKeyB64Url, 'base64url');
  if (raw.length !== 32 || raw.toString('base64url') !== publicKeyB64Url) return null;
  return Buffer.concat([Buffer.from(ED25519_SPKI_PREFIX_HEX, 'hex'), raw]);
}

function defaultScopesForRole(role: RelayV2Role): string[] {
  switch (role) {
    case 'observer':
      return ['session:read'];
    case 'controller':
      return ['session:read', 'session:control'];
    case 'worker':
      return ['worker:exec'];
    case 'admin':
      return ['admin:*'];
    case 'peer':
      return [...RELAY_V2_MAILBOX_SCOPES];
  }
}

function validateRoleScopes(role: RelayV2Role, scopes: readonly string[]): void {
  if (scopes.length === 0) {
    throw new Error(`Grant role "${role}" requires at least one scope`);
  }
  if (role === 'observer') {
    for (const s of scopes) {
      if (s !== 'session:read') {
        throw new Error(`Observer grant may only carry scope "session:read" (got "${s}")`);
      }
    }
  } else if (role === 'worker') {
    for (const s of scopes) {
      if (s !== 'worker:exec') {
        throw new Error(`Worker grant may only carry scope "worker:exec" (got "${s}")`);
      }
    }
  } else if (role === 'admin') {
    for (const s of scopes) {
      if (s !== 'admin:*') {
        throw new Error(`Admin grant may only carry scope "admin:*" (got "${s}")`);
      }
    }
  } else if (role === 'controller') {
    for (const s of scopes) {
      if (s !== 'session:read' && s !== 'session:control' && s !== 'session:approve') {
        throw new Error(`Controller grant received unsupported scope "${s}"`);
      }
    }
  } else if (role === 'peer') {
    for (const s of scopes) {
      if (!MAILBOX_SCOPE_SET.has(s)) {
        throw new Error(`Peer grant received unsupported scope "${s}" (allowed: ${RELAY_V2_MAILBOX_SCOPES.join(', ')})`);
      }
    }
  }
}

export interface IssueRelayV2GrantOpts {
  principal_id: string;
  label?: string;
  role: RelayV2Role;
  authMode?: 'bearer' | 'ed25519' | 'both';
  ed25519_pubkey_b64url?: string;
  x25519_pubkey_b64url?: string;
  require_route?: RelayV2RequireRoute;
  allowed_tailnet_node_id?: string;
  allowed_tailnet_tag?: string;
  bound_target_id?: string;
  bound_session_id?: string;
  max_isolation_level?: RelayV2IsolationLevel;
  worker_trust_tier?: RelayV2WorkerTrustTier;
  worker_allowed_drivers?: string[];
  worker_allowed_roots?: string[];
  scopes?: string[];
  allowed_targets?: string[];
  allowed_harnesses?: string[];
  max_concurrent_sessions?: number;
  max_lanes?: number;
  taint_flags?: string[];
  ttl_seconds?: number;
  out_token_file?: string;
  out_key_file?: string;
  now?: Date;
}

export interface IssuedRelayV2Grant {
  grant: RelayV2GrantRecord;
  token?: string;
  token_file?: string;
  key_file?: string;
  ed25519_private_key_pem?: string;
}

export function issueRelayV2Grant(store: RelayV2Store, opts: IssueRelayV2GrantOpts): IssuedRelayV2Grant {
  const principalId = opts.principal_id.trim();
  if (!principalId || principalId.length > 128) {
    throw new Error('principal_id must be a non-empty string up to 128 characters');
  }
  if (!RELAY_V2_VALID_ROLES.includes(opts.role)) {
    throw new Error(`Invalid role "${String(opts.role)}"`);
  }
  const requireRoute = opts.require_route ?? 'any';
  if (!RELAY_V2_VALID_REQUIRE_ROUTES.includes(requireRoute)) {
    throw new Error(`Invalid require_route "${String(requireRoute)}"`);
  }
  if ((opts.allowed_tailnet_node_id || opts.allowed_tailnet_tag) && requireRoute !== 'tailnet') {
    throw new Error('allowed_tailnet_node_id / allowed_tailnet_tag require require_route="tailnet"');
  }
  if (opts.allowed_tailnet_tag && !/^tag:[A-Za-z0-9_-]+$/.test(opts.allowed_tailnet_tag)) {
    throw new Error('allowed_tailnet_tag must match ^tag:[A-Za-z0-9_-]+$');
  }

  if (opts.bound_session_id && opts.role !== 'observer') {
    throw new Error('bound_session_id is only permitted on role="observer" grants');
  }
  if (opts.role === 'peer' && opts.bound_target_id) {
    throw new Error('bound_target_id is not permitted on role="peer" grants');
  }
  if (opts.x25519_pubkey_b64url) {
    if (opts.role !== 'peer') {
      throw new Error('x25519_pubkey_b64url is only permitted on role="peer" grants');
    }
    if (!decodeRelayV2X25519PublicKeyDer(opts.x25519_pubkey_b64url)) {
      throw new Error('x25519_pubkey_b64url must be a 43-character base64url raw 32-byte X25519 public key');
    }
  }

  const taintFlags = opts.taint_flags ?? [];
  if (taintFlags.includes('agent_in_session') && (opts.role !== 'observer' || !opts.bound_session_id)) {
    throw new Error('taint "agent_in_session" requires role="observer" and bound_session_id');
  }

  if (opts.role === 'worker') {
    if (!opts.bound_target_id || !opts.max_isolation_level || !opts.worker_trust_tier) {
      throw new Error('worker grants require --bind-target, --isolation, and --trust-tier');
    }
    if (!RELAY_V2_VALID_ISOLATION_LEVELS.includes(opts.max_isolation_level)) {
      throw new Error(`Invalid isolation level "${String(opts.max_isolation_level)}"`);
    }
    if (!RELAY_V2_VALID_TRUST_TIERS.includes(opts.worker_trust_tier)) {
      throw new Error(`Invalid worker trust tier "${String(opts.worker_trust_tier)}"`);
    }
  }

  if (opts.role === 'admin') {
    const targetsRestricted =
      opts.allowed_targets !== undefined &&
      !(opts.allowed_targets.length === 1 && opts.allowed_targets[0] === '*');
    const harnessesRestricted =
      opts.allowed_harnesses !== undefined &&
      !(opts.allowed_harnesses.length === 1 && opts.allowed_harnesses[0] === '*');
    if (targetsRestricted || harnessesRestricted) {
      throw new Error(
        'Admin grants cannot be scoped with allowed_targets or allowed_harnesses; issue a controller or observer grant instead',
      );
    }
  }

  const scopes = opts.scopes !== undefined ? [...opts.scopes] : defaultScopesForRole(opts.role);
  validateRoleScopes(opts.role, scopes);

  const authMode = opts.authMode ?? (opts.ed25519_pubkey_b64url ? 'ed25519' : 'bearer');
  let token: string | undefined;
  let tokenSha256: string | null = null;
  let pubkey: string | null = null;
  let generatedPrivPem: string | undefined;

  if (authMode === 'bearer' || authMode === 'both') {
    ({ token, token_sha256: tokenSha256 } = mintRelayV2BearerToken());
  }
  if (authMode === 'ed25519' || authMode === 'both') {
    if (opts.ed25519_pubkey_b64url) {
      if (!decodeRelayV2Ed25519PublicKeyDer(opts.ed25519_pubkey_b64url)) {
        throw new Error('ed25519_pubkey_b64url must be a 43-character base64url raw 32-byte Ed25519 public key');
      }
      pubkey = opts.ed25519_pubkey_b64url;
    } else {
      const kp = generateRelayV2Ed25519Keypair();
      pubkey = kp.publicKeyB64Url;
      generatedPrivPem = kp.privateKeyPem;
    }
  }

  const now = opts.now ?? new Date();
  const ttlSec = opts.ttl_seconds ?? RELAY_V2_DEFAULT_GRANT_TTL_DAYS * 86_400;
  if (!Number.isFinite(ttlSec) || ttlSec < 60) {
    throw new Error('ttl_seconds must be at least 60');
  }
  const expiresAt = new Date(now.getTime() + ttlSec * 1000).toISOString();

  if (opts.out_token_file && !token) {
    throw new Error('--out-token-file requires Bearer token auth (use --auth bearer or --auth both)');
  }
  if (opts.out_key_file && !generatedPrivPem) {
    throw new Error('--out-key-file requires generating an Ed25519 keypair (--auth ed25519 or --auth both without --pubkey)');
  }

  // Write private credential files BEFORE inserting into SQLite so any file
  // error leaves zero orphaned active grants in relay-v2.sqlite.
  let tokenFile: string | undefined;
  let keyFile: string | undefined;
  try {
    if (opts.out_token_file && token) {
      tokenFile = writePrivateTokenFile(opts.out_token_file, `${token}\n`, { overwrite: false });
    }
    if (opts.out_key_file && generatedPrivPem) {
      keyFile = writePrivateTokenFile(opts.out_key_file, generatedPrivPem, { overwrite: false });
    }

    const grant = store.createGrant({
      principal_id: principalId,
      label: opts.label?.trim() || `${opts.role}:${principalId}`,
      role: opts.role,
      token_sha256: tokenSha256,
      ed25519_pubkey_b64url: pubkey,
      x25519_pubkey_b64url: opts.x25519_pubkey_b64url ?? null,
      require_route: requireRoute,
      allowed_tailnet_node_id: opts.allowed_tailnet_node_id ?? null,
      allowed_tailnet_tag: opts.allowed_tailnet_tag ?? null,
      bound_target_id: opts.bound_target_id ?? null,
      bound_session_id: opts.bound_session_id ?? null,
      max_isolation_level: opts.max_isolation_level ?? null,
      worker_trust_tier: opts.worker_trust_tier ?? null,
      worker_allowed_drivers: opts.worker_allowed_drivers ?? null,
      worker_allowed_roots: opts.worker_allowed_roots ?? null,
      scopes,
      allowed_targets: opts.allowed_targets ?? ['*'],
      allowed_harnesses: opts.allowed_harnesses ?? ['*'],
      max_concurrent_sessions: opts.max_concurrent_sessions ?? 8,
      max_lanes: opts.max_lanes ?? 4,
      taint_flags: taintFlags,
      created_at: now.toISOString(),
      expires_at: expiresAt,
    });

    return {
      grant,
      ...(token ? { token } : {}),
      ...(tokenFile ? { token_file: tokenFile } : {}),
      ...(keyFile ? { key_file: keyFile } : {}),
      ...(generatedPrivPem ? { ed25519_private_key_pem: generatedPrivPem } : {}),
    };
  } catch (err) {
    // Clean up newly written files if a later step (second file or DB insert) threw.
    for (const written of [tokenFile, keyFile]) {
      if (written) {
        try {
          unlinkSync(written);
        } catch { // silent-read-ok: best-effort cleanup of newly created token/key file on DB failure
        }
      }
    }
    throw err;
  }
}

export type RelayV2AuthzAction =
  | { surface: 'read'; session_id?: string; owner_principal_id?: string; target_id?: string; harness_id?: string }
  | { surface: 'control'; owner_principal_id?: string; target_id?: string; harness_id?: string }
  | { surface: 'approve'; owner_principal_id?: string; risk_tier: RelayV2RiskTier; target_id?: string; harness_id?: string }
  | { surface: 'worker'; target_id: string }
  | { surface: 'webhook_cli' }
  | { surface: 'mailbox'; scope: RelayV2MailboxScope };

export type RelayV2AuthzDecision =
  | { allowed: true }
  | { allowed: false; status: 403 | 404; reason: string };

/**
 * Role x Resource authorization matrix (Section 7.2).
 */
export function authorizeRelayV2Grant(
  grant: RelayV2GrantRecord,
  action: RelayV2AuthzAction,
  nowMs: number = Date.now(),
): RelayV2AuthzDecision {
  if (grant.revoked_at !== null) {
    return { allowed: false, status: 403, reason: 'grant_revoked' };
  }
  if (!(Date.parse(grant.expires_at) > nowMs)) {
    return { allowed: false, status: 403, reason: 'grant_expired' };
  }

  if (action.surface === 'mailbox') {
    if (grant.role !== 'peer') return { allowed: false, status: 403, reason: 'peer_role_required' };
    if (!grant.scopes.includes(action.scope)) {
      return { allowed: false, status: 403, reason: 'missing_scope_' + action.scope.replace(':', '_') };
    }
    return { allowed: true };
  }

  if (action.surface === 'worker') {
    if (grant.role !== 'worker') return { allowed: false, status: 403, reason: 'worker_role_required' };
    if (grant.bound_target_id !== action.target_id) {
      return { allowed: false, status: 403, reason: 'target_not_bound' };
    }
    return { allowed: true };
  }

  if (action.surface === 'webhook_cli') {
    return grant.role === 'admin'
      ? { allowed: true }
      : { allowed: false, status: 403, reason: 'admin_role_required' };
  }

  if (grant.role === 'peer') {
    return { allowed: false, status: 403, reason: 'peer_denied_session_control' };
  }

  if (grant.role === 'worker') {
    return { allowed: false, status: 403, reason: 'worker_denied_northbound' };
  }

  if (grant.role === 'admin') {
    return { allowed: true };
  }

  const requiresResolvedOwner =
    action.surface === 'control' ||
    action.surface === 'approve' ||
    (action.surface === 'read' && action.session_id !== undefined);
  if (requiresResolvedOwner && !action.owner_principal_id) {
    return { allowed: false, status: 403, reason: 'missing_owner_principal' };
  }
  if (action.owner_principal_id && action.owner_principal_id !== grant.principal_id) {
    return { allowed: false, status: 404, reason: 'session_not_found' };
  }

  const targetRestricted = !grant.allowed_targets.includes('*');
  const harnessRestricted = !grant.allowed_harnesses.includes('*');
  if (targetRestricted && (requiresResolvedOwner || action.target_id !== undefined)) {
    if (!action.target_id) {
      return { allowed: false, status: 403, reason: 'missing_target_id' };
    }
    if (!grant.allowed_targets.includes(action.target_id)) {
      return { allowed: false, status: 403, reason: 'target_not_allowed' };
    }
  }
  if (harnessRestricted && (requiresResolvedOwner || action.harness_id !== undefined)) {
    if (!action.harness_id) {
      return { allowed: false, status: 403, reason: 'missing_harness_id' };
    }
    if (!grant.allowed_harnesses.includes(action.harness_id)) {
      return { allowed: false, status: 403, reason: 'harness_not_allowed' };
    }
  }

  if (grant.bound_session_id !== null) {
    if (grant.role !== 'observer') {
      return { allowed: false, status: 403, reason: 'invalid_session_binding' };
    }
    if (action.surface !== 'read') {
      return { allowed: false, status: 403, reason: 'observer_read_only' };
    }
    if (!grant.scopes.includes('session:read')) {
      return { allowed: false, status: 403, reason: 'missing_scope_session_read' };
    }
    if (!action.session_id || action.session_id !== grant.bound_session_id) {
      return { allowed: false, status: 404, reason: 'session_not_found' };
    }
    return { allowed: true };
  }

  if (action.surface === 'read') {
    return grant.scopes.includes('session:read')
      ? { allowed: true }
      : { allowed: false, status: 403, reason: 'missing_scope_session_read' };
  }

  if (grant.role !== 'controller') {
    return { allowed: false, status: 403, reason: 'controller_role_required' };
  }

  if (action.surface === 'control') {
    return grant.scopes.includes('session:control')
      ? { allowed: true }
      : { allowed: false, status: 403, reason: 'missing_scope_session_control' };
  }

  if (!grant.scopes.includes('session:approve')) {
    return { allowed: false, status: 403, reason: 'missing_scope_session_approve' };
  }
  if (grant.taint_flags.length > 0 && action.risk_tier === 'high') {
    return { allowed: false, status: 403, reason: 'tainted_approver_blocked_high_risk' };
  }
  return { allowed: true };
}
