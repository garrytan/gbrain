# Plan: Group Think pivot — team brains, not personal

**Status:** direction decided 2026-04-22. Most of the stack stays; this doc exists so someone opening the repo six months from now doesn't spend an hour wondering why the abilities catalog used to talk about Gmail ingestion.

## What changed

The first product we're shipping is a **team brain** — one OpenClaw instance that multiple members of an organization can use to reason through shared problems — not a personal brain for individuals. Same infra, different audience, different abilities, different signup.

## Initial use cases

Two workgroups we're targeting first. Features should fall out of these, not the other way around:

1. **Editorial research for SF government meetings (Garry's List).** Download a year of SF meeting agendas/minutes on provision, keep current daily via cron, surface anything interesting to the editorial team.
2. **Alerts for Silicon Valley real estate developers.** Monitor Atherton / Palo Alto / etc. town meeting agendas for planning-related items; notify members when something relevant surfaces.

Both are "agent crawls government websites on a schedule, writes markdown notes, tells the team what matters." Same shape, different filters. Everything else (people-notes, email summaries, Gmail ingestion) is parked — see below.

## What's in-scope for this pivot

Narrow. Most of the repo doesn't need to move.

1. **Team layer in the data model.** `teams` + `team_members` tables. `tenants.team_id` replaces `tenants.user_id` as the owner. Member roles TBD but start minimal (owner, member).
2. **Signup flow templates.** Sign up → create team → invite members → pick a plan → provision. No Gmail-as-signup gate. Email/password or plain Google OAuth for auth (not for channel ingestion).
3. **Abilities catalog reorients toward research.** Two new ability folders under `priv/abilities/` as concrete anchors: `government-meeting-watch`, `real-estate-alerts`. Existing personal abilities (`people-notes`, `email-summaries`, etc.) stay in-tree but aren't the hero set.
4. **Work log / agent activity view.** New UI surface: "what did the agent do for us, when, why." Reads openclaw's existing session state — no new persistence layer. (Shape of this depends on the openclaw channel-plugin work; design lands in a separate plan.)
5. **Outbound email notifications.** We ship email transport so teams don't configure SMTP themselves. Minimal MVP: "send this summary to these members."

## What stays exactly the same

- `MachineAdapter` behaviour + Docker adapter (+ eventual Fly adapter)
- `GStack.Infra.GBrain` orchestration
- Provisioning flow + Oban job shape
- Credentials system
- Boundaries / guardrails / testing rules
- Stripe checkout shape (team is the customer instead of user)
- Catalog mechanism (`priv/brains/*`, `priv/abilities/*` — folders with frontmatter)
- Per-tenant Fly Machine + Volume topology
- Health, backups, sleep strategy, multi-region readiness
- Everything under `docs/tenants/`

The team layer is additive. It does not invalidate the tenant model — a team *owns* a tenant the same way a user used to.

## What's parked (not dead)

Explicitly on ice, not removed. Bringing back the personal brain is a follow-on, not a rewrite:

- **Gmail / Calendar OAuth as primary signup.** See [multi-gmail-linking.md](multi-gmail-linking.md).
- **Personal-brain abilities** as the hero set — `people-notes`, `email-summaries`, `conversation-tracker`, `meeting-prep`, `weekly-digest`, `knowledge-from-notes`. Files stay in `priv/abilities/` for when the personal use case re-activates.
- **"Connect Gmail → one-click trigger ability"** onboarding story from the old PLAN.md Phase 2.

These still work conceptually. We're not building them first.

## Open questions

- **Crawling at scale.** OpenClaw ships with a browser; how well does it behave inside a Fly Machine under sustained crawl load (memory, reliability)? For MVP: oversized machines. Longer-term: pool of Chrome machines the agent spawns on demand. Not a today problem.
- **Notification delivery.** Email for MVP. Slack integration TBD — answered after we've watched a few teams use the product without it.
- **Cron scheduling ownership.** Cron inside the tenant container (agent-driven) vs. cron in our control plane (control-plane-driven wakes). PLAN.md already documents this tradeoff for auto-stop; decision doesn't change with the pivot.

## Sequencing

The team layer should land before anything else on the pivot list — it changes the tenant ownership invariant, and every feature downstream assumes it. Suggested order:

1. **Teams data model** (migration + context). Coordinated with [data-model-cleanup.md](data-model-cleanup.md) so both schema moves hit the tenant row once.
2. **Signup templates.** Team creation + member invite + plan picker.
3. **Research abilities.** Flesh out the two new ability folders with real prompts + crawl hooks.
4. **Work log UI.** Requires the openclaw channel-plugin path or equivalent socket — address in a separate plan.
5. **Outbound email.** Simple transactional service, later.

Billing comes whenever it comes — the shape was already right; team-as-customer is a `customer_id` field move, not a rewrite.
