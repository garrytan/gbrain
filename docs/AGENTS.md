# Agents Namespace

Headless tooling (Playwright, gstack `/browse`, curl, CI smoke jobs, Puppeteer) needs a way to reach pages that sit behind an outlet gate. The `Agents::*` namespace is that primitive.

## What it does

`/agents/login?token=…&return_to=…` exchanges a 30-minute `:agent_session` token for a signed `agent_pass` cookie. The cookie satisfies `Gated#enforce_gate` for **gates that opt in via `agent_bypassable?`** — today that's `AdminOnly` only.

`SharedPassword` (the production wall on `root.ycombinator.com`) and `EmailAllowlist` deliberately stay non-bypassable. They're real perimeters; the agent door must not silently disable them. Default-deny on `Outlets::Gates::Base#agent_bypassable?` + explicit opt-in on `AdminOnly` is the load-bearing protection.

## What it does NOT do

**Read this carefully.** The agent flow is staging gate-bypass only:

- It does **not** create a Rails session (no `Session` row, no `cookies.signed[:session_id]`).
- It does **not** set `Current.user` — the browser stays anonymous to Rails.
- It does **not** grant admin rights, member rights, or any user-level capability.
- It does **not** persist beyond 30 minutes — the cookie's signed value is the unix-timestamp of expiry, checked server-side.
- It does **not** bypass `SharedPassword` (the Root Access prod wall) — `agent_bypassable?` defaults to false on `Gates::Base`; only `AdminOnly` opts in.
- It does **not** bypass `EmailAllowlist` — same reason.
- It does **not** mint on production — the rake task aborts with `Rails.env.production?`.

Admin and member pages still hit their normal role checks and 403/redirect anonymous browsers. To do admin work via headless tooling, sign in via Google OAuth / magic-link / password the same way a human would. The agent flow's only scope is "let me reach a staging-gated outlet at all."

If a leaked URL or cookie jar ends up where it shouldn't, the worst-case blast radius is **30 minutes of public-page browsing on a staging outlet whose gate is `AdminOnly`** — not an admin foothold, not a Root Access wall bypass, not a prod foothold.

## The flow

```
        ┌─ Mint (rake task only) ────────────────────────────┐
        │                                                    │
fly ssh │  bin/rails 'agents:token[brad@garryslist.org]'    │
        │   ↓                                                │
        │  Agents::Token.mint(user)                          │
        │   ↓                                                │
        │  prints raw HMAC-signed token                      │
        └────────────────────────────────────────────────────┘
                                                              │
                                                              ▼
                                                  https://garryslist.dev/agents/login?token=…
                                                              │
                                                              ▼
        ┌─ Redeem (Agents::SessionsController) ──────────────┐
        │                                                    │
GET     │  Agents::Session.redeem(raw)                       │
/agents │   ├─ Token.find(raw) — verify HMAC, decode user    │
/login  │   ├─ atomic SETNX cache claim (single-use)         │
        │   └─ presence-validate user                        │
        │                                                    │
        │  Set cookies.signed[:agent_pass] = expiry-ts       │
        │  redirect_to safe_return_to, status: 303           │
        └────────────────────────────────────────────────────┘
                                                              │
                                                              ▼
        ┌─ Gate bypass (Gated#enforce_gate) ─────────────────┐
        │                                                    │
GET     │  agent_passing? → cookie present and not expired   │
/anything│   → admit, gate skipped                           │
        │                                                    │
        │  but admin / member role checks still run on their │
        │  own controllers — anonymous browser still 403s    │
        │  on /admin/* and /members/*                        │
        └────────────────────────────────────────────────────┘
```

## Quickstart

### Local dev

`Outlets::GarrysList#gate` returns `nil` in development — no gate is in the way locally, so `/agents/login` isn't normally needed. To exercise the flow:

```bash
# Mint a token locally
bin/rails 'agents:token[brad@garryslist.org]'
# → eyJfcmFpbHMiOnsiZGF0YSI6WzM5MjJdLCJleHAi…--36d0f30b…

# Open the URL in any browser
open "http://localhost:${CONDUCTOR_PORT:-3000}/agents/login?token=<TOKEN>"

# Or curl with a cookie jar
curl -L -c jar.txt "http://localhost:${CONDUCTOR_PORT:-3000}/agents/login?token=<TOKEN>"
curl -b jar.txt "http://localhost:${CONDUCTOR_PORT:-3000}/posts"
```

