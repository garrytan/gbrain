# Secrets handling

The contract for how real secrets (Anthropic / OpenAI provider keys, Fly tokens, Stripe keys, Google OAuth client secrets, the Cloak master key) live inside the mothership — and how we make sure none of them ever reach a tenant container, a forwarded HTTP response, or a log line that ships to Sentry.

Read this before:

- Adding a new secret to the encrypted bag (`mix targets.edit`).
- Adding a new env var that the mothership stamps onto a tenant machine.
- Adding a new credential vendor (e.g., another LLM provider, a new payment processor).
- Triaging a `CODE RED: <kind> key leaked into log stream` Sentry event.

## Threat model

A **tenant** is a customer-bought Harness or Brain runtime — a container we run on Docker (dev) or a Fly machine (staging/prod). Inside it: openclaw, a customer agent, third-party plugins, fetched docs, anything the agent has been told to read. Default assumption: **a tenant container is *not* trusted code**, even though it's running the runtime image we built.

The mothership holds keys with very different blast radii:

| Secret | Held where on the mothership | Blast radius if leaked to a tenant |
|---|---|---|
| `ANTHROPIC_API_KEY` (real `sk-ant-…`) | Application config only | Tenant drains our fleet-wide Anthropic budget |
| `OPENAI_API_KEY` (real `sk-proj-…`) | Application config only | Tenant drains our fleet-wide OpenAI budget |
| `FLY_ACCESS_TOKEN` / `FLY_API_TOKEN` (org-scoped macaroon) | Application config; auto-injected by Fly into OS env *briefly* at boot, then cleared | **Catastrophic.** Destroy or hijack every Fly app in the org, exec into every tenant, read every tenant secret |
| Stripe `secret_key` (`sk_live_…` / `sk_test_…`) | Application config | Refund attacks, billing fraud |
| Google OAuth `client_secret` (`GOCSPX-…`) | Application config | Take over any signed-in user's session |
| Cloak master key | Application config | Decrypt every `encrypted_binary` DB column (brain `internal_client_secret_enc`, etc.) |
| `CREDENTIALS_KEY` / `GBRAIN_TARGET_KEY` | OS env briefly at boot, then cleared | Decrypt the encrypted bag itself — master key to everything else |
| `SECRET_KEY_BASE` | Application config | Forge any user's Phoenix session |
| `DATABASE_URL` | OS env (Fly auto-injects) | Direct DB read/write |

What the tenant *does* legitimately receive in its env: a per-tenant **mothership-minted token** (`gbi_h_…` for harness, `gbi_m_…` for memory) shaped like an API key so SDKs accept it. The inference proxy swaps it for the real provider key on the way out. The real provider key never enters the tenant VM.

