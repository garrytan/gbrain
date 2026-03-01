# Signup & Authentication Flows

## How users create accounts

| Entry point | What happens | Magic link redirects to |
|---|---|---|
| **Article email grabber** (footer popup) | New user → creates account + draft membership | `/membership?src=article` |
| **Article email grabber** (existing user) | Sends magic link, no new account | `/membership?src=article-relogin` |
| **/apply page** | New user → creates account + draft membership | `/membership` |
| **/apply page** (existing user) | Sends magic link, no new account | `/membership` |
| **Google OAuth** (from /apply) | Creates account + draft membership | `/membership` (server-side redirect) |
| **Login page magic link** | Just signs in | `/` (homepage) |

## What `?src=article` does

Users who enter their email on an article page haven't seen the apply page or
any pitch about membership. They were just reading content. So when their magic
link lands them on `/membership`, the `?src=article` param triggers a
"why join" section (membership benefits) above the application form.

Users who go through `/apply` or click "Join" already chose to apply — they
don't need the pitch, so no `?src` param.

## Cross-browser problem (why redirect_to is in the URL)

Magic links often open in a different browser than where the user started
(e.g. Twitter in-app browser → email opens in Safari). Session data doesn't
survive this. So the redirect destination is embedded directly in the magic
link URL as a `?redirect_to=` param, not stored in the session.

The `MagicLinksController` validates `redirect_to` against an allowlist of
path prefixes (`/apply`, `/account`, `/membership`, `/chat`, `/`).