To test against an active gate locally, stub the outlet:

```ruby
# In a Rails console session
Outlets::GarrysList.stubs(:gate).returns(Outlets::Gates::AdminOnly.new)
```

### Staging

`Outlets::GarrysList#gate` returns `Outlets::Gates::AdminOnly` on staging. Anonymous visitors get bounced to `/sessions/new`. Headless agents need the gate-pass URL.

Use `bin/gl staging-url` — it ssh's to Fly, mints a token via the rake task, and emits the full URL:

```bash
bin/gl staging-url                  # default path: /
bin/gl staging-url /posts           # specific landing
bin/gl staging-url /posts brad@garryslist.org   # specific user (audit binding)
# → https://garryslist.dev/agents/login?token=…&return_to=/posts
```

The URL is single-use. Mint a fresh one per agent session.

### Production

`Outlets::GarrysList#gate` returns `nil` on production — fully open, no agent flow needed. The `/agents/login` route still exists and works (skips the gate via `skip_before_action :enforce_gate`), but there's nothing to bypass.

## Use cases

### curl smoke testing

```bash
TOKEN=$(fly ssh console -a garryslist-staging --quiet -C "bin/rails 'agents:token[brad@garryslist.org]'" | tail -1)
curl -L -c jar.txt "https://garryslist.dev/agents/login?token=$TOKEN"

# subsequent requests piggyback the agent_pass cookie
curl -b jar.txt https://garryslist.dev/posts
curl -b jar.txt https://garryslist.dev/   # gate bypassed
curl -b jar.txt https://garryslist.dev/admin   # 403 — still requires admin auth
```

### Playwright / Puppeteer

Save the agent_pass cookie to `storageState.json` after the redeem, reuse across test runs:

```javascript
import { chromium } from 'playwright';

const url = process.env.AGENT_URL;  // bin/gl staging-url output
const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
await page.goto(url);  // 303 → / with agent_pass cookie set
await context.storageState({ path: 'storageState.json' });

// next test run can reuse the storageState (good for ~30 min)
const ctx2 = await browser.newContext({ storageState: 'storageState.json' });
```

**Don't commit `storageState.json`.** It's a 30-min gate-pass — but a 30-min gate-pass on staging where prod data gets restored nightly is still worth treating as sensitive.

### gstack `/browse`

`/browse` (the gstack browser skill) accepts the URL directly:

```
$B goto https://garryslist.dev/agents/login?token=<TOKEN>&return_to=/posts
$B snapshot
```

After the redirect, `$B` follows links normally. Gate stays bypassed via the cookie until expiry.

### CI public-page checks

If a CI smoke job needs to hit the staging homepage:

```yaml
- run: |
    TOKEN=$(fly ssh console -a garryslist-staging --quiet \
      -C "bin/rails 'agents:token[ci@garryslist.org]'" | tail -1)
    curl -L -c /tmp/jar -fsS \
      "https://garryslist.dev/agents/login?token=$TOKEN"
    curl -b /tmp/jar -fsS https://garryslist.dev/ > /dev/null
```

The `ci@garryslist.org` user just exists to bind the audit log line — it doesn't need to be admin.

## Architecture

