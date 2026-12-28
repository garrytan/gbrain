import { timingSafeEqual } from 'node:crypto';
import type { ScopedCapabilityGrant, ScopedGrantStore } from './scope-middleware.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DEFAULT_MAX_READS = 20;
const MAX_REVOKED_FLOOR_ENTRIES = 8_192;

export function timingSafeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function cloneScopedGrant(grant: ScopedCapabilityGrant): ScopedCapabilityGrant {
  return {
    ...grant,
    token_sha256: grant.token_sha256.toLowerCase(),
    allowed_tools: Array.isArray(grant.allowed_tools) ? [...grant.allowed_tools] : [],
    ...(grant.allowed_source_ids !== undefined ? { allowed_source_ids: [...grant.allowed_source_ids] } : {}),
    ...(grant.allowed_participants !== undefined ? { allowed_participants: [...grant.allowed_participants] } : {}),
    ...(Array.isArray(grant.allowed_slug_prefixes) ? { allowed_slug_prefixes: [...grant.allowed_slug_prefixes] } : {}),
  };
}

/**
 * In-memory scoped grant store with constant-time token-hash lookup,
 * strictly monotonic revocation across stale put() replays, prior-grant
 * budget eviction on hash rebind, exact-token rotation isolation, and defensive cloning.
 */