## Five-layer defense

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  L1  Allow-list:    GBrain.Machines.@tenant_env_allowlist                    │
│  L2  Boot check:    GBrain.Secrets.check_boot_env! (refuse to start)         │
│  L3  OS env clean:  GBrain.Secrets.drop_boot_secrets                         │
│  L4  Proxy egress:  inference_proxy strip_response_headers + redact_body     │
│  L5  Fire alarm:    GBrain.Secrets.LoggerAlarm (fatal Sentry on any leak)    │
└──────────────────────────────────────────────────────────────────────────────┘
```

Each layer is independently bypassable; together they form defense in depth. Anything that escapes layers 1–4 trips the fire alarm in layer 5.

### L1 — Tenant env allow-list

`GBrain.Machines.@tenant_env_allowlist` is a MapSet of every env var name the mothership is allowed to stamp on a tenant machine. Today:

```elixir
@tenant_env_allowlist MapSet.new(~w(
  HARNESS_ID
  GATEWAY_AUTH_TOKEN
  PUBLIC_URL
  ANTHROPIC_BASE_URL
  ANTHROPIC_API_KEY
  OPENAI_BASE_URL
  OPENAI_API_KEY
))
```

`Machines.validate_tenant_env!/1` runs at the top of `Machines.provision/2` and `Machines.recreate/2`. Any key not on the list raises `ArgumentError` and the provision/recreate aborts before any side effects.

**This is the chokepoint.** Real `FLY_ACCESS_TOKEN`, `STRIPE_SECRET_KEY`, etc. cannot reach a tenant via env because adding them to the allow-list is the *only* way to get them through, and that edit is a reviewable PR event.

### L2 — Boot self-check (refuse-to-start)

`GBrain.Secrets.check_boot_env!/0` runs from `GBrain.Application.start/2`. It scans every `System.get_env` value against the credential-shape patterns in `GBrain.Secrets.@patterns` (Anthropic, OpenAI, Fly macaroon, Stripe, Google OAuth) and raises if any match appears outside the legitimate "boot carrier" slots.

Legitimate boot carriers (where a real-key shape is *expected* at boot):

- `FLY_ACCESS_TOKEN` / `FLY_API_TOKEN` (Fly auto-injects, or set by `./gb setup <target>`)
- `<TARGET>_FLY_ACCESS_TOKEN` (per-target dev tokens from `.envrc`)
- `CREDENTIALS_KEY` / `GBRAIN_TARGET_KEY` (decrypts the bag — base64 key, doesn't match `@patterns` but listed so `drop_boot_secrets` clears it)
- `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` (Fly secrets path — `runtime.exs` reads them from OS env as a fallback when the encrypted bag lacks the key)

The expected-shape check is *paired*: `ANTHROPIC_API_KEY` is only allowed to carry an `:anthropic`-shaped value. If a `sk-proj-…` shows up there (operator mistake), the check still fires.

**Anything outside the carriers fails the boot.** The mothership refuses to start in a leaky state.

### L3 — Drop OS env after boot

After `config/runtime.exs` has read every boot-carrier into Application config, `GBrain.Secrets.drop_boot_secrets/0` clears those vars from `System.get_env`. From that point:

- `/proc/<pid>/environ` no longer displays the real secret
- Child processes started via `System.cmd` don't inherit them
- A `printenv` from any shell into the running mothership shows nothing

The proxy keeps reading via `Application.get_env(:gbrain, :inference)` — the value never left BEAM memory.

### L4 — Proxy egress sanitization

Two filters on the inference proxy's response direction:

1. `@strip_response_headers` removes `authorization`, `x-api-key`, `proxy-authorization` from any upstream response before forwarding to the tenant. Anthropic/OpenAI don't currently echo these, but provider drift is real.
2. `GBrain.Secrets.redact/1` runs on the forwarded response body and on `Logger.warning(inspect(reason))` in the bad-gateway path, replacing any matched pattern with `[REDACTED:<kind>]`.

### L5 — Code-red fire alarm

`GBrain.Secrets.LoggerAlarm` is an Erlang `:logger` handler attached in `:prod`. It scans every emitted log message + metadata against `@patterns` and, on match, files a fatal Sentry capture tagged `key_leak=<kind>`. Throttled to one event per kind per minute so a runaway log loop doesn't paper Sentry with redundant events.

The alarm is the last line of defense. **If it fires, every layer above it failed.** Triage:

1. Pull the offending log line out of Sentry. Identify which emission produced it.
2. Determine which layer should have caught it (allow-list? Egress strip? Boot drop?).
3. Patch the missing layer. Don't just add a redaction at the new emission point — find where the upstream gap is.
4. Rotate the leaked credential (see "Rotation" below).
5. Add a regression test that pins the new behavior.
6. Update this doc's "Five-layer defense" section if the change altered the layer's contract.

## How to ...

### Add a new env var to the tenant contract

1. Edit `@tenant_env_allowlist` in `lib/gbrain/machines.ex`. Add the new var name.
2. Edit `build_env/2` in `lib/gbrain/harnesses.ex` *or* `lib/gbrain/memories.ex` (or both) to stamp the value.
3. The value MUST be a per-tenant minted token or non-secret config — *never* a real provider key, Fly token, or anything from the mothership's Application config that's listed under "Threat model" above.
4. Add or update the contract test in `test/gbrain/machines_test.exs` so the new entry appears in "allow-list does not contain any high-stakes mothership-only secrets" and the relevant build_env test exercises it.

### Add a new secret to the mothership

1. Add the YAML key to the encrypted bag: `mix targets.edit <target>` (staging) or `mix credentials.edit ENV=dev` (local).
2. Wire it into Application config in `config/runtime.exs`. Pattern: `creds["my_new_secret"] || System.get_env("MY_NEW_SECRET") || ""`.
3. Read it from Application config in whichever proxy/service needs it.
4. **Never** add a `System.put_env` for it. `Credentials.export_env/1` is the dead path that used to do this for Anthropic; don't bring it back. If a child process needs the secret, pass it via the `env:` opt to `System.cmd`.
5. If this secret would be a *boot carrier* (auto-injected by the platform, e.g., Fly auto-injects a new secret you set via `fly secrets set`), add the var name to `@boot_carriers` in `lib/gbrain/secrets.ex` and a matching `expected?` clause that pins which `:kind` is legitimate in that slot.

### Add a new credential shape pattern

When a new vendor's keys could appear in our logs / config / env:

1. Add the regex + kind tag to `@patterns` in `lib/gbrain/secrets.ex`. Anchor it (prefix + length floor) — vague patterns false-positive on legitimate non-secret strings and erode the alarm's signal.
2. Add a unit test in `test/gbrain/secrets_test.exs` under `describe "scan/1"`. Cover a positive match + a near-miss negative.
3. Add a redactor test under `describe "redact/1"`.

The fire alarm and the boot check automatically pick up the new pattern.

### Rotate a leaked secret

- **Anthropic / OpenAI:** new key in the provider dashboard → `mix targets.edit staging` (and `production`) → update the value → save → `mix targets.fly_secrets staging` to push to Fly. Restart the mothership; Application config picks up the new value, the old one is dead.
- **Fly access token:** `flyctl tokens create deploy --org <org>` → update `<UPPER_TARGET>_FLY_ACCESS_TOKEN` in `.envrc` for local + Fly secret for deployed mothership → revoke old token via `flyctl tokens revoke`.
- **Stripe:** rotate in the Stripe dashboard → update encrypted bag → push secrets. Rotating Stripe restricts every webhook endpoint until the dashboard's new key is propagated; coordinate.
- **Google OAuth:** new client_secret in Google Cloud Console → update encrypted bag → push secrets.
- **Cloak master key:** [non-trivial — every encrypted column gets re-encrypted under the new key]. Don't rotate this casually.
- **Per-tenant `gbi_*` token (the "ANTHROPIC_API_KEY" stamped on a tenant):** `GBrain.Inference.rotate_token({:harness, id})` mints a new one; the old one stays valid for a 60s grace period.

## When the boot check refuses to start

Symptom: deploy logs show `GBrain.Secrets boot check: high-stakes secret(s) found in OS env outside the @boot_carriers set` and the machine stays in `pending`/`failed`.

Triage:

1. Run `./gb <target> fly secrets list` to see what Fly is injecting.
2. The error message names the offending var. Two cases:
   - **The var is legitimate (we forgot to add it to `@boot_carriers`).** Add it + an `expected?/2` clause. Add a test. Deploy.
   - **The var is illegitimate (an operator set a real provider key in the wrong slot).** Remove it via `./gb <target> fly secrets unset <NAME>`. Use the encrypted bag instead.

## When the fire alarm fires

Symptom: Sentry event tagged `key_leak=<kind>` at level `fatal`. Slack/email/whatever Sentry routes to.

The alarm is *signal*. Treat it like a Sev1 page.

1. Pull the Sentry event's `Logger` context — that gives you the offending line.
2. Identify the layer gap (see "L5 — Code-red fire alarm" triage above).
3. Rotate the credential immediately even if you suspect a false positive. Rotation is cheap; an active leak is not.
4. Add the regression test that prevents this exact gap from reopening.
5. File a `harness-failure-modes.md` or `brain-failure-modes.md` entry depending on which side the leak came from.

## Future hardening (deferred — not launch-blocking)

The current five-layer defense is sufficient for an early customer base. As tenant count grows into thousands, the threat model shifts and some additional hardening becomes worthwhile. Capturing the conversation so we don't have to re-derive it later.

### Why we're deferring

Today's risks are all **bounded** by per-tenant caps + auto-shutoff. A worst-case exfil of a `gbi_*` per-tenant token via prompt injection: attacker burns that tenant's monthly cap, we notice, we rotate. Financial blast radius matches the cap value — typically tens of dollars before auto-shutoff fires. Acceptable when N is small.

What changes at scale:

- **Compromise base rate** — with thousands of tenants, the probability that *at least one* container is compromised at any moment approaches 1. Mitigations need to assume hostile-tenant-inside-the-org as a baseline.
- **IP table churn** — Fly recycles 6PN addresses as machines come and go. Stale `machine_fly_details.private_ip` rows become a real mischarge surface.
- **Cross-tenant pivots via 6PN** — every tenant can reach every other tenant's flycast hostname. Today gated by per-tenant secrets; at scale, the chance one of those secrets is weak/leaked goes up.
- **Provider quota walls** — single Google/Anthropic project caps run out at fleet scale; sharding across multiple accounts becomes necessary.

### The hardened architecture (when we get there)

**1. Inference proxy moves to flycast-only.**

```
gbrain-staging-mothership.flycast/inference/anthropic/...
                                  /openai/...
                                  /cohere/...    ← future
                                  /voyage/...    ← future
                                  /google/...    ← future
