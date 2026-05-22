# Identity, sessions, and org membership

Captured 2026-05-22 after a long design conversation that started from a
real friction (`"bradgessler@gmail.com is already connected to another
GBrain account"`) and ended at a coherent model. Read this before
touching anything in `accounts`, `identities`, `memberships`,
`sessions`, the OAuth callback, or the workspace switcher.

## TL;DR — the model

Five concepts. Each does one job.

```
Device (the encrypted cookie)
  └─ has many Sessions  (one per signed-in account on this device)
        └─ Session N—1 User
                       ├─ has many Identities  (one per provider: google, email, saml)
                       └─ has many Memberships → Orgs
```

The cookie is the device. Sessions live in a database table and carry
revocation + per-session audit metadata. A user is "an account" (the
thing you sign in as). A user has multiple *ways* to sign in
(identities — one per provider type), but every Google account is its
own user. The "one human, many Gmails merged into one account" idea
is gone.

## The five tables

```
users
  id, email, name, picture, ...
  -- "account." One user per (provider, sub) tuple. Every Google sign-up
  -- creates a new user; no link-multiple-Gmails-to-one-user concept.

identities
  id, user_id, provider, sub, email, access_token, refresh_token, ...
  -- one row per (user, auth method). Provider ∈ {"google", "email", "saml", ...}.
  -- UNIQUE (provider, sub)       — a Google account belongs to exactly one user
  -- UNIQUE (user_id, provider)   — a user has at most one identity per provider

memberships
  id, user_id, org_id, role, via_invite_link_id
  -- user-keyed (the identity_id detour from the previous design rolls back —
  -- one user has one role per org, regardless of which identity they signed in with).

orgs
  id, name, ...
  -- unchanged.

sessions
  id, user_id, user_agent, signed_in_from_ip, created_at, last_seen_at, revoked_at
  -- one row per signed-in instance. A user has many sessions (one per
  -- device they're currently signed in on). A device may hold many sessions
  -- in its cookie (one per user signed in on that browser).
```

## The cookie

```elixir
%{
  sessions: [42, 47, 51],   # list of session PK ids on this device
  session: 47               # currently active session (which user "you" are)
}
```

Encrypted via Phoenix's `encryption_salt` (added to `@session_options`,
sourced from credentials). Integer session ids are safe because the
encrypted payload is opaque outside the server.

## Operations

| Action | What happens |
| --- | --- |
| **Sign in fresh** (cookie has no sessions) | OAuth round-trip → find or create user → insert session row → `cookie.sessions = [new_id]`, `cookie.session = new_id`. |
| **Add another account** (already signed in as User A; click "Add another account") | OAuth round-trip → find user by (provider, sub) → insert new session row for that user → append to `cookie.sessions`, set `cookie.session = new_id`. **No link**, no "already_linked" error. |
| **Switch to another signed-in account** | POST `/workspace/account/sessions/switch` with target session_id. Server verifies the id is in `cookie.sessions`, updates `cookie.session`. No OAuth round-trip. Sub-100ms. |
| **Sign out this account on this device** | Drop the session row, drop the id from `cookie.sessions`. If it was `cookie.session`, fall back to the next live one (or to `/sign-in` if list is empty). |
| **Sign out of one account everywhere** | `UPDATE sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL`. Other devices' cookies still hold those session ids, but the next request from each verifies and drops them. |
| **Sign out of every account on this device** | Drop the cookie entirely. (Sessions on the server stay revocable from elsewhere.) |
| **"Your active sessions" view** | `SELECT * FROM sessions WHERE user_id = ? AND revoked_at IS NULL` → render with user_agent + last_seen_at + signed_in_from_ip. Per-user view; no cross-account visibility. |

## Why this shape

- **No device row.** Tried it; rejected. A "device" record straddles user
  ownership (whose IP is it when three accounts share the browser?). The
  cleaner answer: each *session* carries its own metadata, owned by its
  user. The "device" is just the cookie — implicit, untracked server-side.
- **Encrypted cookie + integer session ids.** No random tokens. The cookie
  is opaque outside the server, so PK ids are functionally as secret as
  random tokens. One less column, one less index, simpler schema.
- **No multi-Gmail-per-user.** The "one human signs in via 12 emails, all
  linked to one user" idea created the original "already_linked" friction
  and confused the mental model. Replaced with: each Google account is its
  own user. The browser is the multi-account container, not the user.
- **Identities are auth methods, not aliases.** A user has at most one
  Google identity, one magic-link identity, one SAML identity — they're
  different *ways* to authenticate as the same user, not different *people*
  glued together.
- **Memberships back on user_id.** The identity_id detour from the
  previous design earned nothing — in practice every user has one identity,
  and conceptually the membership is "this *account* is in this org,"
  not "this *credential* is in this org." Simpler, matches what the UI
  needs.

## Security review

### Threats considered

1. **Cookie forgery.** Phoenix signs the cookie with `secret_key_base`; an
   attacker without that key can't construct a valid cookie. Encryption
   adds confidentiality on top — payload is unreadable without the key.
2. **Cookie theft.** Steal a valid cookie → impersonate every account it
   carries until each is revoked. Standard session-theft risk; not unique
   to this design. Mitigations:
   - `secure: true` in prod (no plaintext transmission).
   - `http_only: true` (no XSS read access).
   - `same_site: "Lax"` (no cross-site auto-submit).
   - Session-level revocation via `revoked_at`.
