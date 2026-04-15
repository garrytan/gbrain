# Design System — Garry's List

## Product Context
- **What this is:** A 501(c)(4) civic engagement platform for the Bay Area and California
- **Who it's for:** Politically engaged Bay Area residents — members who apply, get approved, pay via Stripe, and access curated civic content
- **Space/industry:** Civic tech, community platforms, editorial/news
- **Project type:** Web app (Rails + Turbo + React components) with editorial content, admin tools, and AI-powered chat

## Aesthetic Direction
- **Direction:** Organic/Editorial — warm, place-rooted, typography-driven
- **Decoration level:** Intentional — subtle HRs (fog-dark at 60% opacity), border-left accents on blockquotes (bridge color), but mostly whitespace does the work
- **Mood:** Trustworthy and grounded, like a well-edited local publication. Not corporate, not startup-y. The design should feel like San Francisco itself — warm earth, fog, rust, and restraint.

### Accessibility Is Design

Accessibility isn't a compliance layer bolted onto the design — it *is* the design. Clear contrast makes text easier to read in sunlight, not just for low-vision users. Keyboard navigation serves the power user who hates touching their mouse. Skip-to-content links, semantic headings, and proper focus states make the site feel intentional. A civic engagement platform that isn't accessible is a contradiction — the whole point is participation.

See [docs/ACCESSIBILITY.md](docs/ACCESSIBILITY.md) for technical implementation.

### Speed Is Design

Fast feels good. A page that loads instantly feels like it's *there for you*. A page that makes you wait feels like it doesn't care. Performance isn't optimization — it's how the site treats people.

This applies to everything that affects perceived speed: self-hosted fonts over third-party CDNs, right-sized image variants over originals, eager-loaded associations over N+1 queries, composite database indexes over sequential scans. Every millisecond the user waits is a design choice.

### Visual Hierarchy (least to most emphasis)
1. Spacing & grouping (20-30px between logical areas)
2. Horizontal rules (subtle, low contrast)
3. Boxes with borders (for contained sections)
4. Boxes with shading (strong emphasis / CTA)
5. Inverted colors (dark bg, white text) — maximum emphasis

**Default to spacing first.** Avoid unnecessary boxes — use spacing and contrast before reaching for borders or backgrounds.

## Typography

### Fonts
- **Display/Hero:** Fraunces (variable, opsz 9–144, weights 400/600, italic 400) — warm, optically sized serif with character. Used for all headings.
- **Body/UI:** Source Sans 3 (weights 400/700, italic 400) — clean humanist sans-serif for all body text, UI labels, and navigation.
- **Code/Mono:** SF Mono → Fira Code → Cascadia Code (system fallback stack)

### Loading
Google Fonts CDN with preconnect:
```
fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,400;0,9..144,600;1,9..144,400&family=Source+Sans+3:ital,wght@0,400;0,700;1,400&display=swap
```

### Font Features
Body: `font-feature-settings: "ss01", "ss02", "cv01", "cv02"` + antialiased rendering.
Note: Source Sans 3 does not support these stylistic sets — see Future Refinements.

### Type Scale

| Role | Font | Size | Weight | Line Height | Tailwind |
|------|------|------|--------|-------------|----------|
| Hero/Display | Fraunces | 2.25rem (36px) | 400 | 1.15 | `text-3xl font-display` |
| H2 | Fraunces | 1.75rem (28px) | 400 | 1.2 | `text-2xl font-display` |
| H3 | Fraunces | 1.375rem (22px) | 400 | 1.25 | `text-xl font-display` |
| Prose body | Source Sans 3 | 1.125rem (18px) | 400 | 1.7 | `.prose p` |
| UI body | Source Sans 3 | 0.875rem (14px) | 400 | 1.5 | `text-sm` |
| Small/Meta | Source Sans 3 | 0.875rem (14px) | 400 | 1.5 | `text-sm` |
| Caption/Label | Source Sans 3 | 0.75rem (12px) | 500 | — | `text-xs uppercase tracking-wide` |