| File | Role |
|------|------|
| [`app/models/agents/token.rb`](../app/models/agents/token.rb) | Bearer credential value object. `mint(user)`, `find(raw)`, `#raw`, `#url`, `#fingerprint`. Wraps `User.generates_token_for(:agent_session)` (class-level macro on User). Validates user presence only. |
| [`app/models/agents/session.rb`](../app/models/agents/session.rb) | Single-use redemption. `redeem(raw, cache:)` does atomic SETNX claim against `Rails.cache`, validates token, returns session whose `#user` is the audit-bound user (or nil on failure). |
| [`app/controllers/agents/sessions_controller.rb`](../app/controllers/agents/sessions_controller.rb) | HTTP layer. Sets `cookies.signed[CookieNames.agent_pass]` with embedded expiry timestamp, `Referrer-Policy: no-referrer`, 303 to `safe_return_to`. Rate limited 20/3min. |
| [`app/controllers/concerns/gated.rb`](../app/controllers/concerns/gated.rb) | `agent_passing?` short-circuits `enforce_gate` when the cookie is set and not server-side-expired. |
| [`config/initializers/cookie_names.rb`](../config/initializers/cookie_names.rb) | `CookieNames.agent_pass` — port-scoped in dev, plain `:gl_agent_pass` in staging/prod. |
| [`lib/tasks/agents.rake`](../lib/tasks/agents.rake) | Mint task. The only documented mint path. Audit-logs `[agent_session_mint]`. |
| [`lib/gl/cli.rb`](../lib/gl/cli.rb) (`run_staging_url`) | One-call helper — ssh to Fly, mint, build URL. |

### Why two models, not one

`Agents::Token` is a **value object** — pure crypto: sign / verify / decode. Has no side effects, doesn't touch the cache. Reusable from rake, console, jobs, anywhere.

`Agents::Session` is the **redemption** — owns the atomic single-use cache claim. Stateful in that it has a cache backend.

Splitting them keeps the surface clean: tests for token cryptography don't need cache infrastructure; tests for the redemption race don't need to mock token generation.

## Operational notes

### Token lifetime

30 minutes for the URL (the `:agent_session` token's `expires_in`). Same 30 minutes for the cookie that the URL redeems into. After that, mint a fresh URL — there's no refresh.

### Single-use

The redeem fingerprints the token (`SHA256(raw)`) and writes it to `Rails.cache` with `unless_exist: true` — atomic SETNX. A second redeem of the same URL gets 401. Cache TTL matches the token expiry.

This protects against accidental re-share (someone copies the URL into a chat, two people click it). Even without single-use the blast radius is bounded (gate-pass only), but defense in depth is cheap when the contract is already there.

### Audit log

Every mint logs `[agent_session_mint] env=… target=… container_user=… ssh=… ts=…` to `Rails.logger`. Every redeem logs `[agent_session] gate pass issued user=… ip=… return_to=…`. Failed redeems log `[agent_session] redeem failed ip=…`.

Search logs in Fly: `fly logs -a garryslist-staging | grep agent_session`.

The token itself is **never** logged. The audit binding is the user's email, not the credential.

### Trust root

Tokens can only be minted from a context with Rails code execution on the host:

- `bin/rails 'agents:token[email]'` — documented entry point
- `bin/rails console` then `User.find_by(...).generate_token_for(:agent_session)` — escape hatch
- `bin/rails runner "..."` — same

There is no HTTP mint endpoint. The trust root is shell access on the Fly machine — Fly org membership IS the auth-to-mint. The rake task is the documented entry point with audit-log hygiene; if you have console access you can already do everything an admin can do, so the rake task isn't a hard security boundary.

## Out of scope

### Headless admin work

If an agent needs to do admin work on staging (mutate posts, run jobs, exercise admin UIs), it currently has no easy path. Options today:

1. Sign in manually as admin in your dev browser, copy the `cookies.signed[:session_id]` value into Playwright's `storageState`. Coarse, manual, but it works.
2. Use the production database via `bin/gl --prod sql` (read-only) for read-side investigation.

The `Agents::*` namespace **does not** support headless admin auth, and won't be retrofitted. If/when there's a real need, a separate primitive (`Agents::AdminSession` or similar) will be added with its own audit trail, much shorter session lifetime, and explicit naming. Don't fold admin auth into the gate-pass flow.

### Production agent access

Production has no gate. There's nothing for the agent flow to bypass. The redeem endpoint still works on prod (it skips `enforce_gate`), but it just sets a no-op cookie because the gate is `nil`. If we ever add a production gate, this flow becomes useful there too — same code, same semantics.

## References

- PR #962 — initial polymorphic gates + agent door
- [`docs/OUTLETS.md`](OUTLETS.md) — outlet gate framework
- [`docs/ENVIRONMENT_SETUP.md`](ENVIRONMENT_SETUP.md#staging-access-control) — staging access control summary
- [`docs/DEPLOYMENT.md`](DEPLOYMENT.md) — Fly deployment