export function createInMemoryScopedGrantStore(
  initialGrants: readonly ScopedCapabilityGrant[] = [],
  opts?: { budget?: ScopedAttemptBudget; onRevoke?: (grantId: string, tokenSha256: string) => void; now?: () => number },
) {
  const byTokenHash = new Map<string, ScopedCapabilityGrant>();
  const byGrantId = new Map<string, Set<string>>();
  const revokedTokenFloor = new Map<string, number>();
  const defaultBudget = opts?.budget ?? new ScopedAttemptBudget();
  const attachedBudgets = new Set<ScopedAttemptBudget>([defaultBudget]);
  const nowFn = () => (opts?.now ?? Date.now)();

  const notifyRevoke = (grantId: string, tokenHash: string) => {
    for (const b of attachedBudgets) b.evictGrant(grantId, tokenHash);
    opts?.onRevoke?.(grantId, tokenHash);
  };

  const recordRevokedFloor = (hash: string, revokedAt: number): number => {
    const existing = revokedTokenFloor.get(hash);
    const floor = existing !== undefined ? Math.min(existing, revokedAt) : revokedAt;
    if (existing === undefined && revokedTokenFloor.size >= MAX_REVOKED_FLOOR_ENTRIES) {
      const oldest = revokedTokenFloor.keys().next().value;
      if (oldest !== undefined) revokedTokenFloor.delete(oldest);
    }
    revokedTokenFloor.set(hash, floor);
    return floor;
  };

  const sweepExpiredGrants = (now: number) => {
    for (const [h, g] of byTokenHash) {
      if (Number.isFinite(g.expires_at_ms) && g.expires_at_ms <= now) {
        if (g.revoked_at_ms != null) {
          recordRevokedFloor(h, Number.isFinite(g.revoked_at_ms) ? g.revoked_at_ms : now);
        }
        byTokenHash.delete(h);
        const set = byGrantId.get(g.grant_id);
        if (set) {
          set.delete(h);
          if (set.size === 0) byGrantId.delete(g.grant_id);
        }
      }
    }
  };

  const monotonicRevoke = (existing: ScopedCapabilityGrant, h: string, effectiveRevokedAt: number, now: number) => {
    const prevFinite = existing.revoked_at_ms != null && Number.isFinite(existing.revoked_at_ms)
      ? existing.revoked_at_ms
      : undefined;
    const base = prevFinite !== undefined ? Math.min(prevFinite, effectiveRevokedAt) : effectiveRevokedAt;
    const nextRevokedAt = recordRevokedFloor(h, base);
    byTokenHash.set(h, { ...existing, revoked_at_ms: nextRevokedAt });
    if (nextRevokedAt <= now) notifyRevoke(existing.grant_id, h);
  };

  const put = (grant: ScopedCapabilityGrant): void => {
    const copy = cloneScopedGrant(grant);
    const hash = copy.token_sha256;
    if (!SHA256_HEX_RE.test(hash)) return;
    const now = nowFn();
    const prevBound = byTokenHash.get(hash);
    if (byTokenHash.size >= 1024) sweepExpiredGrants(now);

    const prevRevoked = prevBound?.revoked_at_ms != null
      ? (Number.isFinite(prevBound.revoked_at_ms) ? prevBound.revoked_at_ms : now)
      : revokedTokenFloor.get(hash);
    const incomingRevoked = copy.revoked_at_ms != null
      ? (Number.isFinite(copy.revoked_at_ms) ? copy.revoked_at_ms : now)
      : undefined;
    if (prevRevoked !== undefined) {
      copy.revoked_at_ms = recordRevokedFloor(hash, incomingRevoked !== undefined ? Math.min(prevRevoked, incomingRevoked) : prevRevoked);
    } else if (incomingRevoked !== undefined) {
      copy.revoked_at_ms = recordRevokedFloor(hash, incomingRevoked);
    }

    if (prevBound && prevBound.grant_id !== copy.grant_id) {
      const prevSet = byGrantId.get(prevBound.grant_id);
      if (prevSet) {
        prevSet.delete(hash);
        if (prevSet.size === 0) byGrantId.delete(prevBound.grant_id);
      }
      notifyRevoke(prevBound.grant_id, hash);
    }

    const incomingActive = Number.isFinite(copy.expires_at_ms) && copy.expires_at_ms > now &&
      (copy.revoked_at_ms == null || (Number.isFinite(copy.revoked_at_ms) && copy.revoked_at_ms > now));
    const priorHashes = byGrantId.get(copy.grant_id) ?? new Set<string>();
    if (incomingActive) {
      for (const oldHash of priorHashes) {
        if (oldHash === hash) continue;
        const oldGrant = byTokenHash.get(oldHash);
        if (oldGrant) monotonicRevoke(oldGrant, oldHash, now, now);
      }
    }
    priorHashes.add(hash);
    byGrantId.set(copy.grant_id, priorHashes);
    byTokenHash.set(hash, copy);
    if (copy.revoked_at_ms != null && (!Number.isFinite(copy.revoked_at_ms) || copy.revoked_at_ms <= now)) {
      notifyRevoke(copy.grant_id, hash);
    }
  };

  for (const g of initialGrants) put(g);

  return {
    budget: defaultBudget,
    attachBudget(budget: ScopedAttemptBudget): void {
      attachedBudgets.add(budget);
    },
    put,
    revoke(grantIdOrTokenHash: string, revokedAtMs?: number): boolean {
      const now = nowFn();
      const effectiveRevokedAt = revokedAtMs !== undefined && Number.isFinite(revokedAtMs) ? revokedAtMs : now;
      const hashes = byGrantId.get(grantIdOrTokenHash);
      if (hashes && hashes.size > 0) {
        let updated = false;
        for (const h of hashes) {
          const existing = byTokenHash.get(h);
          if (!existing) continue;
          monotonicRevoke(existing, h, effectiveRevokedAt, now);
          updated = true;
        }
        return updated;
      }
      const normalized = grantIdOrTokenHash.toLowerCase();
      const existing = byTokenHash.get(normalized);
      if (!existing) return false;
      monotonicRevoke(existing, normalized, effectiveRevokedAt, now);
      return true;
    },
    lookupByTokenSha256(tokenSha256: string): ScopedCapabilityGrant | null {
      const normalized = tokenSha256.toLowerCase();
      if (!SHA256_HEX_RE.test(normalized)) return null;
      const hit = byTokenHash.get(normalized);
      if (!hit || !timingSafeEqualHex(hit.token_sha256, normalized)) return null;
      return cloneScopedGrant(hit);
    },
  };
}

interface BudgetEntry {
  count: number;
  expiresAtMs: number;
  namespaceId: string;
  grantId?: string;
  tokenSha256?: string;
}

export class ScopedAttemptBudget {
  private readonly entries = new Map<string, BudgetEntry>();
  private readonly namespaceCounts = new Map<string, number>();
  private readonly maxKeys: number;
  private readonly maxKeysPerNamespace: number;