```

IPv6 private network, only resolvable from inside our Fly org. No public attacker can reach it. Tenant SDKs stamp `ANTHROPIC_BASE_URL=http://gbrain-staging-mothership.flycast/inference/anthropic` (etc.).

**2. Source-IP-based tenant identification, no bearer.**

Proxy reads `conn.remote_ip` (TCP socket peer, not headers — `X-Forwarded-For` is untrusted on flycast), looks up `machine_fly_details.private_ip → machine.id → tenant`, charges that tenant's cap. Tenant env stamps `ANTHROPIC_API_KEY=unused` purely to satisfy the SDK's required-string constraint; value is meaningless.

Net: a leaked credential becomes useless. Prompt-injection exfil dumps `ANTHROPIC_API_KEY=unused` and the attacker has nothing.

**3. Instant tenant revocation via `machines.status` or a `tenant_blocked` column.**

Proxy fail-closes on blocked tenants without needing a credential to revoke. Flip the column → next request rejected.

**4. Multi-instance provider routing — transparent.**

When one provider account's rate limit / quota is insufficient for fleet load:

- Tenant always calls `/google/v1/models` (clean spec-aligned path).
- Mothership picks an upstream instance via `tenant_inference_assignment` (sticky per tenant) or round-robin (load balance).
- Tenants never see "instance 1 vs instance 2." Adding capacity, rebalancing, retiring an instance — none of it changes tenant config.
- Optional `X-Inference-Instance: <id>` response header for our own debugging.

