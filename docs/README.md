# GBrain Documentation

Use this map to find the right doc in one jump. Start with the track that matches what you are doing.

## 1. New users

1. [Project overview and quick start](../README.md) — install keyless, import Markdown, search with citations, and inspect graph backlinks.
2. [Verified benchmarks and proof](proof.md) — where gbrain wins, where simpler setups still beat it, per-model tables, cost caveats, and build pins.
3. [Install guide](INSTALL.md) and [CLI reference](CLI_REFERENCE.md) — PGLite default setup, Postgres + pgvector, keys, verification, and every contracted CLI command.
4. [Personal brain tutorial](tutorials/personal-brain.md) — build a local brain from scratch (also see [company brain](tutorials/company-brain.md) and [household brain](tutorials/household-brain.md)).
5. [Brains and sources](architecture/brains-and-sources.md) — the two-axis model: a brain is a database, a source is a repository inside it.
6. [Where your memory lives](guides/where-your-memory-lives.md) — Git files vs database rows, [memory boundaries](guides/memory-boundaries.md), and [what private means](guides/privacy.md).
7. [Engines](ENGINES.md) — PGLite vs Postgres + pgvector, [the opt-in Rust engine](guides/rust-engine.md), [moving from PGLite to Postgres](guides/move-to-postgres.md), and the [Rust engine roadmap](architecture/rust-roadmap.md).

## 2. Agent and MCP setup

1. [Agent operating protocol](../AGENTS.md) and [agent install guide](../INSTALL_FOR_AGENTS.md) — step-by-step harness install and lookup rules.
2. [MCP overview](mcp/README.md) — connect [Claude Code](mcp/CLAUDE_CODE.md), [Codex](mcp/CODEX.md), [ChatGPT](mcp/CHATGPT.md), [Claude Desktop](mcp/CLAUDE_DESKTOP.md), [OpenClaw](mcp/OPENCLAW.md), [Grok](mcp/GROK.md), [Hermes](mcp/HERMES.md), or [OpenCode](mcp/OPENCODE.md).
3. [Connect a coding agent](tutorials/connect-coding-agent.md) — end-to-end walkthrough for local coding agents.
4. [Hosted and remote MCP](guides/hosted-harness-access.md) — expose a brain over HTTPS ([remote MCP](guides/remote-mcp.md), [deploy](mcp/DEPLOY.md), [admin](mcp/ADMIN.md)), or run the isolated [standalone relay MCP](guides/relay-mcp.md) (`gbrain relay`).
5. [Tool reference](mcp/TOOL_REFERENCE.md) and [full tool catalog](TOOL_CATALOG.md) — 37-tool starter surface, opt-in packs, and full MCP catalog.
6. [Agent operator protocol](protocol/AGENT_OPERATOR_v1.md) — machine-readable error envelopes, notices, exit codes, and [memory verbs](protocol/MEMORY_VERBS_v1.md).

## 3. Operators

1. [Live sync](guides/live-sync.md) and [shared-checkout Git rules](guides/shared-checkout-git.md) — safe multi-agent commits, [git-canonical sources](guides/git-canonical.md), and [sync unblock runbook](guides/sync-unblock-runbook.md).
2. [Health checks](GBRAIN_VERIFY.md), [troubleshooting](guides/troubleshooting.md), [repair guide](guides/repair.md), [recover an old Rust brain](guides/recover-old-rust-brain.md), [copy a Postgres brain into the new Rust engine](guides/copy-to-rust-engine.md), [move a brain there and back](guides/move-to-rust-engine.md), [back it up there](guides/rust-engine-backups.md), [credential vault](guides/credential-vault.md), [keys from 1Password](guides/onepassword-sync.md), [encrypted credentials](guides/credential-custody.md), [connected services](guides/connected-services.md), [card payments](guides/card-payments.md), and [error codes](guides/error-codes.md).
3. [Search modes](guides/search-modes.md), [who knows about a topic](guides/whoknows.md), [evidence delivery](evidence-delivery.md), [conversation archive](guides/conversation-archive.md), [chat connectors](guides/chat-connectors.md), [Slack as yourself](guides/slack-as-yourself.md), [WhatsApp](guides/message-apps.md), and [published works catalog](guides/published-works.md).
4. [Schemas and page anatomy](guides/page-anatomy.md) — [recommended schema](GBRAIN_RECOMMENDED_SCHEMA.md), [schema authoring tutorial](schema-author-tutorial.md), and [access designations](guides/access-designations.md).
5. [Operations runbooks](operations/spend-controls.md) — [pooled Postgres operations](guides/pooled-postgres-operations.md), [spend controls](operations/spend-controls.md), [local usage ledger](guides/usage-ledger.md), [backups](operations/backup-check.md), [cron scheduling](guides/cron-schedule.md), [stability policy](STABILITY.md), and [upgrades](UPGRADING_DOWNSTREAM_AGENTS.md).
6. [AI providers](ai-providers/google.md) — [Google](ai-providers/google.md), [Claude CLI](ai-providers/claude-cli.md), [local reranker](ai-providers/llama-server-reranker.md), and [TypeSafe / System One](ai-providers/typesafe.md).

## 4. Contributors

1. [Contributing guide](../CONTRIBUTING.md) and [agent rules](../AGENTS.md) — build, test, land, and the data-protection invariants.
2. [Key files index](architecture/KEY_FILES.md) — subsystem-by-subsystem map of `src/`, plus [retrieval](architecture/RETRIEVAL.md), [system of record](architecture/system-of-record.md), [thin client](architecture/thin-client.md), and the [Rust engine roadmap](architecture/rust-roadmap.md).
3. [Testing guide](TESTING.md) — unit, serial, slow, and E2E tiers, [CI guards](ci-guards.md), [CI event parity](ci-event-parity.md), and [CI red runbook](ci-red-runbook.md).
4. [Releasing guide](RELEASING.md) — changelog fragments, direct landing, and the stable channel.
5. [Eval benchmarks](eval-bench.md) and [proof table](proof.md) — BrainBench, LongMemEval, and query replay.
6. [Research beliefs and hypotheses](research/README.md) — dated research entries, negative findings, and open retrieval/architecture hypotheses.

## Where everything else lives

- [Guides index](guides/) — topic-specific how-to guides (sync, retrieval, [facts from your agent](guides/facts-from-your-agent.md), skills, [reference libraries](guides/libraries.md), [ephemeral voice hints](guides/voice-hint.md), Google, Apple, minions).
- [Integrations](integrations/README.md) — webhooks, pre-commit hooks, embedding providers, and credential gateways.
- [Philosophy](ethos/ORIGIN.md) — [thin harness, fat skills](ethos/THIN_HARNESS_FAT_SKILLS.md) and [Markdown skills as recipes](ethos/MARKDOWN_SKILLS_AS_RECIPES.md).
- Internal working artifacts (eval decision logs, design specs, earlier/internal research working notes, audit reports, plans, and archived TODOs) live outside `docs/` under `internal/docs/` and `internal/archive/`; the public research beliefs log and active hypotheses live in [docs/research/README.md](research/README.md).
