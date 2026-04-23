# Plan: One user, many linked Gmails

> **Status: parked** *(2026-04-23)*. This plan assumes the personal-brain use case where a user signs up via Gmail OAuth and connects multiple Gmails as ingestion sources. With the [Group Think pivot](group-think-pivot.md) we're shipping team brains first, and neither initial use case (SF gov meetings, SV real estate) needs Gmail. Keeping this doc as-is — the design still stands for when personal use cases re-activate. Don't implement against it today.

## Problem

Today each `oauth_identities` row is looked up by email. When a signed-in user comes
back through Google OAuth with a *different* Gmail, the callback either logs them in
as a different user or creates a brand new user. Real users will want multiple emails
(personal + work domains) feeding one brain.

## Design

### Two callback paths, one session flag

```
GET /auth/google            → session[:oauth_intent] = "sign_in"
GET /auth/google?link=true  → session[:oauth_intent] = "link"   (only if already signed in)
```

Callback branches on intent:

```
google_callback
 ├── intent == "sign_in"   → Accounts.sign_in_with_oauth(profile, tokens)
 │                           (today's find-or-create-by-email behavior)
 └── intent == "link"      → Accounts.link_oauth_identity(current_user, profile, tokens)
                             (attach identity to current session's user, ignore email match)
```

### Identity key: `sub`, not email

Google's `/userinfo` returns `sub` — a stable, immutable ID for the Google account.
Today we use `uid: email`, which breaks if a user renames `jamison@` → `jamie@` at
Google (re-auth would create a phantom second identity). Switching to `sub` makes
rename a no-op.

```
oauth_identities
  id
  user_id    → users.id
  provider   "google"
  sub        "109876543210987654321"  ← NEW, unique (provider, sub)
  email      "jamison@overton.xyz"    ← display only, not the key
  access_token
  refresh_token
  token_expires_at
```

### Conflict policy

If a Google `sub` is already linked to user A, and user B tries to link it:
→ refuse, flash "this Google account is already connected to another account."
Never silently move identities between users.

### UI

1. **Account page** (new route `/account`) — lists connected Gmails, "Add another" button,
   per-row "Disconnect."
2. **Gmail channel page** (rewrite `ChannelLive`) — replace the stub connect/disconnect
   with real OAuth + multi-account list.
3. **Setup flow** — after first Gmail connects, offer "Add another Gmail? (optional)"
   before pay.

### Disconnect guard

Refuse to disconnect the *last* identity on a user (would orphan the login).

## Implementation order

1. Migration: add `sub`, swap unique index from `(provider, uid)` → `(provider, sub)`.
   Drop existing rows (dev only, no prod users).
2. `OAuth.Google.fetch_profile/1` returns `sub`.
3. `Accounts.sign_in_with_oauth/3` + `Accounts.link_oauth_identity/4` split.
4. `OAuthController` intent branching.
5. Account LiveView (list/add/disconnect).
6. Rewrite `ChannelLive` Gmail page: real OAuth + multi-account list.
7. Setup flow "add another?" prompt.

## Out of scope (for this PR)

- Multi-token propagation into the Fly Machine. Provisioner currently writes one
  `GOOGLE_*` secret set. Multi-account means either `GOOGLE_ACCOUNTS_JSON` array or
  numbered env vars. Needs coordination with gbrain side. Separate PR.
- Other providers (Slack, WhatsApp). Pattern will apply identically; ship Google first.

## Tests

- `accounts_test.exs`:
  - sign_in finds existing by `sub`
  - sign_in attaches identity when user exists by email
  - sign_in creates user + identity when neither exists
  - link succeeds for current user
  - link refuses when `sub` already on another user
  - disconnect last identity refuses
- `oauth_controller_test.exs`:
  - `?link=true` while signed in → link path
  - `?link=true` while signed out → sign_in path (safe fallback)
  - signed-in user hitting plain `/auth/google` does not accidentally link (or does, behind flag — decide)
