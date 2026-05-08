# HTTP & resources

HTTP is part of the medium. Content pages use full HTTP semantics —
ETag/Cache-Control, correct status codes, RESTful resource URLs,
verbs matching their semantics. URLs should look beautiful and be
consistent across the site; the URL bar is UX. LiveView pages don't
follow pure REST (the WS upgrade is out of band), but their initial
HTTP response is still correct and they fall back gracefully when JS
isn't available.

## Two kinds of identifiers in URLs

GBrain uses two different URL-identifier conventions, deliberately:

- **Catalog content** — abilities and plans live in folders under
  `priv/`. The folder name **is** the id and **is** the URL slug.
  Slugs are kebab-case strings authored by humans
  (`rules-committee-digest`, `starter`).
- **User-created entities** — orgs and harnesses are addressed by their
  integer primary key. No slugs. `/workspace/orgs/42`, not
  `/workspace/orgs/brad-gessler`. The friction of slug derivation,
  validation, and collision-handling wasn't worth the prettier URL on
  a logged-in app.

The kebab-case rule below applies wherever slugs *are* used (catalog,
route segments). Integer-keyed paths are unaffected.

## The slug rule (catalog content + route segments)

Anything that lands in a slug position uses `-`, not `_`:

```
/abilities/rules-committee-digest       ✓
/abilities/rules_committee_digest       ✗
```

Why: underscore URLs work, but they stand out as "Python/Rails app" to
anyone who looks at the URL bar — a small tell of technical seepage,
the same way `?action=edit&id=42` used to be. Kebab-case is what
search engines, Slack unfurls, OG scrapers, and most humans expect.

## Folder name = id = URL slug (catalog only)

The ability and plan catalogs both follow this:

```
priv/abilities/<category>/<ability-id>/ability.md
priv/plans/<plan-id>/plan.md
```

The folder name is the id is the URL slug. One string, three roles:
filesystem path, primary key, URL. `Abilities.get("rules-committee-digest")`
and `GET /abilities/rules-committee-digest` resolve to the same item.

This pattern only applies to catalog content authored as on-disk
folders. Database-backed entities (orgs, harnesses, users) do not.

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

- Plural for collections: `/abilities`.
- Catalog members keyed by slug: `/abilities/rules-committee-digest`.
- Database-backed members keyed by integer id: `/workspace/orgs/42`.
- Nouns where REST applies, not verbs: `/workspace/orgs/:org_id`, not
  `/workspace/get-org/:org_id`.
- Verb-named segments only when the action doesn't fit REST. None
  in V1 — `POST /abilities/:id/install` was an example we used to
  have; it's gone now because the ability click triggers the checkout
  flow directly.

## Multi-word resource names

If a resource's name is more than one word, use kebab-case at the
route level:

```
/marketing-pages                          ✓  (plural collection)
/marketing-pages/:id                      ✓  (member)
/marketing_pages                          ✗
```

The module/controller stays snake_case in code; only the URL segment
uses `-`.

## When to break the rule

Don't. If you hit an id that's already a well-known external string
(a Stripe product id, a filename extension, a third-party service's
canonical name), use the string as-is and don't transform it — it's
an identifier we didn't choose, not a slug we defined.

## What's already kebab-case in this repo

- Every ability folder under `priv/abilities/<category>/<ability>/`.
- Every plan folder under `priv/plans/<plan>/`.
- Ability page URL segments: `/abilities/:id`.

When you add a new catalog with on-disk folders + URL slugs, match
this pattern. Database-backed entities (anything in the `/workspace`
section) use integer ids — see "Two kinds of identifiers" above.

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
- **Consistency across the site.** Pick one URL shape per concept and keep it. Catalog members at `/abilities/:id`; database-backed members at `/workspace/orgs/:org_id`. Don't drift between the two.
- **Readable slugs.** Kebab-case, lowercase, no trailing slashes, no file extensions in content-page URLs (`/about`, not `/about.html`).
- **Stable slugs.** Once a resource has a URL, it keeps it. Renames ship with a 301 from the old path.

When in doubt, open DevTools on the page you changed and look: status code right? ETag present? URL shape consistent with the rest of the site? If any of those feels sloppy, fix it before shipping.

## Confirmations are sub-resources, not modals

Destructive (and otherwise consequential) actions go through a
**confirmation page** that lives at a real URL on the resource:

```
GET  /<resource_path>/confirmation?intent=<intent>
POST /<resource_path>/confirmation             # answer=yes|no
```

Full design in [`docs/confirmation.md`](confirmation.md). The
HTTP-relevant rules:

- **No `data-confirm`.** That attribute triggers `window.confirm()`
  and depends on JavaScript. It's banned in this codebase. A grep
  for `data-confirm` should return zero hits.
- **Confirmation lives under the resource.** A harness's at
  `/workspace/harnesses/3`; its confirmation is at
  `/workspace/harnesses/3/confirmation`. The `intent` query param
  picks the action (`destroy`, `reprovision`, …).
- **POST creates a confirmation answer.** `answer=yes` performs the
  action; `answer=no` is the cancel link rendered as a `<.link>`
  back to the listing — the page never POSTs `no` itself.
- **Server-side gating.** When the confirmation has a typed-name
  challenge, the server validates the typed text on POST regardless
  of any client-side state.
- **The action only lives behind the confirmation route.** The
  parent LiveView links to the confirmation; it does not own a
  `phx-click` handler for the destructive action.
