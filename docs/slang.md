# Slang

The vocabulary we use **internally** — in chat, PR descriptions, commit messages, module docstrings, code comments, and engineering docs. Some of it is precise (matches a real schema or module name), some of it is shorthand that came out of a hallway conversation and stuck.

**None of it appears in user-facing copy.** Not in marketing pages, not in workspace LiveViews, not in flash messages, not in activity logs the customer sees, not in `priv/content/docs/brain/*` (the customer-facing setup docs at `/docs/brain/*`), not in customer email bodies, not in button labels. If a paying customer can see the string, it has to be plain product language. The rule is enforced socially today — there is no grep gate. PR reviewers should scrub.

The customer-side vocabulary lives in [terminology.md](terminology.md) (engineering concepts + the schema dictionary, also internal) and in the actual product copy. The customer doesn't have a glossary because they shouldn't need one.

## Slang → product term

| Slang (internal) | Product term (customer-facing) | Notes |
|---|---|---|
| **mothership** | "gbrain.io" / "our side" / drop | The Phoenix control plane. The word "mothership" has zero business in customer copy. |
| **control plane** | "gbrain.io" / drop | Synonym for mothership. Same rule. |
| **harness** | **brain** | The hosted unit. The schema name (`GBrain.Harnesses.Harness`) stays in code; URLs (`/workspace/harnesses/:id`) stay because they're load-bearing; customer-visible strings say "brain." |
| **agent** (the hosted thing) | **brain** | Don't say "your agent" to a customer about the hosted unit. "Agent" is reserved for **their** MCP client (Claude Desktop, Cursor) per [terminology.md](terminology.md). |
| **machine** | **brain** | The compute layer (Docker container / Fly Machine). A customer doesn't need to know there's a distinction between brain-as-application and brain-as-machine. |
| **BYOK** / "bring your own key" | (drop, or "use your own API key") | The internal name of the `bring-your-own-key` plan. Customers see the plan as "Use your own key" if it surfaces at all. |
| **claw** / **openclaw** | (drop) | The agent runtime inside a brain. Customers should never need to name it; if you find yourself wanting to, "your brain" almost always covers it. |
| **gateway** | (drop) | The openclaw daemon inside the brain's container. Internal-only. |
| **target** | (drop — usually "staging" / "production" in dev surfaces only) | The deploy destination. Customers never see this concept. |
| **adapter** | (drop) | The `MachineAdapter` implementation (Docker / Fly / Stub). Internal-only. |
| **entitlement** | "subscription" / drop | The link between a Stripe subscription and a brain. Customers see "subscription" in Stripe-y contexts, never "entitlement." |
| **payor** | (drop — say "the person who pays" if relevant) | The org member responsible for billing. The word doesn't appear in the UI. |
| **provisioning** / **degraded** / **upgrading** | "setting up" / "starting up" / "ready" | Raw status atoms (`:provisioning`, `:degraded`, `:running`) are engineering terms. Customer surfaces use plain-English equivalents. |
| **external_id** / **fly_machine_id** / container ID | drop | Hashes like `9080d27ece1628` showing up on a "starting up" screen is the canonical version of this leak. A customer never needs to see one. |
| **skill** | "ability" / "ability" / "what your brain can do" | We sell **abilities** to customers. The OpenClaw concept underneath is called a `skill`. Different word for different audience. |
| **ornament** | (drop — it's just a glyph) | The small decorative glyph (◐, ✎, ⟡) on plans/abilities. Internal label. |

## Verbs

| Slang verb (internal) | What it means | Notes |
|---|---|---|
| **press a plate** | Generate one of the brand's hand-drawn ink illustrations and place it on a page. The metaphor is from letterpress: a metal plate gets inked, pressed onto paper, that's the impression. | The runtime is `mix gbrain.brand.sketch --subject "…" --out priv/static/branding/<dir>/<slug>.png` (or the interactive workshop at `/branding/plates/new`). Output is engraving-style ink art on a transparent background, sized per `--size square|landscape|portrait`. Every page that gets one references it as `~p"/branding/<dir>/<slug>.png"`. The illustrations themselves are called **plates** (singular **plate**); we don't have a slang verb for them in customer copy because customers don't have plates, the product just has art. |

## When you catch a leak

1. Fix the offending string in the same PR you noticed it in. Don't open a separate "scrub jargon" ticket — that's how the next leak sneaks past.
2. If the leak shape is new (a slang word not on the table above, or a new class of leak like raw status atoms), add a row to the table above in the same PR.
3. Update the [no-internal-jargon memory entry](../../../../.claude/projects/-Users-bradgessler-Projects-overtonxyz-gbrain/memory/feedback_no_internal_jargon_in_ui.md) if the rule itself needs sharpening (it shouldn't — the rule is "never" — but the examples may need refreshing).
