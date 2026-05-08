# Confirmation pattern

When a user is about to do something they'd regret, we don't show a
JavaScript modal. We send them to a **confirmation page** — a real
URL on a real route, with the consequences spelled out and a real
form to submit.

This doc covers why, how, and the rules to follow whenever you wire
up a destructive (or otherwise consequential) action.

## Why a page, not a modal

Modals are the easy answer and the wrong one for us:

- **Browsers know how to render pages, not custom dialogs.** Pages
  inherit back/forward, refresh, share-the-URL, screen-reader page
  navigation, link-prefetch, browser zoom, and Reader mode for free.
  A modal reinvents each one — usually badly.
- **Server-side gating works without JS.** `data-confirm` triggers
  `window.confirm()`, which depends on JavaScript and on the user
  not unchecking the "prevent additional dialogs" Chrome shows after
  a few prompts. A page-based form is HTTP, no exceptions.
- **A URL is shareable, linkable, and back-buttonable.** "Send your
  admin this link to confirm" is one paste away.
- **Accessibility is the floor.** WCAG 2.1 AA is the project rule
  (CLAUDE.md). Modal focus management, escape-key handling, and
  return-focus tracking are easy to half-do. Pages skip the whole
  problem.
- **The user typing the harness's name to confirm a destroy is
  cheap to test.** Form input + server validation + redirect — three
  well-trodden lines per LiveView test.