### Base Size
- Mobile: 14px
- Desktop (≥640px): 16px

### Chat
- Homepage widget: 13px (`.chat-message-small`)
- `/chat` page: 14px mobile, 16px desktop

## Color

### Approach
Restrained — the **Golden Gate Bridge Palette** uses one warm accent (bridge) plus a full range of earth-toned neutrals. Color is rare and meaningful.

### Palette

**The Bridge (Primary/Accent)**
| Token | Hex | Usage |
|-------|-----|-------|
| `bridge` | `#A5432E` | Primary actions, links, active states, accent borders |
| `bridge-dark` | `#8A3A28` | Hover states, darker accents |

**The Earth (Text)**
| Token | Hex | Usage |
|-------|-----|-------|
| `earth-dark` | `#2F2C27` | Headings, strong text, active tabs, inverted backgrounds |
| `earth` | `#4A4840` | Body text, primary content |
| `earth-light` | `#6B6355` | Secondary text |

**The Hills & Water (Muted)**
| Token | Hex | Usage |
|-------|-----|-------|
| `hills` | `#666260` | Tertiary text, muted labels, table headers |
| `water` | `#9E9A94` | Placeholders, disabled states, captions |
| `water-light` | `#B5B0A9` | Subtle borders, hover accents |

**The Fog (Backgrounds)**
| Token | Hex | Usage |
|-------|-----|-------|
| `fog-dark` | `#C9C5C0` | Borders, HR rules, input borders |
| `fog` | `#E2DFDA` | Section backgrounds, admin panel bg, table header bg, hover rows |

**White** — used for card backgrounds, form inputs, page backgrounds. Not defined as a theme token — uses CSS `white` directly.

### Semantic Colors

| Role | Foreground | Background | Border |
|------|-----------|------------|--------|
| Success | `#2E7D32` | `#E8F5E9` | `#C8E6C9` |
| Warning | `#E65100` | `#FFF3E0` | `#FFE0B2` |
| Danger | `#C62828` | `#FFEBEE` | `#FFCDD2` |
| Info | `#1565C0` | `#E3F2FD` | `#BBDEFB` |

### Opacity Patterns
- Tinted backgrounds: `bridge/10`, `bridge/20` for error/highlight boxes
- HR rules: `opacity: 0.6` on fog-dark border
- Disabled states: `opacity: 0.4`

## Spacing

### Base Unit
4px

### Density
Comfortable — generous but not wasteful.

### Scale

| Token | Value | Tailwind | Common Usage |
|-------|-------|----------|--------------|
| 2xs | 4px | `p-1` | Tight internal padding |
| xs | 8px | `p-2`, `gap-2` | Default element padding, flex gaps |
| sm | 12px | `p-3`, `gap-3` | Card padding, button groups |
| md | 16px | `p-4` | Standard section padding |
| lg | 24px | `p-6` | Major content sections |
| xl | 32px | `p-8` | Page-level vertical spacing |
| 2xl | 48px | — | Section breaks |
| 3xl | 64px | — | Page top/bottom padding |

### Common Patterns
- **Element padding:** `p-2` (8px) to `p-4` (16px) — most UI elements
- **Flex gaps:** `gap-2` (8px) most common, `gap-3` (12px) secondary
- **Section spacing:** `space-y-6` for feed/list views
- **Page padding:** `p-4 md:p-6` for admin panels

## Layout

### Approach
Grid-disciplined for content, responsive flex for UI chrome.

### Content Max-Widths

| Context | Max Width | Tailwind |
|---------|-----------|----------|
| Posts/Articles | 72rem | `max-w-6xl` |
| Article detail | 64rem | `max-w-5xl` |
| Feeds/Channels | 56rem | `max-w-4xl` |
| Comments/Engagement | 48rem | `max-w-3xl` |
| Compact cards | 24rem | `max-w-sm` |

