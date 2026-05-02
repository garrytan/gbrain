# UI primitives + accessibility

The `/workspace/*` section runs on a hand-tuned editorial design
system — Fraunces display + Instrument Sans body, the warm `paper`
DaisyUI theme, hairline rules and small-caps eyebrows. Pages should
feel like they were laid out, not configured. This doc captures the
shared primitives that carry that look + the accessibility rules
they bake in.

The principle: **accessibility is design**, not a layer on top of it.
A skip link, a real `<label>`, a visible focus ring, a button that's
actually a `<button>` — these are part of getting the UX right, not
a remediation pass after.

## Where shared UI lives

```
lib/gbrain_web/components/
├── core_components.ex     # Phoenix scaffolding — flash, generic input, modal.
│                          #   Avoid extending; reach for Workspace.UI first.
├── workspace_layout.ex    # GBrainWeb.Workspace.Layout — the /workspace header.
├── workspace_ui.ex        # GBrainWeb.Workspace.UI — workspace-flavored primitives.
├── confirmation.ex        # GBrainWeb.ConfirmationComponent — page-based destructive flows.
└── brain_sidebar.ex       # The brain-detail sidebar + mobile topbar.
```

The line between `core_components` and `Workspace.UI`:
**`Workspace.UI` is workspace-flavored** (Fraunces display ramp,
`base-content` palette, hairline borders, 44px tap targets). Marketing
+ admin pages don't import it; they have their own minimal chrome.
If a primitive is generic enough to ship in marketing, it goes in
`core_components` (and probably already exists).

## The Workspace.UI primitives

All declared in `lib/gbrain_web/components/workspace_ui.ex`:

| Component | What it is | When to reach for it |
|---|---|---|
| `<.page_header>` | Small-caps eyebrow + display h1 + optional subtitle | Every `/workspace/*` page header. The eyebrow can be a breadcrumb when `:eyebrow_navigate` is set. |
| `<.primary_button>` | Dark-fill 44px-min Save button | Form submits + the dominant action on a page. Defaults to `type="submit"`. |
| `<.tertiary_link>` | Underlined hover-reveal text link | Secondary actions: `+ New X`, `Edit`, `Sign out`. |
| `<.copy_url>` | Read-only URL field + Copy-to-clipboard button | Anywhere we surface an invitation/share link. Encapsulates the "Copied" toggle JS. |
| `<.divided_list>` | `<ul>` with hairline top/bottom + dividers | Member rows, identity rows, workspace rows — any vertical list of equally-weighted items. |
| `<.mode_radio>` | Bordered radio card, darkens on select | The approval-mode picker on the invite-link wizard + edit pages. |
| `<.danger_zone>` | Red-bordered "Delete X" panel | Settings pages with destructive actions. Forces a `:navigate` target — never a JS confirm or POST shortcut, so the destruction routes through the page-based confirmation pattern. |

When the same kind of element shows up on a new page, **add it to
`Workspace.UI` rather than copy-pasting Tailwind soup**. The module's
purpose is centralizing the visual contract — the day we tweak the
button radius or eyebrow tracking, every page should move together.

## Accessibility rules baked in

These aren't a checklist to remember; they're properties of the
primitives + patterns above. Use them and you're already compliant.

### Skip-to-main-content

`root.html.heex` includes a `sr-only focus:not-sr-only` skip link
above the dev toolbar. Every `<main>` element across the app carries
`id="main-content"` so the link works from any page.

When you add a new page that doesn't use `<main>` (rare — only some
sidebar-flush layouts), set `id="main-content"` on the equivalent
top-level scrollable region instead.

### Page-based confirmation, not modals

Destructive actions never use `data-confirm` or a JS modal. They
route through the page-based pattern at
`/<resource>/confirmation`, rendered by
`GBrainWeb.ConfirmationComponent`. See [docs/confirmation.md](confirmation.md)
for the rationale + recipe.

`<.danger_zone>` enforces this — its only action attribute is
`:navigate`, so you can't pass a JS handler.

A grep for `data-confirm` should return zero hits. Same for `confirm(`
in JS. CI doesn't gate on this yet, but treat it like a hard rule.

### Focus-visible

Inputs that strip `outline-none` either:

1. Have a parent with `focus-within:` styling carrying the indicator
   (the chat composer, the invite-link wizard's `@`-domain box), **or**
2. Replace it with `focus:ring-2 focus:ring-base-content/30` plus the
   border-color change.

Border-color alone is acceptable when the contrast jump is at least
~3:1 (`/10 → /60`). Don't ship inputs that strip focus and rely on
nothing.

### Real `<label>`s

Form fields get a real `<label for=...>`. `aria-label` is acceptable
only when there's no visible label (filter inputs, search boxes); in
those cases set `aria-label` explicitly — `placeholder` text doesn't
count as a label.

The rename forms on `OrgSettingsLive` + `BrainSettingsLive` use
`aria-label="Workspace name"` / `"Brain name"` because the field is
the page hero and a separate label would be redundant. That's the
exception, not the rule.

### Buttons vs. links

- A `<button>` does something on this page (submits a form, toggles
  state, opens a dialog).
- An `<a>` / `<.link>` navigates. Even if it leads to a destructive
  action — the destruction itself happens on the destination page's
  POST.

Don't render a `<span role="button" aria-disabled="true">` to fake a
disabled link. If the action shouldn't be available, render nothing
and explain why in surrounding prose. The `AccountLive` last-identity
case is the canonical example.

### Tap targets ≥ 44×44px

`<.primary_button>` and the mobile menu toggle both have
`min-h-[44px]`. The `<.tertiary_link>` is text-in-flow and exempt
under WCAG. When you add a new clickable surface, check that it
clears 44px on mobile — the safest path is to copy from an existing
primitive.

### Color is not the only signal

Status pills, progress dots, and the danger-zone panel all pair color
with text or shape. The provisioning step indicator uses a dot **and**
a pulse animation **and** an "in progress" label. Don't ship UI that
relies on red/green alone.

### Mobile menu

The workspace header's mobile menu uses a labeled `[ Menu ]` /
`[ Close ]` text button — not a hamburger glyph. CLAUDE.md forbids
icon-only nav patterns; this is the canonical correct shape if you
need to add another. `aria-expanded`, `aria-controls`, Escape-to-close,
and focus-return are all wired up; copy the pattern wholesale rather
than rebuilding.

## Adding a new primitive

The bar for promotion to `Workspace.UI`:

1. **Used in two or more places**, or about to be.
2. **Visually meaningful** — not just "this `<div class="...">` is
   long" but "this is a *thing* — a member row, a status pill,
   a settings panel."
3. **Small surface area** — one or two attrs and a slot, ideally.
   Anything bigger probably belongs as a sibling component, not a
   wrapper that takes 12 props.

When in doubt, leave it inline; promote on the third copy. Premature
abstraction in `Workspace.UI` makes the module harder to scan and the
primitives harder to evolve.
