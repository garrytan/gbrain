# Web layer

The web side of the app is split into named sections, reflected in routes, file paths, and module names. Adding a new feature? Decide which section it belongs in first.

| Section | URLs | Files | Modules | Audience |
|---|---|---|---|---|
| **Marketing** | `/`, `/abilities/:id`, `/privacy` | `lib/gbrain_web/controllers/marketing/` | `GBrainWeb.Marketing.*` | Public, anonymous-friendly |
| **Auth + billing** | `/auth/google/*`, `/session`, `/checkout/*` | `lib/gbrain_web/controllers/{auth,billing}/` | `GBrainWeb.Auth.*`, `GBrainWeb.Billing.*` | Cross-cutting flows that move users between sections |
| **Workspace** | `/workspace`, `/workspace/account`, `/workspace/orgs/:id` | `lib/gbrain_web/live/workspace/` | `GBrainWeb.Workspace.*` | Signed-in users — what you actually pay for |
| **Ministry** | `/ministry/*` | `lib/gbrain_web/live/ministry/` | `GBrainWeb.Ministry.*` | gbrain operators on the email allow-list (`:admin_emails` config; default `brad@overton.xyz`, `jamison@overton.xyz`). Anyone else gets 404. |

**Shared UI** lives in `lib/gbrain_web/components/`:
- `core_components.ex` — Phoenix-generated primitives (flash, generic input, modal). Avoid extending; reach for `Workspace.UI` first for anything user-facing in `/workspace/*`.
- `workspace_layout.ex` (`GBrainWeb.Workspace.Layout`) — the `/workspace` header used by every Workspace.* LiveView.
- `workspace_ui.ex` (`GBrainWeb.Workspace.UI`) — workspace-flavored primitives: `<.page_header>`, `<.primary_button>`, `<.tertiary_link>`, `<.copy_url>`, `<.divided_list>`, `<.mode_radio>`, `<.danger_zone>`. Bake in the accessibility rules (44px tap targets, real labels, no JS-modal destructive actions). See [ui.md](ui.md).
- `confirmation.ex` (`GBrainWeb.ConfirmationComponent`) — the page-based confirmation pattern for destructive actions. `data-confirm` is banned; see [confirmation.md](confirmation.md).
- (Add a `marketing_layout.ex` when marketing has shared chrome to factor out — currently each marketing template has its own minimal header.)

## Style with Tailwind, structure with Phoenix function components

- **Default to Tailwind utility classes.** Add CSS in `assets/css/app.css` only for things utilities can't do well (rendered-markdown scopes like `.prose` / `.chat-prose`, custom theme tokens, complex pseudo-element work). Don't reinvent button/input styling — use the existing tokens from the `paper` theme + DaisyUI primitives.
- **Lift repeated or structurally-meaningful markup into a `Phoenix.Component`** with `attr` / `slot` declarations. Anything iterated by `:for`, anything that's a self-contained visual unit (a message, a composer, a sidebar), or anything reused across two LiveViews should be a component — not raw HEEx duplicated inline.
- **Where they live**: page-private components stay inside the LiveView module (a `def message(assigns)` next to `def render`). When a component graduates to use across multiple pages, move it to `lib/gbrain_web/components/<name>.ex`.
- **What they buy you**: render functions stay short and scannable; props are explicit (no implicit reliance on `@assigns`); slots make composition obvious; you can preview and test them in isolation.

**Routing pattern** in `lib/gbrain_web/router.ex`: each section gets its own `scope` block with the section module as the second argument so all controllers/LiveViews resolve relative to the namespace. The `live_session :workspace` block sits inside the `/workspace` scope so all workspace LiveViews share auth setup.