### Grid Patterns
- Dashboard stats: `grid grid-cols-2 lg:grid-cols-5 gap-3`
- Dashboard widgets: `grid grid-cols-1 lg:grid-cols-2 gap-3`
- Post cards: `grid grid-cols-2 lg:grid-cols-4`

### Responsive Pattern
Mobile-first with `flex-col → sm:flex-row` as the primary responsive flip.

### Breakpoints
- **sm:** 640px — horizontal layout, desktop font size
- **md:** 768px — table visibility, admin panel density
- **lg:** 1024px — wider grids, multi-column layouts

## Border Radius

| Token | Value | Usage |
|-------|-------|-------|
| sm | 3px | Badges, small pills |
| default | 4px | Admin buttons, inputs, pagination |
| md | 6px | Cards (admin), inputs, alerts |
| lg | 8px | Cards (public), buttons, overlays |
| xl | 12px | Tooltips, speech bubbles |
| 2xl | 16px | Tweet cards, social embeds |
| full | 9999px | Avatars, filter pills, round buttons |

## Motion

### Approach
Minimal-functional — motion aids comprehension, never decorates.

### Transitions

| Category | Duration | Easing | Usage |
|----------|----------|--------|-------|
| Micro | 0.15s | ease | Hover states, focus rings, tab switches, button hover |
| Enter | 0.2s | ease-out | Dialog entry, backdrop appear |
| Content | 0.3s | ease | Expand/collapse, tooltip appear/fade, bounce-in flash messages |
| Attention | 1.5s | ease-in-out | Essay hint pulse animation |

### Details
- **Buttons:** `transition: all 0.15s ease` + `translateY(-1px)` on hover for primary
- **Focus:** `box-shadow: 0 0 0 2px rgba(176, 74, 50, 0.1)` — bridge color at 10%
- **Dialogs:** Scale from 0.96 to 1.0 + backdrop blur(2px)
- **No scroll-driven animations.** No parallax. No page transitions.

## Component Patterns

### Buttons
- **Primary:** bridge bg, white text, 600 weight, 8px radius, -1px hover lift
- **Secondary:** white bg, earth-dark text, fog-dark border, 8px radius
- **Ghost:** transparent, bridge text, no border, subtle bg on hover
- **Admin:** Smaller (12px font, 6px/12px padding, 4px radius), with --success/--danger/--secondary variants

