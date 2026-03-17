---
status: shipped
branch: bradgessler/outlets
---

# Phase 2: Outlet Views — Root Access UI

**Goal:** Build RA's distinct visual identity. Dark magazine aesthetic (Wired/TechCrunch reference), own layout, homepage, article pages, navbar. Same content, completely different presentation.

**Depends on:** Phase 1 (outlet modules, `prepend_view_path`, dev toolbar switcher)

**Design references:** Wired.com (dark theme, serif headlines, hero+sidebar homepage, title-left/image-right article layout), TechCrunch (green accent, category nav, card grid)

## What Ships

1. **RA layout** — `app/outlets/outlets/root_access/views/layouts/application.html.erb`
2. **RA homepage** — hero story + sidebar picks + card grid
3. **RA post show** — magazine article layout (title left, hero image right)
4. **RA navbar** — category-based navigation, different visual weight
5. **RA footer** — minimal, dark
6. **RA stylesheet** — own CSS/fonts (loaded in RA layout, not GL's Tailwind config)

## How View Resolution Works

`prepend_view_path` (wired in Phase 1) makes RA views take priority:

```
Request to rootaccess.com/posts/some-article
  │
  ▼
Current.outlet = Outlets::RootAccess
  │
  ▼
prepend_view_path("app/outlets/outlets/root_access/views")
  │
  ▼
Rails view lookup order:
  1. app/outlets/outlets/root_access/views/posts/show.html.erb  ← found? use it
  2. app/views/posts/show.html.erb                               ← fallback
```

RA only overrides views where it differs. Everything else (admin, auth, API) falls through to `app/views/`.

## Directory Structure

```
app/outlets/outlets/root_access/
  views/
    layouts/
      application.html.erb    ← dark layout, own fonts/CSS, RA head tags
    pages/
      home.html.erb           ← hero + sidebar + card grid (Wired-style)
    posts/
      show.html.erb           ← magazine article layout
    shared/
      _navbar.html.erb        ← category nav (Security, AI, Startups, etc.)
      _footer.html.erb        ← minimal dark footer
```

## RA Layout

Own layout, not a variation of GL's. Different:
- Dark background (`bg-gray-950` or `bg-black`)
- Different font stack (serif headlines, sans body — like Wired)
- Own Google Fonts or system fonts
- Own CSS (can be a separate Tailwind build or plain CSS)
- No PostHog (or separate project)
- No GL-specific scripts (chat widget, social embed reprocessing)
- Own OG defaults, favicon, apple-touch-icon

Shared with GL:
- `csrf_meta_tags`, `csp_meta_tag`
- `javascript_importmap_tags` (shared JS infrastructure)
- `site` helper still works for branding

## RA Homepage

Reference: Wired homepage — hero article center, "Today's Picks" sidebar left, "Trending Stories" sidebar right. Below: 4-column card grid.

```
┌──────────────────────────────────────────────────────────┐
│  NAVBAR: [Logo]  Security  AI  Startups  Business  [☰]  │
├────────────┬───────────────────────┬─────────────────────┤
│ TODAY'S    │                       │ TRENDING            │
│ PICKS      │   HERO ARTICLE        │ STORIES             │
│            │   Big title           │ • Story 1           │
│ • Pick 1   │   Subtitle            │ • Story 2           │
│ • Pick 2   │   By Author           │ • Story 3           │
│ • Pick 3   │   [Hero Image]        │ • Story 4           │
├────────────┴───────────────────────┴─────────────────────┤
│  [Card]  [Card]  [Card]  [Card]                          │
│  [Card]  [Card]  [Card]  [Card]                          │
└──────────────────────────────────────────────────────────┘
```

Uses the same `Post` model, same content — just a different template rendering it.

## RA Article Page

Reference: Wired article page — author/category/date top, title left, hero image right, body below.

```
┌──────────────────────────────────────────────────────────┐
│  NAVBAR                                                   │
├──────────────────────────────────────────────────────────┤
│                                                           │
│  AUTHOR NAME  ·  CATEGORY  ·  MAR 13, 2026               │
│                                                           │
│  Big Serif              ┌─────────────────┐              │
│  Article                │                 │              │
│  Title                  │   Hero Image    │              │
│                         │                 │              │
│  Subtitle text          └─────────────────┘              │
│                                                           │
├──────────────────────────────────────────────────────────┤
│                                                           │
│  Article body (serif, ~700px max-width)                   │
│                                                           │
│  ...                                                      │
│                                                           │
├──────────────────────────────────────────────────────────┤
│  RELATED STORIES (4-column card grid)                    │
└──────────────────────────────────────────────────────────┘
```

## Open Questions

- [ ] RA font stack — which specific fonts? (Inter for body? Playfair Display for headlines?)
- [ ] RA color accent — pure black & white, or an accent color? (Wired uses red, TC uses green)
- [ ] RA favicon and apple-touch-icon
- [ ] RA CSS build — separate Tailwind config, or plain CSS in the layout?
- [ ] Channel/category taxonomy for RA nav — what categories does RA have?
- [ ] Does RA need its own Tailwind build with different theme config, or can it reuse GL's Tailwind with utility classes?

## Files to Create

| File | What |
|------|------|
| `app/outlets/outlets/root_access/views/layouts/application.html.erb` | Dark magazine layout |
| `app/outlets/outlets/root_access/views/pages/home.html.erb` | Hero + grid homepage |
| `app/outlets/outlets/root_access/views/posts/show.html.erb` | Magazine article page |
| `app/outlets/outlets/root_access/views/shared/_navbar.html.erb` | Category nav |
| `app/outlets/outlets/root_access/views/shared/_footer.html.erb` | Minimal dark footer |

## Files to Modify

None — RA views are additive. GL views untouched.

## Tests

- Integration: RA hostname renders RA layout (dark background class or RA-specific element)
- Integration: RA homepage renders hero + card grid structure
- Integration: RA post show renders magazine layout
- Integration: GL hostname still renders GL layout (no regression)
- Unit: `with_outlet(Outlets::RootAccess)` in existing view tests to verify fallback behavior

## Decisions

| Decision | Rationale |
|----------|-----------|
| GL views stay in `app/views/` | No disruption. GL is the default. Moving would be a huge diff for zero benefit. |
| RA views in `app/outlets/outlets/root_access/views/` | Colocated with the outlet module. `prepend_view_path` handles resolution. |
| RA gets its own layout, not a shared layout with conditionals | The two products look fundamentally different — different HTML structure, different CSS, different fonts. Sharing a layout would mean conditionals everywhere. |
| No theme classes | Pulled back in Phase 1 cleanup. RA's CSS lives in its own layout. |
