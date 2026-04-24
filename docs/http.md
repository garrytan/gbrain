# HTTP & resources

HTTP is part of the medium. Content pages use full HTTP semantics —
ETag/Cache-Control, correct status codes, RESTful resource URLs,
verbs matching their semantics. URLs should look beautiful and be
consistent across the site; the URL bar is UX. LiveView pages don't
follow pure REST (the WS upgrade is out of band), but their initial
HTTP response is still correct and they fall back gracefully when JS
isn't available.

URL-facing identifiers — slugs, route segments, folder names that end
up in public URLs — use **kebab-case** (`rules-committee-digest`).
Internal Elixir code (variable names, atoms, module names) stays
snake_case as the language dictates. The boundary is explicit: folder
names on disk match URL slugs; Elixir code references those slugs as
strings.

## The rule

Everything between `/` in a URL uses `-`, not `_`:

```
/abilities/rules-committee-digest       ✓
/abilities/rules_committee_digest       ✗
```

Why: underscore URLs work, but they stand out as "Python/Rails app" to
anyone who looks at the URL bar — a small tell of technical seepage,
the same way `?action=edit&id=42` used to be. Kebab-case is what
search engines, Slack unfurls, OG scrapers, and most humans expect.

## Folder name = id = URL slug

The ability catalog follows this, and it's the convention for every
future on-disk catalog (plans, channels, brains — whichever):

```
priv/abilities/<category>/<ability-id>/ability.md
```

The folder name is the id is the URL slug. One string, three roles:
filesystem path, primary key, URL. `Abilities.get("rules-committee-digest")`
and `GET /abilities/rules-committee-digest` resolve to the same item.

## Elixir code: snake_case as usual

Module names, variable names, and unquoted atoms stay snake_case.
Nothing changes inside `.ex` files *except* that string identifiers
that end up in URLs are kebab-case:

```elixir
# Variable — snake_case, like any Elixir code.
ability = Abilities.get("rules-committee-digest")

# Atom form — needs quoting because of the dash. Strings preferred.
Abilities.get(:"rules-committee-digest")   # works, ugly
Abilities.get("rules-committee-digest")    # idiomatic
```

The `Abilities.get/1` atom clause stays as a compat shim for callers
that happen to hold an atom; new code passes strings.

## Phoenix resource routes

Follow Phoenix's own conventions:

- Plural for collections: `/abilities`, `/teams`, `/brains`.
- Singular with id for members: `/abilities/rules-committee-digest`.
- Nouns where REST applies: `/brains/:slug`, not `/get-brain/:slug`.
- Verb-named segments only when the action doesn't fit REST: e.g.
  `POST /abilities/:id/install` — the `install` suffix is fine
  because it's a domain verb, not a CRUD verb.

## Multi-word resource names

If a resource's name is more than one word, use kebab-case at the
route level too:

```
/tenant-upgrades                          ✓  (plural collection)
/tenant-upgrades/:id                      ✓  (member)
/tenant_upgrades                          ✗
```

The module/controller stays snake_case in code (`GStackWeb.TenantUpgradesController`);
only the URL segment uses `-`.

## When to break the rule

Don't. If you hit an id that's already a well-known external string
(a Stripe product id, a filename extension, a third-party service's
canonical name), use the string as-is and don't transform it — it's
an identifier we didn't choose, not a slug we defined.

## What's already kebab-case in this repo

- Every ability folder under `priv/abilities/<category>/<ability>/`.
- Every URL segment for ability pages (`/abilities/:id`,
  `/abilities/:id/setup`, `/abilities/:id/install`).

When you add a new resource with URLs, match this pattern.

## HTTP hygiene for content pages

Content pages — the landing, ability pages, privacy, anything
marketing-ish that's mostly static HTML — are expected to use full
HTTP semantics. Sloppy HTTP on a content page reads the same as
sloppy typography: a small, visible failure of craft.

### Status codes

Use the right one, every time:

| Code | Use |
|------|-----|
| **200** | Normal successful response. |
| **301** | Permanent rename. An old URL is *gone*, use the new one forever. |
| **302** | Temporary / session-dependent redirect. Don't cache the redirect itself. |
| **304** | Client's `If-None-Match` matched — no body, let them use their cache. |
| **404** | The URL doesn't name anything. Not a redirect-home; an actual 404. |

The one currently cutting corners: `AbilityController.show` 302-redirects to `/` when an id is unknown. That's wrong — missing resources are `404`. Fix when we next touch that controller.

### Redirects from the kebab-case rename

When a resource gets renamed (e.g., old `rules_committee_digest` → new `rules-committee-digest`), emit a **301** from the old path to the new, not a silent redirect-home. The old path was valid; we moved it; we should say so in a way caches, search engines, and humans can all pick up.

### ETag + Cache-Control

For controller-rendered content pages, the response is deterministic from a small set of inputs:

- The compiled ability/category catalog digest (changes only on recompile).
- The privacy/marketing content digest (same — compile-time).
- The user's auth state (logged-in vs. not — flips the header copy).

That's enough to compute a strong ETag cheaply on every request. Clients with `If-None-Match` get a 304; everyone else gets 200 plus the ETag for next time.

Cache-Control shape for content pages:

```
Cache-Control: public, max-age=0, must-revalidate
ETag: "<hash>"
Vary: Cookie
```

- `public` + `must-revalidate` lets shared caches (CDN, corporate proxies) hold the response, but always phone home to re-validate.
- `max-age=0` means "check with me every time" — cheap via `If-None-Match`.
- `Vary: Cookie` keeps logged-in renders from being served to logged-out visitors and vice versa.

Static assets (`/assets/*`) are the opposite: long `max-age` + content-hashed filenames. Phoenix's digest pipeline already handles that.

### LiveView pages

LiveView mounts over HTTP first, then upgrades to WebSocket. Two things still matter:

1. **The initial HTTP response** should return the right status code and respect `Vary: Cookie`. A LiveView rendering a resource that doesn't exist should return `404` from the mount/dispatch, not redirect-home.
2. **The page should degrade**. If JS is off, the first render shouldn't be a blank shell — enough HTML to convey purpose should be in the initial response body. Most Phoenix LiveView pages already do this via `render/1` returning real HTML on the initial mount.

We accept that the WS frames themselves diverge from REST — that's the nature of LiveView. The HTTP door is still kept clean.

### URL beauty + consistency

URLs are UX. A few rules:

- **No query strings as navigation.** `?page=foo&tab=bar` for primary navigation is a smell; use path segments. Query strings are for filters and pagination on the resource the path already identifies.
- **Consistency across the site.** If members of a collection live at `/abilities/:id`, don't introduce `/brain-details/:slug` for an adjacent concept — pick one shape (`/brains/:slug`) and keep it.
- **Readable slugs.** Kebab-case, lowercase, no trailing slashes, no file extensions in content-page URLs (`/about`, not `/about.html`).
- **Stable slugs.** Once a resource has a URL, it keeps it. Renames ship with a 301 from the old path.

When in doubt, open DevTools on the page you changed and look: status code right? ETag present? URL shape consistent with the rest of the site? If any of those feels sloppy, fix it before shipping.