**5. Customer BYOK (bring-your-own-key) — orthogonal axis.**

When a customer wants to use their own provider key (compliance, billing, quota separation):

- Encrypted on a `tenant_provider_credentials` row.
- Proxy picks "shared pool" vs "this tenant's key" based on tenant config.
- Same route surface as the shared-pool path — `/google/v1/models` looks identical from the SDK.
- Charges flow to the customer's account, not ours.

**6. Cross-tenant network isolation (Fly per-user dev environment pattern).**

Per [Fly's blueprint](https://fly.io/docs/blueprints/per-user-dev-environments/), each tenant in its own /48 with no inter-tenant routing. Eliminates the "tenant A can scan tenant B's flycast" attack class entirely. Bigger lift; valuable when we have a real reason to assume in-org attackers.

**7. Short-TTL token rotation (optional, if we ever go back to credentials).**

If a future axis requires a credential the tenant holds (e.g., per-tenant signature for an upstream that doesn't support IP-based auth), the credential lives in tmpfs (`/run/gbrain/inference-token`), rotates hourly via the existing gateway control channel, and never enters env. We explicitly walked away from this for today's design because flycast + source-IP makes the credential unnecessary.

### Migration shape (when we get there)

| Step | Touches | Risk |
|---|---|---|
| Add flycast service to mothership fly.toml; bind `/inference/*` to flycast listener only | `targets/<target>/fly.toml`, `lib/gbrain_web/router.ex` (route scoping by host) | Low — `/inference/*` is the only path moving |
| Update `Memories.build_env/2` + `Harnesses.build_env/2` to stamp flycast URL + `unused` key | Two functions, allow-list unchanged | Low — env stamp |
| Source-IP resolver in proxy | New plug, indexes `machine_fly_details.private_ip` | Low — additive |
| Drop bearer auth from `/inference/*` route | Inference proxy plug | Low — happens together with source-IP cutover |
| Add `tenant_blocked` column + UI flip | `Machines` schema, admin UI | Low |
| Recreate tenants to pick up new env | `mix gbrain.fleet.upgrade` triggered by image bump or env-only sweep | Same as any tenant recreate |

Rough size: 1–1.5 days, all reversible. Want to land it the first time we onboard a customer with strict compliance needs, or when our public inference endpoint sees its first scan attempt — whichever comes first.

### What stays public regardless

- The workspace UI (`gbrain-staging.fly.dev/workspace/*`) — humans browse it.
- `/brains/:id/mcp` — external MCP clients (Claude Desktop, ChatGPT, Cursor) on user laptops hit it from anywhere. Stays token-gated by `memory_external_clients`.

These are different surfaces with different threat models. The flycast move is specifically for the inference proxy, where both ends live in our Fly org.

---

## Related

- `lib/gbrain/secrets.ex` — pattern library, boot check, drop_boot_secrets, redact
- `lib/gbrain/secrets/logger_alarm.ex` — the `:logger` handler
- `lib/gbrain/machines.ex` — `@tenant_env_allowlist` + `validate_tenant_env!/1`
- `lib/gbrain_web/plugs/inference_proxy.ex` — `@strip_response_headers` + `redact_body/1`
- `lib/gbrain/credentials.ex` — encrypted bag loader; **does not** export to OS env (and shouldn't)
- `test/gbrain/secrets_test.exs` + `test/gbrain/secrets/logger_alarm_test.exs` — contract tests
- [docs/architecture.md → Credentials](architecture.md#credentials) — encrypted bag mechanics
- [docs/harness-failure-modes.md](harness-failure-modes.md) / [docs/brain-failure-modes.md](brain-failure-modes.md) — file new shapes here