`data-confirm` is **banned** in this codebase. Don't reach for it.
If you find one, see [Migrating away from data-confirm](#migrating-away-from-data-confirm)
below.

## The shape

```
GET  /<resource_path>/confirmation?intent=<intent>   → render the form
POST /<resource_path>/confirmation                   → answer=yes|no
```

A confirmation is a **sub-resource** of the thing being acted on.
For a brain at `/workspace/harnesses/3`, the confirmation lives at
`/workspace/harnesses/3/confirmation`. POSTing with `answer=yes`
performs the action; `answer=no` is the cancel link (which is
rendered as a `<.link>` to the resource's settings/list page, not a
form submit, so users never POST `no` from the page itself — it's a
defensive server-side default).

The `intent` query param disambiguates when one resource has more
than one destructive action. Brain has `intent=destroy` and
`intent=reprovision`; both render through the same LiveView with
different consequences and dispatch.

## The component

`GBrainWeb.ConfirmationComponent` (lib/gbrain_web/components/confirmation.ex)
is the renderer every confirmation route mounts. It's
intentionally dumb — auth, action, and copy live on the per-resource
LiveView; the component just lays the page out consistently.

Required attrs:

```elixir
attr :heading,        :string,            required: true   # "Destroy <name>?"
attr :subject_label,  :string,            required: true   # "brain", "member", "invite"
attr :subject_name,   :string,            required: true   # the human name
attr :consequences,   :list,              required: true   # see below — REQUIRED
attr :confirm_form,   Phoenix.HTML.Form,  required: true
attr :cancel_path,    :string,            required: true
```

Optional:

```elixir
attr :tone,           :atom, default: :destructive,    values: [:destructive, :neutral]
attr :challenge,      :atom, default: :click,          values: [:click, :type_subject_name]
attr :confirm_label,  :string, default: "Confirm"
attr :cancel_label,   :string, default: "Cancel"
attr :confirm_ready?, :boolean, default: false
slot :body                                              # optional preface prose
```

### Why `consequences` is required, not optional

Destructive actions surprise users. Every place this component
mounts MUST list, in plain prose, what the user is about to cause
— bullet by bullet. The component declaration enforces this:
omitting `consequences` is a compile-time error.

Good consequences:

- Lead with the worst outcome, not the easiest-to-explain one.
- Are concrete: "Brain #3 (Watch SF) is permanently destroyed,"
  not "the resource is removed."
- Spell out billing impact when relevant: "The Stripe subscription
  is canceled — billing stops immediately."
- Spell out what is **not** affected, when it's reasonable a user
  might fear: "Other brains in this org are unaffected."

Bad consequences:

- "This action cannot be undone." (Vague; tells the user nothing.)
- "Are you sure?" (Belongs in the heading, not the consequence list.)
- Implementation jargon ("the machine row will be deleted,"
  "Stripe subscription `sub_xyz` will be canceled").

## Challenges

The `:challenge` attr picks the gating mechanism, sized to match the
worst-case outcome:

| Challenge              | UI                                          | Use when                                              |
|------------------------|---------------------------------------------|-------------------------------------------------------|
| `:click` (default)     | Yes / No buttons.                           | Action is reversible (re-invite, re-link OAuth, …).   |
| `:type_subject_name`   | User must type `subject_name` exactly to enable Confirm. | Action is irreversible *and* high-consequence (destroy a brain, disband an org, drop the last admin). |

Default to `:click`. Reach for `:type_subject_name` only when an
accidental click would cost real work or money. Friction must match
the worst case, not the easiest one — a type-the-name guard for
"leave org" is condescending and slows the user down for nothing.

When you use `:type_subject_name`:

- The LiveView's `handle_event("validate", …)` updates
  `:confirm_ready?` to `true` when the typed text matches.
- The LiveView's `handle_event("confirm", …)` ALSO checks the typed
  text on the server, so a non-JS client can't bypass.

## Wiring a new confirmation

1. **Add a route** at `/<resource_path>/confirmation`. For routes
   with multiple intents, branch on `params["intent"]` inside the
   LiveView.

2. **Mount-time auth.** Authorize *before* assigning anything else.
   On failure, redirect with a flash. On admin-only intents, check
   `Orgs.admin?(org, user)` (or equivalent) and redirect non-admins
   to the resource's listing/dashboard.

3. **`handle_event("validate", …)`** — for `:type_subject_name`
   challenges, compute `confirm_ready?`. For `:click`, `{:noreply,
   socket}` is enough.

4. **`handle_event("confirm", %{"confirmation" => params})`** —
   - if `params["answer"] != "yes"`, redirect to the resource's
     listing (the cancel-link target);
   - if challenge is `:type_subject_name` and the typed text doesn't
     match, return with a flash (don't dispatch);
   - otherwise, perform the action and redirect.

5. **Render** with `<.confirmation … />`, supplying the consequence
   list as plain prose strings.

6. **Test** the four shapes: auth-blocked (anonymous, non-admin,
   missing resource), render (consequences appear), submit-yes
   (action runs, redirect happens), submit-no / cancel link (action
   does not run). For `:type_subject_name`, also test the
   button-disabled-until-match flow.

## Migrating away from `data-confirm`

If you find `data-confirm` (or `window.confirm`, or a JS modal)
guarding a destructive action:

1. Build a confirmation LiveView at the resource sub-route.
2. Replace the `<button phx-click="…">…` with a `<.link
   navigate={~p"/<resource>/<id>/confirmation">…</.link>`.
3. Move the action logic (the old `handle_event` handler in the
   parent LV) into the confirmation LV's `handle_event("confirm", …)`.
   Delete the old handler — the action *only* lives behind the
   confirmation route.
4. Remove `data-confirm` from the link/button. (It does nothing on
   a `<.link>` anyway, but leaving it confuses readers.)
5. Add tests for the new confirmation LV. Update the parent LV's
   tests to assert the link's `href`, not the old click behavior.

A grep for `data-confirm` should return zero hits in this repo. If
you add a new one, the next person to look at the codebase will
remove it again — save them the work.

## Related

- `lib/gbrain_web/components/confirmation.ex` — the component.
- `lib/gbrain_web/live/workspace/brain_confirmation_live.ex` —
  canonical wiring, supports `intent=destroy` (with
  `:type_subject_name`) and `intent=reprovision` (with `:click`).
- `lib/gbrain_web/live/workspace/org_member_confirmation_live.ex` —
  `:click` example.
- `lib/gbrain_web/live/workspace/account_identity_confirmation_live.ex` —
  `:click` example with mount-time guard against non-owner access.
- [`docs/http.md`](http.md) — confirmation as a sub-resource (HTTP
  hygiene reasons).
- CLAUDE.md → Product principles → "Polish is the product" and
  "Great design is accessible design" — the principles this pattern
  comes from.
