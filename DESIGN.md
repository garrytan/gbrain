# DESIGN.md

Design system and voice contract for `admin/` (the Vite + React operator SPA)
and the calibration/CLI user-facing surfaces.

This doc is the live calibration target for `/plan-design-review` and `/design-review`,
reflecting the implemented tokens in `admin/src/index.css` (which supersede earlier
aesthetic notes in `admin/DESIGN.md` where values differ). When a question is "does
this UI fit the system?", the answer is here.

## Voice

GBrain talks like a smart friend who knows your past, not a clinical scoring
system. Every user-facing string passes through this filter:

- Second person, contractions allowed.
- Grounded in concrete data the user can verify ("2 of 3 missed" beats
  "Brier 0.31").
- Never preachy. Never "we recommend." Never "according to your data."
- Short. Under 25 words for narrative; under one line for status.
- Numbers grounded in real outcomes, never abstract metrics without translation.

Five calibration surfaces use this voice: `pattern_statement`, `nudge`,
`forecast_blurb`, `dashboard_caption`, and `morning_pulse`. All five pass
through `gateVoice()` in `src/core/calibration/voice-gate.ts` with mode-specific
rubrics. A utility-tier judge (`resolveTierDefault('utility')`) rejects
academic-sounding candidates; after up to 2 regenerations, it falls back to a
hand-written template from `src/core/calibration/templates.ts`.

## Color tokens

Defined as CSS custom properties in `admin/src/index.css` and mirrored as inline
literals in `src/core/calibration/svg-renderer.ts`.

| Token | Value | Use |
|---|---|---|
| `--bg-primary` | `#0a0a0f` | Page background |
| `--bg-secondary` | `#14141f` | Sidebar, cards |
| `--bg-tertiary` | `#1e1e2e` | Subtle surfaces |
| `--border` | `#1e1e2e` | Borders, dividers |
| `--text-primary` | `#e0e0e0` | Body text (~14:1 contrast, WCAG AAA) |
| `--text-secondary` | `#888` | Headings, labels |
| `--text-muted` | `#777` | Tertiary text (~5.5:1 contrast, WCAG AA) |
| `--accent` | `#3b82f6` | Active states, links, primary CTAs (~5.7:1, WCAG AA) |
| `--success` | `#22c55e` | Healthy / ok status |
| `--warning` | `#f59e0b` | Doctor warnings |
| `--error` | `#ef4444` | Failures, destructive confirmations |

Focus rings use `:focus-visible { outline: 2px solid #88aaff; outline-offset: 3px; }`.
Dark theme is the only theme: the admin SPA is an operator tool, not a marketing
surface.

## Typography and layout

- `--font-sans`: `Inter, system-ui, sans-serif` (14px body, 1.5 line-height).
- `--font-mono`: `JetBrains Mono, monospace` (numbers, slugs, code, terminal data).
- 200px left sidebar (3px `--accent` left border on active item); `.main` is
  fluid (`flex: 1`, `padding: 24px 32px`, no max-width cap on data/table pages
  like `RequestLog`; keep prose blocks around 720px max for readability).
- Linear-calm density: 24px between sections, 16px between row groups, 8px
  within a row. No 3-column feature grids, decorative blobs, or icons in
  colored circles. Cards earn their frame.
- Admin pages live in `admin/src/pages/` (`Dashboard`, `Agents`, `RequestLog`,
  `Calibration`, `JobsWatch`, `Login`, `OAuthConsent`) with shared pieces in
  `admin/src/components/` (`Dialog`, `ClientGrant`, `ClientLifecycle`,
  `ClientSetup`).

## Charts

Server-rendered SVG via pure functions in `src/core/calibration/svg-renderer.ts`
(no client chart library, no DOM dependency):

- `renderBrierTrend({ series })` — sparkline with 0.25 baseline reference
- `renderDomainBars({ bars })` — horizontal accuracy bars
- `renderAbandonedThreadsCard(threads)` — text rows with revisit links
- `renderPatternStatementsCard(statements)` — clickable drill-down anchors

XSS posture: server-side `escapeXml()` on every caller-controlled string,
`.toFixed()` coercion on numbers, rendered via `<TrustedSVG>` behind
`requireAdmin`.

## Interaction patterns

- Keyboard navigation is required for CLI interaction surfaces (for example
  `J`/`K`/`space`/`u`/`q` in propose-queue review).
- Loading states read `Loading...` — no spinners on sub-200ms operations.
- Empty states carry warmth, context, and the exact next action (never bare
  "no data available").
- Error states name what failed and the exact next step (never "an error
  occurred — please try again").

## Scope and non-goals

- **Intentionally absent:** light mode, motion/animation tokens, print
  stylesheets, and a generic component-library wrapper layer beyond the shared
  dialogs/client forms in `admin/src/components/`.
- **Updating this doc:** keep it current-state. Reuse existing tokens and voice
  rules first; major additions go through `/plan-design-review`.