### Links
- Color: bridge (#A5432E)
- No underline by default
- Underline on hover
- No visited state styling

### Cards
- White background, fog-dark border, 8px radius
- Body padding: 20px
- Title in Fraunces, body in Source Sans 3

### Form Inputs
- Fog-dark border, 6px radius
- Focus: bridge border + 2px bridge ring at 10% opacity
- Placeholder color: water
- Textareas: always `bg-white` (never transparent/inherited)

### Badges
- 3px radius, 3px/8px padding, 11px font, 500 weight
- Variants: success, warning, danger, info, neutral (fog bg)

### Tables
- Uppercase tracking headers on fog background
- 10px/12px cell padding
- Fog hover on rows
- Single-pixel fog border between rows

### Tabs
- Underline style (2px bottom border)
- Active: earth-dark color + border
- Hover: earth-dark color + fog-dark border
- Mobile: stacks vertical with left border accent

### Flash Messages (Speech Bubbles)
Flash messages use **speech bubbles**, not generic colored boxes. This is a core interaction pattern.

**Navbar flash (primary — user-facing pages):**
- Bridge background (#A5432E) for notices, earth-dark (#2F2C27) for alerts
- White bold text, 12px border-radius, shadow
- Upward-pointing triangle tail (CSS border trick) positioned under the logo
- Bounce-in animation: `scale(0.8) → scale(1.02) → scale(1)` over 0.3s ease-out
- Auto-dismisses after 4 seconds with fade-out
- Dismissable via X button (dismissable_controller.js)
- Full-width on mobile, positioned absolute on desktop

**Admin bear flash (admin pages):**
- White background, fog-dark border, 8px radius
- Left-pointing triangle tail (double pseudo-element for border effect) pointing toward sidebar logo
- Smaller text (13px), 500 weight
- Same auto-dismiss behavior

**Key files:**
- HTML: `app/views/shared/_navbar.html.erb` (lines 22-40)
- Admin: `app/views/layouts/admin.html.erb` (lines 66-92, 247-250)
- Animation: `app/views/layouts/application.html.erb` (lines 136-144)
- JS: `app/javascript/controllers/flash_controller.js`, `dismissable_controller.js`

**Never use Bootstrap-style colored alert boxes for flash messages.** Speech bubbles are the standard.

### Inline Alerts (embedded in content)
For non-flash, in-page alerts (validation errors, info callouts):
- Left border accent (4px) in semantic color
- Fog background, earth text
- No border-radius — clean left-edge treatment
- Use sparingly — prefer flash bubbles for action feedback

### Admin Panel
- Separate `.admin-*` component layer with explicit pixel sizing
- Fog background, 13px base font
- Compact density vs public-facing comfortable density

## Writing

Design includes the words. Good link copy is part of the visual rhythm — bad copy ("click here") is a design failure, not a content one.

### Link text
- **Never "click here".** Ever. It tells the user nothing, wastes footer real estate, and fails screen readers (which announce a list of links out of context).
- **Link the noun.** The link text should describe the destination: `Manage email preferences`, `Unsubscribe from this email`, `Read the full story`.
- **No verb-padding.** Not "To unsubscribe, click the link below." Just `Unsubscribe from this email`.
- **Sentence case for buttons and links** — `Manage email preferences`, not `Manage Email Preferences`.
- **One primary action per screen.** If there's a second option, it's a quieter inline text link, not a second button.

### Tone
- Warm, specific, brief. Trust the reader.
- Say what will happen: "We'll take you off the digest" beats "Unsubscribe request".
- Apologize plainly when something fails ("Sorry — this link has expired") rather than with system language ("Invalid or expired token").

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-03-17 | Initial design system documented | Codified from existing codebase — Tailwind theme, component CSS, and view patterns |
| 2026-03-17 | Admin UI documented as separate layer | Admin uses pixel-based `.admin-*` components; intentionally different density from public views |
| 2026-03-17 | No dark mode | App is light-mode only; not planned |
| 2026-04-14 | Writing section added | Link copy is design — codify "never click here", noun-first links, sentence case |

## Future Refinements

These are opportunities to strengthen the system without changing its direction. None are urgent — the current system ships well.

### 1. Body font upgrade
**Source Sans 3 → a warmer alternative** (e.g., Instrument Sans, Plus Jakarta Sans). Source Sans 3 is clean but reads "government form" more than "civic community." A body font with more warmth would better match Fraunces' personality as the display font. Instrument Sans also supports the stylistic set font features currently declared in CSS (ss01, ss02, cv01, cv02), which would make those declarations functional.

### 2. Harmonize semantic colors
The success/warning/danger/info colors (#2E7D32, #E65100, #C62828, #1565C0) are stock Material Design values with no relationship to the Bridge palette. Deriving palette-harmonious semantics — e.g., a muted olive-green for success, a deeper rust for danger — would make the system feel more intentional without sacrificing clarity.

### 3. Resolve the white vs fog background split
`fog` (#E2DFDA) is the defined background token, but `bg-white`/`white` appears throughout views for cards, inputs, and page backgrounds. Defining when each is appropriate — and possibly introducing a warm off-white (#FAFAF8) as the true page background — would eliminate the subtle identity split.

### 4. Tighter spacing rhythm
p-2 (8px), p-3 (12px), and p-4 (16px) are all heavily used, making spacing feel ad-hoc. Standardizing on a stricter scale (8 / 16 / 24 / 32 — drop 12 as a standard option) would create more visual consistency.

### 5. Fix no-op font feature settings
`font-feature-settings: "ss01", "ss02", "cv01", "cv02"` is declared on body, but Source Sans 3 doesn't support stylistic sets. These do nothing. Either remove them or switch to a font that uses them (see #1).
