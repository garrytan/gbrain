import { timingSafeEqual } from 'node:crypto';
import type { ScopedCapabilityGrant, ScopedGrantStore } from './scope-middleware.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DEFAULT_MAX_READS = 20;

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
    ...(grant.allowed_skill_ids !== undefined ? { allowed_skill_ids: [...grant.allowed_skill_ids] } : {}),
    ...(grant.allowed_participants !== undefined ? { allowed_participants: [...grant.allowed_participants] } : {}),
    ...(Array.isArray(grant.allowed_slug_prefixes) ? { allowed_slug_prefixes: [...grant.allowed_slug_prefixes] } : {}),
  };
}

/** In-memory scoped grant store with constant-time token-hash lookup, monotonic revocation, exact-token budget eviction, and defensive cloning. */
export function createInMemoryScopedGrantStore(
  initialGrants: readonly ScopedCapabilityGrant[] = [],
  opts?: { budget?: ScopedAttemptBudget; onRevoke?: (grantId: string, tokenSha256: string) => void; now?: () => number },
) {
  const byTokenHash = new Map<string, ScopedCapabilityGrant>();
  const byGrantId = new Map<string, Set<string>>();
  const attachedBudgets = new Set<ScopedAttemptBudget>();
  if (opts?.budget) attachedBudgets.add(opts.budget);
  const nowFn = () => (opts?.now ?? Date.now)();
  const notifyRevoke = (grantId: string, tokenHash: string) => {
    for (const b of attachedBudgets) {
      b.evictGrant(grantId, tokenHash);
    }
    opts?.onRevoke?.(grantId, tokenHash);
  };
  const sweepExpiredGrants = (now: number) => {
    for (const [h, g] of byTokenHash) {
      if (Number.isFinite(g.expires_at_ms) && g.expires_at_ms <= now) {
        byTokenHash.delete(h);
        const set = byGrantId.get(g.grant_id);
        if (set) {
          set.delete(h);
          if (set.size === 0) byGrantId.delete(g.grant_id);
        }
      }
    }
  };
  const put = (grant: ScopedCapabilityGrant): void => {
    const copy = cloneScopedGrant(grant);
    const hash = copy.token_sha256;
    const now = nowFn();
    if (byTokenHash.size >= 1024) sweepExpiredGrants(now);
    const prevBound = byTokenHash.get(hash);
    if (prevBound && prevBound.grant_id !== copy.grant_id) {
      const prevSet = byGrantId.get(prevBound.grant_id);
      if (prevSet) {
        prevSet.delete(hash);
        if (prevSet.size === 0) byGrantId.delete(prevBound.grant_id);
      }
    }
    const priorHashes = byGrantId.get(copy.grant_id) ?? new Set<string>();
    for (const oldHash of priorHashes) {
      if (oldHash === hash) continue;
      const oldGrant = byTokenHash.get(oldHash);
      if (oldGrant) {
        const revokedAt = oldGrant.revoked_at_ms != null && Number.isFinite(oldGrant.revoked_at_ms)
          ? Math.min(oldGrant.revoked_at_ms, now)
          : now;
        byTokenHash.set(oldHash, { ...oldGrant, revoked_at_ms: revokedAt });
        if (revokedAt <= now) notifyRevoke(oldGrant.grant_id, oldHash);
      }
    }
    priorHashes.add(hash);
    byGrantId.set(copy.grant_id, priorHashes);
    byTokenHash.set(hash, copy);
    if (copy.revoked_at_ms != null && Number.isFinite(copy.revoked_at_ms) && copy.revoked_at_ms <= now) {
      notifyRevoke(copy.grant_id, hash);
    }
  };
  for (const g of initialGrants) put(g);
  const monotonicRevoke = (existing: ScopedCapabilityGrant, h: string, effectiveRevokedAt: number, now: number) => {
    const nextRevokedAt = existing.revoked_at_ms != null && Number.isFinite(existing.revoked_at_ms)
      ? Math.min(existing.revoked_at_ms, effectiveRevokedAt)
      : effectiveRevokedAt;
    byTokenHash.set(h, { ...existing, revoked_at_ms: nextRevokedAt });
    if (nextRevokedAt <= now) notifyRevoke(existing.grant_id, h);
  };
  return {
    budget: opts?.budget,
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
  grantId: string;
  tokenSha256?: string;
}

/** Per-attempt bounded read-budget tracker with per-namespace caps, exact-token revocation eviction, and expiry sweep. */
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

  /**
   * Evict budget entries for a revoked token or grant.
   * When `tokenSha256` is provided, evicts ONLY entries bound to that exact `tokenSha256`
   * so replaying or rotating out an older token NEVER resets an active rotated token's budget.
   * When `tokenSha256` is omitted, evicts all entries for `grantId`.
   */
  evictGrant(grantId: string, tokenSha256?: string): number {
    let removed = 0;
    const normHash = tokenSha256?.toLowerCase();
    for (const [k, entry] of this.entries) {
      const matches = normHash !== undefined
        ? entry.tokenSha256 === normHash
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
      grantId: active?.grantId ?? opts?.grantId ?? key,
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