3. **Session id enumeration.** Integer PKs are sequential. Outside the
   encrypted cookie they're meaningless because every accepting code path
   (the session-resolving plug) requires a valid cookie. No URL parameters,
   admin endpoints, or other surfaces accept raw session_id as input.
   **Rule enforced in code**: session_id never appears outside the cookie
   or the sessions table.
4. **Revocation race.** Between marking `revoked_at` and the next request
   from that session, there's a small window. The session-resolving plug
   re-checks `revoked_at IS NULL` on every request. No caching of "user is
   logged in" beyond the request lifetime. Live LiveView connections that
   stay open mid-revoke don't immediately disconnect — that's the small
   window. Acceptable for V1; PubSub-driven LV disconnect is a follow-up.
5. **Cross-account session swap forgery.** An attacker who learns a
   session_id (e.g., from another user's leaked cookie) might try to stuff
   it into their own cookie's `session` field and switch to it. Mitigated:
   the switch endpoint refuses to set `cookie.session` to any id not
   already in `cookie.sessions`. The list is append-only via OAuth (which
   requires verifying the actual Google credentials). A session_id that
   didn't enter the cookie via OAuth can't become active.
6. **Session-creation flooding.** Repeated sign-ins create many session
   rows. Mitigated by `:auth_throttle` (existing — 15 req/min/IP on OAuth).
   Soft per-user cap (e.g., 50 active sessions) can be added later;
   not blocking.
7. **Session-id logging.** Discipline rule: never log session_id. Logger
   calls that touch session data use `user_id` instead. Sentry breadcrumbs
   should not include session_id.
8. **User deletion.** When a user is hard-deleted, their sessions cascade
   on `:delete_all`. Identities cascade similarly.
9. **Cookie encryption salt.** `encryption_salt` MUST come from credentials,
   never an inline default. `runtime.exs` refuses to boot in prod if the
   salt is missing (fail-closed). Same pattern as `secret_key_base`.

### Out-of-scope risks (deferred follow-ups)

- **"Sign out NOW everywhere" propagation to active LV connections.**
  Currently relies on the next HTTP request triggering the revocation
  check. A PubSub broadcast that disconnects matching live sessions
  closes the window but isn't critical for V1.
- **MFA / step-up auth.** Not in scope for this redesign.
- **DNS-based domain verification for OAuth-claimed-domain orgs.** Tracked
  separately; orthogonal to the sessions work.

## Migration from current state

The shipped `identity-spine` work already did most of step 2's heavy
lifting (memberships moved to identity_id, identities table renamed
from oauth_identities). The deltas needed here:

1. **Add `encryption_salt` to `@session_options`.** Source from
   credentials. Generate fresh values per env.
2. **Roll back `memberships.identity_id` → `memberships.user_id`.** The
   identity-keyed memberships didn't earn their complexity. Migration
   re-points to user_id, drops identity_id. Reversible.
3. **Add `UNIQUE (user_id, provider)` to identities.** Enforces one
   identity per provider per user. Migration is a no-op data-wise
   (already true in practice).
4. **New `sessions` table.** id PK, user_id FK, user_agent,
   signed_in_from_ip, created_at, last_seen_at, revoked_at. Indexes
   on user_id and (user_id, revoked_at).
5. **New `Accounts.Sessions` context.** `create/2`, `get_active/1`,
   `revoke/1`, `revoke_all_for_user/1`, `list_for_user/1`.
6. **New plug `GBrainWeb.Plugs.ResolveSession`.** Replaces the
   `:user_id`-from-session lookup. Reads `cookie.session`, validates,
   assigns `:current_user`.
7. **Rewrite `OAuthController.handle_callback/5`.** Drop the "link"
   intent entirely. Always treat as sign-in. Insert a session, append
   to `cookie.sessions`, set `cookie.session`.
8. **Add switcher controller actions:**
   - `POST /workspace/account/sessions/switch` (set active)
   - `DELETE /workspace/account/sessions/:id` (sign out one session)
   - `POST /workspace/account/sessions/sign-out-everywhere` (revoke all
     for current user)
9. **Update `AccountLive`** to render the cookie's sessions list with the
   switch + sign-out controls.
10. **Drop** `Accounts.link_identity/4`, `Accounts.remove_identity/2`
    (the multi-identity-per-user code paths). The function `get_oauth_intent`
    returns just `"sign_in"` regardless of current session.

## What's deferred (do later, when there's signal)

- Multi-active LV disconnect on revocation (PubSub).
- Per-user max-active-session cap.
- IP / user-agent change detection ("we noticed a sign-in from a new
  device, was this you?").
- Server-side cookie store (`Plug.Session.Store` callback module backed
  by the DB). Encrypted Phoenix cookies + integer session ids are
  sufficient today; switch to server-side if cookie size ever pushes 4 KB
  (would require ~80 accounts on one browser).

## Related

- `lib/gbrain_web/endpoint.ex` — `@session_options` lives here.
- `lib/gbrain_web/controllers/auth/oauth_controller.ex` — rewritten in
  step 7 above.
- `lib/gbrain_web/live/workspace/account_live.ex` — switcher UI; depends
  on the cookie shape.
- `config/runtime.exs` — credentials → `encryption_salt` wiring; refuses
  to boot in prod without a real salt.
