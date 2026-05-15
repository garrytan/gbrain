# Email sign-in — same-device magic link

> Status: **shipped 2026-05-15.** Originally drafted as a forward-looking plan;
> kept under `docs/plans/` and rewritten to reflect what's in the code. If you're
> changing the sign-in flow, this is the design doc; the canonical reference is
> the code under `lib/gbrain_web/controllers/auth/`,
> `lib/gbrain/accounts/email_sign_in.ex`, and `lib/gbrain_web/auth/post_sign_in.ex`.

## What it is

A second sign-in path that lives alongside Google OAuth. The user types an
email on `/sign-in`, we mail them a one-time link, and clicking that link
**from the same browser** signs them in. Clicking from anywhere else
(forwarded mail, phone reading desktop's email, work IT scanning the inbox)
hits a "copy this URL into the browser you requested it from" page and does
not sign anyone in.

State for a sign-in is split between the browser's signed session cookie
(holds a 16-byte `:sid`) and the link itself (a `Phoenix.Token` HMAC-signed
with `secret_key_base`, carrying the verified email + the `sid` it was
minted against). No database row backs a sign-in; expiry and integrity are
enforced by the signature + `max_age` check on decode.

Built primarily so users without Google accounts — Microsoft, Apple,
self-hosted mail, anyone — can sign up without forcing a provider OAuth
detour. Google sign-in still works for users who prefer it.

## The actual flows

### Sign-in entry

```
GET /sign-in
    ├─ anonymous  → form (Google button + email input)
    └─ signed in  → /
```

The "Sign in" CTA across the app — landing page, ability pages, invite-link
flow, checkout — all link to `/sign-in`. Provider-specific entrypoints
(`/auth/google`) are not user-facing.

### Email path

```
POST /auth/email                       — submit email
    ├─ rate-limit: per-IP + per-email + global
    ├─ already signed in   → /
    ├─ bad email format    → /sign-in (flash)
    └─ ok                  → mint sign_in_tokens row, send mail
                             prod:  → /auth/email/sent
                             dev:   → /dev/mailbox (letter-opener UX)

GET  /auth/email/sent                  — "check your inbox" page (prod)

GET  /auth/email/claim/:token          — interstitial (no consume)
    ├─ ok                  → render "Sign me in" form
    └─ invalid/expired/consumed → /auth/email/invalid

POST /auth/email/claim/:token          — actual consume
    ├─ session match       → sign in (via PostSignIn)
    ├─ session mismatch    → /auth/email/wrong-browser  (token NOT consumed)
    └─ invalid/expired/consumed → /auth/email/invalid
```

The GET interstitial is the **email-scanner defense**. Corporate gateways
(Microsoft SafeLinks, Mimecast, Proofpoint) auto-fetch GET URLs in inbound
mail. If consume happened on GET, those scanners would burn the token before
the user ever clicked. The POST form (with its CSRF token + session-id
binding) is the only path that actually signs anyone in.

### Post-auth dispatch (shared with OAuth)

```
[ Email | Google | future provider ]
        │
        ▼   provider produces a verified User
        │
        ▼
   GBrainWeb.Auth.PostSignIn.complete(conn, user, ability:, return_to:)
        │
        ├─ renew session cookie, stamp :user_id
        ├─ ensure waitlist entry + default org (best-effort)
        │
        ▼
   user.name present?
        ├─ yes → redirect to return_to / ability / "/"
        └─ no  → stash destination in :post_onboarding_path,
                 redirect to /welcome
```

`PostSignIn` is the single place that handles the universal post-auth work.
Every provider — `EmailController.confirm/2`, `OAuthController.handle_callback/5`'s
sign-in branch, anything we add later — converges here. Defense in depth: it
re-sanitizes `return_to` instead of trusting callers.

### Onboarding (only when name is missing)

```
GET /welcome
    ├─ anonymous           → /sign-in
    ├─ stale user_id       → drop session → /sign-in
    ├─ already named       → stashed destination or /
    └─ no name             → form

POST /welcome
    ├─ valid name          → update + clear stash → stashed destination or /
    └─ blank/oversize      → re-render with error
```

OAuth normally provides a name (Google always does), so the OAuth path goes
straight through. Email sign-in users land nameless and pass through `/welcome`
once. Existing users — including the cross-provider case where someone
Google-signed-up months ago and now uses email-link sign-in — skip the form.

## Security model

State is carried between two signed places — the browser's session cookie
(holds `:sid`) and the magic link itself (a `Phoenix.Token` holding the
verified email + the `sid` it was minted against). Neither side trusts the
other in isolation: a claim succeeds only when both signatures verify, the
token's `exp` hasn't passed, and the values agree.

| Defense | How |
|---|---|
| Token integrity | `Phoenix.Token.sign/3` HMAC-signs the payload with the endpoint's `secret_key_base`. Tampered tokens fail decode → `:not_found`. |
| Token expiry | `Phoenix.Token.verify/4` enforces `max_age: 15 * 60`. No DB sweeper, no server-side state. |
| Same-browser binding | A 16-byte `:sid` is minted on the first POST `/auth/email` and stored in the signed session cookie. The token payload includes that same `sid`. POST claim verifies the token, then matches its `sid` to the current cookie's `:sid`. |
| Email-scanner safety | Two-step claim. GET is anonymous, idempotent, no binding check — scanners can render it without consequence. The real authentication is POST + CSRF + session binding, which scanners can't satisfy. |
| Phishing | Same-browser binding. Attacker triggers a request from their browser → token's `sid` = attacker's `sid` → victim clicks from their own browser → cookie's `sid` ≠ token's `sid` → `:wrong_browser`. The token alone is useless without the matching cookie. |
| Forwarded mail / inbox snoopers | Same defense. |
| Replay | Within the 15-min window, the same browser can claim the link more than once. That's fine — it's the same user signing in. Anyone else has a different `sid` → `:wrong_browser`. |
| Open redirect | `sanitize_return_to/1` in controllers + defense-in-depth in `PostSignIn.destination_path/2`: rejects `//evil.com`, `:`-bearing paths, anything not starting with `/`. |
| CSRF | `:protect_from_forgery` on the `:browser` pipeline; forms emit `_csrf_token`. |
| Cookie | Signed (`secret_key_base`), `http_only: true`, `same_site: "Lax"`, `secure: true` in prod (HTTP in dev acceptable). |
| Email enumeration | All paths (success, rate-limited, bad email) funnel through the same "check your inbox" UX. |
| Length cap | Controller-level pre-check: email ≤ 254 bytes (SMTP envelope max). Phoenix.Token has its own size limits well above anything we'd produce. |
| PII in logs | Email addresses redacted to `b***@rocketship.io` in warnings; raw tokens never logged by us (though `Plug.Telemetry` will log the GET path — see operational notes). |
| Real client IP behind Fly | `GBrainWeb.Plugs.RemoteIp` reads `Fly-Client-IP` header, sets `conn.remote_ip`. Trust gated on `:gbrain, :target` being set so the header isn't honored in dev/test. |

## Rate limiting

Three layers, all `GBrain.RateLimit` (ETS-backed, single-node). The limiter's
cleanup interval is 5 minutes, so configured windows longer than that collapse
silently — values below honor that floor.

| Layer | Bucket | Cap | Window | Defends |
|---|---|---|---|---|
| Per-IP, all `/auth/*` | `:auth_throttle` plug pipeline | 15 | 1 min | Brute force, generic auth-endpoint abuse |
| Per-email | `:email_signin` | 3 | 5 min | A single victim's inbox flood from rotating IPs |
| Global | `:email_signin_global` | 60 | 1 min | IP- + email-rotation: bounds total Resend volume / domain reputation hit |

All three return the same `/auth/email/sent` UX to the user (or 429 at the
pipeline level for raw flooding). No path leaks which bucket was hit.

## Modules

| Path | Role |
|---|---|
| `lib/gbrain/accounts/email_sign_in.ex` | `mint/1` (sign), `peek/2` (verify without binding check — for GET interstitial), `claim/3` (verify + binding check — for POST). Wraps `Phoenix.Token`. No DB. |
| `lib/gbrain/accounts.ex` | `sign_in_with_verified_email/1` — find-or-create User by email with TOCTOU rescue. |
| `lib/gbrain_web/auth/post_sign_in.ex` | Shared post-auth dispatch. `complete/3`, `needs_name?/1`. Used by both `EmailController` and `OAuthController`. |
| `lib/gbrain_web/controllers/auth/sign_in_controller.ex` | `/sign-in` page (Google button + email form). Diverts already-signed-in. |
| `lib/gbrain_web/controllers/auth/email_controller.ex` | `request/2`, `sent/2`, `claim/2` (GET), `confirm/2` (POST), `invalid/2`, `wrong_browser/2`. |
| `lib/gbrain_web/controllers/auth/welcome_controller.ex` | `/welcome` show + update. |
| `lib/gbrain_web/emails/sign_in_email.ex` | Swoosh-built magic-link email (plaintext + minimal HTML). |
| `lib/gbrain_web/plugs/dev_mailbox.ex` | Wraps `Plug.Swoosh.MailboxPreview`. Injects `<base target="_blank">` into emails rendered in the iframe so clicking the magic link breaks out of the iframe. |
| `lib/gbrain_web/plugs/remote_ip.ex` | Reads `Fly-Client-IP` in deployed targets. |

## Dev experience

We use Swoosh's local adapter in dev. After POST `/auth/email`, the server
redirects to `/dev/mailbox` instead of the customer-facing `/sent` page, and
the mailbox preview auto-opens the latest email. Clicking the magic link in
that view breaks out of the iframe (via `<base target="_blank">` injected by
`GBrainWeb.Plugs.DevMailbox`) and continues the flow in a new tab — same UX
as Rails `letter_opener`.

The `/dev/mailbox` route + redirect are gated by `Application.compile_env(:gbrain, :dev_routes)`,
set only in `config/dev.exs`. In prod, the route literally does not exist in
the compiled router, and `EmailController.post_send_path/0` returns the
customer-facing path baked at compile time.

## Tests

| File | What it covers |
|---|---|
| `test/gbrain/accounts/email_sign_in_test.exs` | `mint/1`, `peek/2`, `claim/3`. Round-trip the payload; expiry via `ttl_seconds: 0`; tamper rejection; sid binding match + mismatch; benign replay from the requesting browser. |
| `test/gbrain/accounts_test.exs` (additions) | `sign_in_with_verified_email/1`: new + existing user, normalization, cross-provider match (email links resolve to OAuth-created user with same email), TOCTOU race. |
| `test/gbrain_web/controllers/auth/email_controller_test.exs` | Happy path, garbage email, oversize, signed-in user diversion, per-email rate limit, global rate limit, interstitial idempotent, tampered token rejected, wrong-browser path leaves the token usable by the rightful browser, new vs existing vs unnamed user → /welcome dispatch. |
| `test/gbrain_web/controllers/auth/welcome_controller_test.exs` | Anonymous, stale user_id, nameless render form, named-with-stash, named-no-stash, valid POST, blank POST, oversize POST. |
| `test/gbrain_web/auth/post_sign_in_test.exs` | Destination routing (return_to / ability / root), name gate (nil / "" / whitespace), `needs_name?/1`. |
| `test/gbrain_web/controllers/auth/oauth_controller_test.exs` (additions) | Google sign-in for a profile with `name: nil` routes through `/welcome`. |
| `test/gbrain_web/emails/sign_in_email_test.exs` | Subject/to/from, link in both bodies, expiry mention, `expires_minutes` option, no escaping artifacts. |
| `test/gbrain_web/plugs/dev_mailbox_test.exs` | `<base target="_blank">` injection across all HTML shapes; wrapper pages and non-HTML untouched. |
| `test/gbrain_web/plugs/remote_ip_test.exs` | IPv4 + IPv6 parsing, whitespace, malformed, empty header, missing header. Untrusted-env branch refuses to honor the header. |

`mix test` count: 1271 passing, 1 unrelated `LegistarTest` failure (calendar
fixture from another subsystem).

## Operational notes

- **Resend setup**: API key in encrypted target credentials (`targets/<target>/credentials.yml.enc`). Sending domain needs SPF/DKIM/DMARC published before mail goes out in staging/prod. Until then, `Mailer.deliver/1` returns `{:error, _}` and we log it.
- **`Plug.Telemetry` log line**: includes the raw token path during a GET request log. The token's 15-min TTL + session binding bound the blast, but if you want it gone, scrub `/auth/email/claim/*` in `Plug.Telemetry`'s log_callback.
- **Microsoft / Outlook**: works transparently through email sign-in — domain is irrelevant to the flow. No Microsoft-specific test asserts this, but `looks_like_email?/1` doesn't filter by TLD.
- **No DB row backs a sign-in.** Forensic queries like "what links did Bob request last week?" have no answer. The cookie + the link together carry everything we know.

## Intentionally deferred

- **Sign-in audit log.** No persistent record of "user X signed in at T from IP Y." Stateless tokens mean we don't have an `inserted_at` for the link request either — if you want forensic history later, that's a new write to add (separate table, not `sign_in_tokens` which is gone).
- **Single-use enforcement.** Removed when we went stateless. Same-browser replay is the same user signing in twice; cross-browser replay fails the binding check. No security loss versus single-use enforced via DB consume.
- **Per-link revocation.** With nothing in the DB to flip, we can't revoke an individual link before its expiry — we'd need to rotate `secret_key_base` (invalidates all sessions + all in-flight links). Hasn't come up.
- **`/welcome` enforcement.** A user can navigate to `/workspace/account` without setting a name; their UI just lacks the name. Re-sign-in routes them back through `/welcome`. User explicitly chose ask-once over global enforcement.
- **Account merging.** Signing in with `brad@personal.com` and later `brad@work.com` produces two `User` rows. Same as the OAuth side; no merge UI exists for either.
- **Exponential backoff on rate-limit.** Current limiter is fixed-window with bucket-aligned resets. `Hammer` would give us sliding windows + backoff if 3-per-5-min ever isn't enough.

## Future work

- Verify `RemoteIp` plug behaves correctly against a real Fly deploy (works in unit tests, hasn't been exercised in a deployed staging env).
- If we add another provider (Microsoft direct OAuth, Apple, etc.) it plugs into `PostSignIn.complete/3` the same way Email and Google do.
