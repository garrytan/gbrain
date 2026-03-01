# Fact-Check Diff View: Design Alternatives

Three designs were considered for the fact-check diff view tab. **Design B was chosen for V1.**

## Design A: Track Changes (Google Docs / Word Style)

Character-level inline highlights within the body text, with margin notes connected by lines.

```
┌─────────────────────────────────────────────────────────────────────────────────┐
│  [Issues]  [Track Changes ▼]                                                   │
├─────────────────────────────────────────────────────────────────────────────────┤
│                                                                                 │
│   San Francisco's Board of Supervisors voted 8-3 to approve the new housing    │
│   policy on January 15, 2026.                                                   │
│                                                          ┌──────────────────┐   │
│   The SFUSD recall was driven by parents in ░2024░ who ──┤ 🔴 FACTUAL ERROR│   │
│   felt the board had lost focus on academics during      │ Was 2022, not    │   │
│   COVID.                                                 │ 2024.            │   │
│                                                          │ [Accept] [Ignore]│   │
│                                                          └──────────────────┘   │
│   By 2023, only 4% of Black students met math            ┌─────────────────┐   │
│   standards, according to ░CAASPP 2022-23 data░. ────────┤ ✓ VERIFIED      │   │
│                                                           │ Confirmed by    │   │
│                                                           │ CAASPP data.    │   │
│                                                           └─────────────────┘   │
│                                                                                 │
│   The district's new math pathway, announced by                                 │
│   Superintendent Matt Wayne, includes Algebra 1 for      ┌─────────────────┐   │
│   8th graders ░fall 2025░. ──────────────────────────────┤ 🟡 UNSOURCED    │   │
│                                                           │ No source for   │   │
│                                                           │ fall 2025 date. │   │
│                                                           │ [Accept][Ignore]│   │
│                                                           └─────────────────┘   │
└─────────────────────────────────────────────────────────────────────────────────┘
```

**Pros:**
- Most intuitive for editorial content — familiar from Word/Google Docs
- Character-level precision shows exactly what's flagged
- Body text reads naturally (no line numbers or gutter)
- Margin notes don't interrupt reading flow

**Cons:**
- Requires character-level offset matching (V1 position data has this via `offset` + `length`)
- Margin layout needs scroll sync JS (~40 LOC) to keep notes aligned with highlights
- Complex responsive behavior on narrow screens (margins collapse)
- `<mark>` span wrapping inside markdown-rendered HTML is fragile

**Effort:** ~80 LOC ERB + 40 LOC JS for scroll sync + margin positioning

**Status:** Deferred to P2. Infrastructure is ready (`offset` + `length` in `annotate_positions`).

## Design B: Code Review (GitHub PR Comments Style) — CHOSEN

Line-numbered body with annotation blocks expanding between lines, like GitHub PR inline comments.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│  [Issues]  [Diff View ▼]                                                    │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│   1 │ # SFUSD's Math Reckoning                                              │
│   2 │                                                                        │
│   3 │ San Francisco's Board of Supervisors voted 8-3 to approve the         │
│   4 │ new housing policy on January 15, 2026.                               │
│   5 │                                                                        │
│ ▐ 6 │ The SFUSD recall was driven by parents in 2024 who felt the          │
│ ▐   ├───────────────────────────────────────────────────────────────────────┤│
│ ▐   │ 🔴 FACTUAL ERROR · conf: 95%                                         ││
│ ▐   │ The SFUSD board recall was February 2022, not 2024.                  ││
│ ▐   │  ┌─ Current ──────────┐  ┌─ Proposed ─────────┐                      ││
│ ▐   │  │ parents in ░2024░  │  │ parents in ░2022░  │                      ││
│ ▐   │  └────────────────────┘  └────────────────────┘                      ││
│ ▐   │  Source: SF Chronicle           [Accept]  [Ignore]                   ││
│ ▐   ├───────────────────────────────────────────────────────────────────────┤│
│   7 │ board had lost focus on academics during COVID.                        │
│   8 │                                                                        │
│     │ ...                                                                    │
│                                                                              │
│  ── Unlocated Items (2) ────────────────────────────────────────────────────│
│  │ 🟡 UNSOURCED · "50,000 housing units" — no matching text in body        │
│  │                                             [Accept] [Ignore]            │
└─────────────────────────────────────────────────────────────────────────────┘
```

**Why this was chosen:**
1. **Simplest to implement** — line-level matching with `String#index` (no character-level span wrapping)
2. **No JS required** — pure ERB + existing `tabs_controller.js` and `fact_check_controller.js`
3. **Graceful degradation** — items that can't be located go to "Unlocated Items" section (no data loss)
4. **Familiar UX** — developers and editors both understand the GitHub PR review pattern
5. **Proportional font** — body text renders as prose, not code (line numbers are monospace)

**Tradeoffs accepted:**
- Line-level granularity only (not character-level like Design A)
- Annotation blocks interrupt reading flow (unlike margin notes)
- Line number gutter adds slight visual noise

## Design C: Split Pane (Side-by-Side)

Two-column layout with scroll sync. Left column shows the body, right column shows fact-check items aligned to their corresponding text positions.

```
┌──────────────────────────────┬──────────────────────────────────────────────┐
│  Original Body               │  Fact Check Annotations                      │
├──────────────────────────────┼──────────────────────────────────────────────┤
│                              │                                              │
│  San Francisco's Board of    │                                              │
│  Supervisors voted 8-3 to   │                                              │
│  approve the new housing     │                                              │
│  policy.                     │                                              │
│                              │                                              │
│  The SFUSD recall was driven │  🔴 FACTUAL ERROR                           │
│  by parents in 2024 who felt │  Was 2022, not 2024.                        │
│  the board had lost focus.   │  Source: SF Chronicle                        │
│                              │  [Accept] [Ignore]                           │
│                              │                                              │
│  By 2023, only 4% of Black  │  ✓ VERIFIED                                 │
│  students met math standards │  Confirmed by CAASPP 2022-23 data.          │
│                              │                                              │
│  The district's new math     │  🟡 UNSOURCED                               │
│  pathway includes Algebra 1  │  No source for fall 2025 start.             │
│  for 8th graders fall 2025.  │  [Accept] [Ignore]                           │
│                              │                                              │
└──────────────────────────────┴──────────────────────────────────────────────┘
```

**Pros:**
- Body text completely uninterrupted — reads like the original article
- Clear visual separation between content and annotations
- Good for long articles with few annotations (right column stays sparse)

**Cons:**
- Scroll sync JS required (~30 LOC) to keep right column aligned with left
- Halves the width for body text — bad for long prose on narrow screens
- Mobile unusable — must collapse to single column (losing the "side-by-side" value)
- Right column has lots of empty space for lines without annotations

**Effort:** ~60 LOC ERB + 30 LOC JS for scroll sync

**Status:** Deferred. Could revisit for wide-screen admin users if Design B feels cramped.

## Decision Summary

| Criterion | A: Track Changes | B: Code Review | C: Split Pane |
|-----------|------------------|----------------|---------------|
| Implementation effort | Medium | **Low** | Medium |
| JS required | Yes (scroll sync) | **No** | Yes (scroll sync) |
| Mobile support | Hard | **Good** | Poor |
| Reading flow | Best | Good | Good |
| Precision | Character-level | Line-level | Line-level |
| Graceful degradation | Needs fuzzy matching | **Unlocated section** | Needs fuzzy matching |
| Familiar UX | Editors | **Everyone** | Diff tools |

Design B wins on implementation simplicity, mobile support, and graceful degradation. Design A is the clear upgrade path once V1 validates the UX and position matching hit rate is measured from production data.
