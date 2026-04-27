# Plan: Secret storage hardening — master key separation + envelope encryption

**Status:** scoped, not started. Complementary to [security-egress.md](security-egress.md) — that plan defends the *tenant side* (prompt-injection exfil from a live container), this plan defends the *control-plane side* (DB compromise reveals every tenant's secrets at once).

**Related memory:** `project_safety_is_the_product.md` — safety is the retention pillar. A `pg_dump` leak that hands an attacker every user's Google refresh token is the exact failure mode that ends this platform.

## The threat we're defending against

**Control-plane data compromise.** A single event — SQL injection in a random LiveView, a leaked database backup, a stolen engineer laptop with a replica, a compromised dependency with a hardcoded connection string — reveals encrypted columns across every tenant. One attack, full platform blast radius.

Container compromise is *bounded* (one user's data). DB compromise is *unbounded* (every user at once). Even though container compromise is more likely, DB compromise is where a breach becomes a platform-ending headline. Different defenses for each, neither cascading into the other.

## The defense shape (and its constraints)

Three design constraints narrow the space hard:

1. **No external KMS assumed.** Fly doesn't offer one natively. Reaching out to AWS KMS or GCP KMS adds a cross-cloud dependency, a bill, and latency on every decrypt. Instead, use **Fly Secrets as the effective key vault** — it's stored in a different tier than the Postgres data, which is the one property we actually need. Swap for a real KMS later if we outgrow it; keep the abstraction thin.
2. **No user-password-derived keys.** Would block autopilot (the app acts while the user is offline — it needs decrypt capability without them), would block admin recovery, and complicates support. The escape hatch for paranoid users is BYOG (their git, their OAuth app, their keys) — that's a northstar, not this plan.
3. **Minimize what we store.** The most reliable way to not leak a secret is to not have it. Refresh tokens we're stuck with (autopilot needs them). Access tokens should never persist — mint, use, discard.

**The pattern:** envelope encryption with the root in Fly Secrets.

```
Fly Secrets        :  MASTER_KEY              (never in Postgres, never in backups)
                        │
                        │ (wraps)
                        ▼
secrets.tenant_keys:  per-tenant data key (encrypted by master)
                        │
                        │ (encrypts)
                        ▼
secrets.*          :  encrypted OAuth tokens, mcp_token, etc.
```

Stealing a `pg_dump` gets you the encrypted tenant data keys and the encrypted column values — neither is useful without the master key, which lives in Fly Secrets and never enters the Postgres data tier.

## Prerequisites to validate before writing code

- [ ] **Fly Secrets durability and access model.** What happens to Fly Secrets on region failover, app restart, backup restore? If they're tied to a single Fly app and not otherwise backed up, we need our own (encrypted) backup of the master key in a separate tier. Otherwise a Fly outage + our own backup restore = every tenant's data is cryptographic garbage.
- [ ] **Cloak vs. roll our own envelope scheme.** Cloak does column encryption well, but envelope encryption with per-tenant data keys is a less-common shape. Does Cloak support per-record key lookup cleanly, or is this a `libsodium` / Tink-based custom module?
- [ ] **Ecto schema-level grants.** Can we enforce "the main connection pool has no SELECT on `secrets.*`" at the Postgres role level, so even a LiveView SQL-injection bug physically cannot read encrypted columns? (Yes in principle — confirm the Ecto multi-pool story is clean enough that this isn't a footgun.)
- [ ] **Inventory every persisted secret.** What actually lives in Postgres today that an attacker wants? `mcp_token_encrypted` on tenants, OAuth refresh tokens in `accounts.oauth_identities` (check actual schema), Stripe customer ids (not secret), session cookies, password hashes for any email+password accounts. Classify each: must-keep, could-be-derived, could-be-ephemeral.

## Milestones

### 1. Inventory + minimize

Before architecture — what are we even protecting?

- Grep every `Ecto.Schema` for fields that look secret (`_encrypted`, `_token`, `_key`, `_secret`).
- Document each: purpose, who reads it, how often, whether it could be ephemeral.
- Purge what can be purged (persisted access tokens, unused session fields, stale OAuth scopes we no longer request).
- Confirm the "refresh in Postgres, access minted on demand via mcp_token" pattern is in place *for every channel*, not just the initial one. If Slack/WhatsApp/etc. persist access tokens, fix.

**Tests:**
- Integration test confirming no access tokens survive process restart / token expiry.
- Grep-based test that flags new `*_token` fields and forces reviewer attention.

**Acceptance:** the inventory is written down, the smallest set of "stuff we actually have to encrypt" is known. Plans 2–4 encrypt *that* set, not accumulated dead weight.

### 2. Secrets schema segregation

Physical separation of encrypted-secret columns from everything else. Blast-radius reduction for SQL-injection / query-builder bugs in application code.

- New Postgres schema: `secrets`.
- Move encrypted columns (`mcp_token_encrypted` on tenants, OAuth refresh tokens, any other survivors from milestone 1) into tables in the `secrets` schema. FK back to the owning record in `public`.
- New Ecto repo (or dynamic repo config) with its own connection pool and Postgres role. Role has SELECT/INSERT/UPDATE on `secrets.*` only.
- The main `Repo` keeps its existing role, which has *no grants* on `secrets.*`. An injection bug in `/abilities` LiveView cannot reach the secrets schema — wrong connection pool, wrong role, wrong grants.
- Access to secrets goes through a single module (`GBrain.Secrets`) that owns the secrets pool. Every secret read flows through one function, which is the natural audit hook for milestone 4.

**Tests:**
- `Repo.query("select * from secrets.tenant_keys")` as the main pool returns a permission error.
- `GBrain.Secrets.get_refresh_token(tenant)` works.
- A contrived raw SQL injection attempt through the main pool cannot reach secrets.

**Acceptance:** two pools exist, two roles, one side cannot reach the other. A full audit of all code that touches secrets flows through `GBrain.Secrets`.

### 3. Envelope encryption with master in Fly Secrets

Replace the "one Cloak key encrypts everything" model with per-tenant data keys wrapped by a master in Fly Secrets.

- New table `secrets.tenant_keys`: `tenant_id`, `wrapped_dek` (data key encrypted by master), `key_version`, `created_at`, `revoked_at`.
- Master key sourced from Fly Secrets at boot, held in an OTP-supervised key cache (never written to disk, never logged).
- Encryption: `GBrain.Secrets.encrypt/2` looks up the tenant's data key (decrypting with the master), encrypts the value with the data key.
- Decryption: symmetric, with a short in-memory cache of decrypted DEKs per tenant (bounded LRU — if the process is dumped by an attacker, cached DEKs are exposed, but that's already true for the master).
- **Backup concern addressed head-on:** the master key in Fly Secrets must also be archived somewhere offline and independently encrypted. Without this, a Fly Secrets loss + DB restore = cryptographic data loss across every tenant. Document and script this.

**Tests:**
- Round-trip encrypt/decrypt works.
- Revoking a tenant's DEK makes their data permanently unrecoverable (and this is surfaced as a feature, not a bug — it's the "right to delete" story).
- Master key rotation: old DEKs re-wrapped under new master, no data loss, no downtime.
- Boot without Fly Secrets set fails loudly and refuses to start (fail-closed).

**Acceptance:** a `pg_dump` in an attacker's hands yields only encrypted bytes. Without Fly Secrets, nothing decrypts.

### 4. Audit logging for secret reads

Every read of an encrypted column leaves a trail.

- `GBrain.Secrets` emits a telemetry event on every decrypt: `tenant_id`, `column` (or purpose), `caller` (stacktrace frame or explicit label), `timestamp`.
- Events write to a dedicated append-only log (separate table or separate log pipeline — *not* mixed into the same pool that holds the encrypted values).
- Admin view: "every secret read for tenant X in the last 7 days." Foundation for anomaly detection later.
- Rate limiting: a sudden burst of secret reads from a single caller is a signal — log it loudly, consider a circuit breaker.

**Tests:**
- Decrypting a secret emits an event synchronously (test via telemetry attachment).
- Log can be queried by tenant + time range, fast.
- Rate-limit spike triggers the configured response.

**Acceptance:** if a breach happens, we can tell *exactly* what was read, by whom, and when — the blast-radius assessment is a query, not an archaeology project.

### 5. Key rotation + revocation machinery

Operational hygiene. Probably not shipped in the initial landing but designed for from milestone 3.

- Master key rotation: scripted, tested, runnable on a schedule or on-demand (suspected compromise, personnel change). Re-wraps every `tenant_keys.wrapped_dek`, no data re-encrypt needed.
- Tenant DEK rotation: re-encrypts just that tenant's encrypted columns under a new DEK. Useful for "I think this specific user's tokens leaked."
- Revoke-to-delete: `secrets.tenant_keys` row deletion is the cryptographic equivalent of a delete-forever — the encrypted data becomes permanent garbage. User-visible "delete my data" calls this.

**Tests:**
- Rotation of master leaves all data readable.
- Rotation of a tenant DEK leaves that tenant's data readable, others unchanged.
- Revocation makes a tenant's data unreadable and the operation is auditable.

**Acceptance:** rotation is a 10-minute operation, not a multi-day project.

## What this unlocks

- **Honest answer to "what happens if our database gets stolen?"** — encrypted bytes only. Attacker also needs Fly Secrets access, which lives in a different tier with different credentials. Not perfect, but the bar is much higher than today.
- **Clean "delete my data" guarantee.** Cryptographic deletion via DEK revocation is stronger than row deletion (which leaves copies in WAL, backups, replicas).
- **Regulatory story.** The moment we care about GDPR / SOC2 / similar, "encrypted at rest with key separation + audit logging" is the baseline answer. Building it in before we're forced to is cheaper than retrofitting under audit pressure.
- **BYOG northstar becomes feasible.** If a tenant brings their own git and their own OAuth app, the only thing we'd hold for them is a minimal operational secret — which fits cleanly into this scheme with zero new machinery.

## Open questions

- **Master key backup strategy.** Fly Secrets is probably durable enough, but "probably" isn't good enough for a key whose loss nukes every tenant. Offline encrypted archive — where, signed by whom, how tested? (This is genuinely the scariest open question in the plan.)
- **Cache sizing.** In-memory DEK cache is a speed/safety trade-off. Larger cache = fewer master unwraps = faster, but more plaintext DEKs resident if the process is dumped. Start small, measure.
- **Do we need a HSM / real KMS eventually?** Probably when: (a) we have an enterprise customer that requires one contractually, or (b) we're operating in a regulated space. Not now.
- **Audit-log tamper resistance.** An attacker who owns the app process can turn off audit logging. Do we want a separate, write-only collection path (e.g., logs sent to an external SIEM in real time) so the audit trail survives even if the app is compromised? Flag for later.

## Non-goals

- **Zero-knowledge / end-to-end user-held keys.** Breaks autopilot. BYOG covers the paranoid-user segment at a higher level.
- **Encrypting non-secrets for the sake of it.** Brain pages live in git (plaintext there); encrypting them in Postgres buys nothing if they leak via the git remote. The three-box model decides what's secret; only secrets go through this scheme.
- **Per-request key derivation (e.g., per-session ephemeral keys).** Crypto elegance without an actual threat it addresses. Not now.
- **Key escrow with break-glass / cold-storage recovery.** Considered and rejected (see below).

## Considered and rejected: e2e with cold-storage key escrow

Explicitly noted so future-us doesn't re-litigate this.

**The design we considered:** each tenant's DEK wrapped twice — once by a key derived from a user credential (day-to-day unwrap) and once by a cold master in a separate cloud account the running cluster cannot reach (break-glass recovery). Would give a stronger marketing claim ("we host your brain, we cannot read it") and a stronger legal posture (subpoena requires a multi-party break-glass ceremony, not a database query).

**Why not now:**
- 3× the implementation complexity of Model A: client-side crypto, separate AWS account with distinct IAM, recovery UX (either a vault password that breaks the OAuth-first signup flow, or a recovery code the user has to not lose), admin break-glass tooling with multi-party approval, audit pipeline.
- Target MVP user is non-technical and doesn't know what e2e means. The marketing claim is legible to a segment (lawyers, therapists, journalists, executives) that isn't our primary audience yet.
- "Forever no server-side content features" is a real constraint. Committing to it before we know what we'll want to build is premature.
- The failure modes we can genuinely address with Model A (DB compromise, pgdump leak, rogue LiveView query, personnel leaves) are most of the realistic threat surface. The incremental defenses e2e-with-escrow adds (rogue employee with Fly Secrets access, compelled disclosure) are lower-probability and the legal system has other mitigations for the second one.

**How we cover the gap in the meantime:**
- Terms of service explain the architecture honestly (encryption scheme, key separation, our access posture) rather than hiding behind boilerplate.
- Liability for data loss or compromise explicitly bounded in the ToS, consistent with an early-stage best-effort stance.
- Marketing does not claim "we can't read your brain" — instead claims "encrypted, key-separated, audited" which is true and verifiable.
- BYOG remains the northstar escape hatch for users who want the stronger property.

**When to revisit:**
- We pursue a customer segment that contractually requires zero-knowledge (regulated industries, specific enterprise asks).
- We have a specific incident (ours or a competitor's) that makes the stronger property table-stakes.
- Our team has the bandwidth to do it well — it's a bad thing to ship half-done.