  constructor(maxKeys = 16_384, maxKeysPerNamespace?: number) {
    this.maxKeys = Math.max(16, Math.floor(maxKeys));
    this.maxKeysPerNamespace = Math.max(8, Math.min(this.maxKeys, Math.floor(maxKeysPerNamespace ?? Math.max(16, Math.floor(this.maxKeys / 8)))));
  }

  private removeKey(k: string): void {
    const prev = this.entries.get(k);
    if (!prev) return;
    this.entries.delete(k);
    const n = (this.namespaceCounts.get(prev.namespaceId) ?? 1) - 1;
    if (n <= 0) this.namespaceCounts.delete(prev.namespaceId);
    else this.namespaceCounts.set(prev.namespaceId, n);
  }

  private sweepExpired(nowMs: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.removeKey(k);
    }
  }

  evictGrant(grantId: string, tokenSha256?: string): number {
    let removed = 0;
    const normHash = tokenSha256?.toLowerCase();
    for (const [k, entry] of this.entries) {
      const matches = normHash !== undefined
        ? entry.tokenSha256 === normHash && (entry.grantId === undefined || entry.grantId === grantId)
        : entry.grantId === grantId;
      if (matches) {
        this.removeKey(k);
        removed++;
      }
    }
    return removed;
  }

  consumeRead(
    key: string,
    maxReads = DEFAULT_MAX_READS,
    opts?: { expiresAtMs?: number; nowMs?: number; namespaceId?: string; grantId?: string; tokenSha256?: string },
  ): boolean {
    if (typeof maxReads !== 'number' || !Number.isFinite(maxReads) || maxReads <= 0) return false;
    const cap = Math.floor(maxReads);
    const nowMs = opts?.nowMs !== undefined && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const expiresAtMs = opts?.expiresAtMs !== undefined && Number.isFinite(opts.expiresAtMs)
      ? opts.expiresAtMs
      : nowMs + 3_600_000;
    const existing = this.entries.get(key);
    if (existing && existing.expiresAtMs <= nowMs) this.removeKey(key);
    const active = this.entries.get(key);
    const used = active?.count ?? 0;
    if (used >= cap) return false;
    const ns = active?.namespaceId ?? opts?.namespaceId ?? 'default';
    if (!active) {
      const nsCount = this.namespaceCounts.get(ns) ?? 0;
      if (nsCount >= this.maxKeysPerNamespace || this.entries.size >= this.maxKeys) {
        this.sweepExpired(nowMs);
        if ((this.namespaceCounts.get(ns) ?? 0) >= this.maxKeysPerNamespace || this.entries.size >= this.maxKeys) {
          return false;
        }
      }
      this.namespaceCounts.set(ns, (this.namespaceCounts.get(ns) ?? 0) + 1);
    }
    this.entries.set(key, {
      count: used + 1,
      expiresAtMs: Math.max(active?.expiresAtMs ?? 0, expiresAtMs),
      namespaceId: ns,
      grantId: active?.grantId ?? opts?.grantId,
      tokenSha256: active?.tokenSha256 ?? opts?.tokenSha256?.toLowerCase(),
    });
    return true;
  }

  readsUsed(key: string, nowMs = Date.now()): number {
    const entry = this.entries.get(key);
    if (!entry) return 0;
    if (entry.expiresAtMs <= nowMs) {
      this.removeKey(key);
      return 0;
    }
    return entry.count;
  }

  reset(key?: string): void {
    if (key === undefined) {
      this.entries.clear();
      this.namespaceCounts.clear();
    } else {
      this.removeKey(key);
    }
  }
}

const defaultAttemptBudget = new ScopedAttemptBudget();
const storeAttemptBudgets = new WeakMap<ScopedGrantStore, ScopedAttemptBudget>();

export function resolveStoreBudget(store: ScopedGrantStore | undefined, explicit?: ScopedAttemptBudget): ScopedAttemptBudget {
  if (explicit) {
    store?.attachBudget?.(explicit);
    return explicit;
  }
  if (!store) return defaultAttemptBudget;
  if (store.budget) return store.budget;
  let shared = storeAttemptBudgets.get(store);
  if (!shared) {
    shared = new ScopedAttemptBudget();
    storeAttemptBudgets.set(store, shared);
  }
  store.attachBudget?.(shared);
  return shared;
}
