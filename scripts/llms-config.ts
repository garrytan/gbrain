/**
 * llms-config — single source of truth for llms.txt + llms-full.txt.
 *
 * Consumed by scripts/build-llms.ts (emits llms.txt, llms-full.txt) and
 * test/build-llms.test.ts (asserts paths resolve, content contract holds).
 *
 * Adding a doc? Add it here and run `bun run build:llms`. The drift-detection
 * test fails CI if you forget.
 *
 * Fork-friendliness: `rawBaseUrl` reads from `LLMS_REPO_BASE` so forks can
 * regenerate without manual URL rewrites:
 *   LLMS_REPO_BASE=https://raw.githubusercontent.com/fork-org/gbrain/main bun run build:llms
 */
import { INSTALL_RAW_BASE } from '../src/core/install-ref.ts';
import { repoBaseOrThrow } from '../src/core/repo-base.ts';

export type DocEntry = {
  title: string;
  description: string;
  path: string;
  includeInFull?: boolean;
};

export type DocSection = {
  heading: string;
  optional?: boolean;
  entries: DocEntry[];
};

export const PROJECT = {
  name: "GBrain",
  summary:
    "GBrain gives AI agents shared, cited memory over plain Markdown via MCP and the CLI. Keyless by default on local PGLite (keyword search and a typed knowledge graph; Postgres + pgvector for scale; synthesis needs a connected agent or chat API key), MIT-licensed to self-host or managed at gbrain.io. 0.x with frequent releases; #stable tracks soaked builds with a 14-day / 2-release contract deprecation window; the opt-in Rust engine is experimental and off by default.",
  repoUrl: "https://github.com/garrytan/gbrain",
  // Intentional: default raw URLs target INSTALL_RAW_BASE (stable) so downstream
  // readers stay on soaked docs; newly added master docs resolve on stable after
  // the next weekly/urgent promotion (override with LLMS_REPO_BASE when needed).
  rawBaseUrl: repoBaseOrThrow(process.env.LLMS_REPO_BASE, INSTALL_RAW_BASE),
};

export const SECTIONS: DocSection[] = [
  {
    heading: "Choose your agent setup",
    entries: [
      // Linked, not inlined: AGENTS.md (inlined) already routes agents to this guide, and
      // inlining it left llms-full.txt within a few bytes of FULL_SIZE_BUDGET.
      { title: "Google token socket", path: "docs/guides/google-socket.md", description: "`gbrain google mint serve`: a private Unix socket that gives local agents short-lived read-only Google tokens and makes owner-approved Google Workspace writes through an allowlisted broker; peers, approvals, gwscli and error codes.", includeInFull: false },
      { title: "Use your brain from anywhere over MCP", path: "docs/guides/remote-mcp.md", description: "`gbrain mcp expose`: publish serve --http on your Tailscale tailnet (Funnel explicit for cloud agents), user service, admin token file, grant/connect/verify hand-off, --status/--remove, troubleshooting, security posture, ngrok and cloud-host alternatives.", includeInFull: false },
      // Linked, not inlined: these three guides only apply inside Grok Bot, Muse or another
      // hosted agent, and AGENTS.md (inlined) routes those agents to them. Dropping them from the
      // bundle freed about 48 KB of FULL_SIZE_BUDGET.
      { title: "Grok Bot", path: "docs/guides/grok-bot.md", description: "Recommended: keep the brain on your computer, publish it with `gbrain mcp expose --funnel`, grant the Bot a client and install the thin CLI; local in-Bot memory as the no-host alternative. Native skill activation, shared-computer trust and dated evidence.", includeInFull: false },
      { title: "Muse personal agent", path: "docs/guides/muse.md", description: "Verify durable storage first; connect Muse to your published brain (`gbrain mcp expose --funnel` + thin CLI) or add local explicit memory with provenance alongside Muse's native memory; distinguish Muse Code and unverified native MCP.", includeInFull: false },
      { title: "Inside an existing agent", path: "docs/guides/in-agent-setup.md", description: "Isolated setup, absolute launcher, receipts, keyless maintenance, complete private backup and safe restoration.", includeInFull: false },
      { title: "Inside an app", path: "docs/guides/inside-an-app.md", description: "For an app that ships a pinned gbrain and runs `gbrain serve` for its users: self-upgrade off, one home and a clean environment per brain, one server per brain, windowed reads, and backup, restore and rollback.", includeInFull: false },
      { title: "Owner turns in a shared room", path: "docs/guides/rooms.md", description: "Declare the group chat an answer goes into (X-Gbrain-Room, _meta.room, a room argument): the owner's read is unchanged and every page and fact is marked room_access with whether the room could have read it; reasons, notices, who may ask, and keeping raw results out of the group transcript.", includeInFull: false },
      { title: "Guest notes", path: "docs/guides/guest-notes.md", description: "Keep what outside guests in a group chat say apart from your own pages: a database-only guest source (`gbrain guests init`), the writer list, how the broker saves a note with its sender and group, the warning every read shows, `gbrain guests promote`, `gbrain guests grant-owner-clients` and the guest_source doctor check.", includeInFull: false },
      { title: "Portable profile", path: "docs/guides/profile.md", description: "Save your sizes, diet, allergies and constraints with remember --facet; any connected agent reads them with context_pack {profile: true} or gbrain profile, scoped to the caller (a member reads only its own).", includeInFull: false },
      { title: "Known names", path: "docs/guides/known-names.md", description: "`gbrain known-names --json` (MCP tool `known_names`): every name the brain knows a person by (title, aliases, handle), for a privacy check a tool runs on its own machine before it publishes text; the digest for unchanged lists, source and type filters.", includeInFull: false },
      { title: "Memory boundaries", path: "docs/guides/memory-boundaries.md", description: "Durable shared preferences versus harness state; remote graph maintenance, provider text disclosure, authorization and full-backup limits; large pages (segmented storage up to 256 MiB on Postgres, append_page / gbrain append, upload sessions, windowed reads, limits per entry point).", includeInFull: false },
      { title: "Page history", path: "docs/guides/page-history.md", description: "Why a page changed: an optional reason on page writes, replaced_because in get_versions, the gbrain-reason commit trailer, remote visibility and repo-less brains.", includeInFull: false },
      { title: "The value card", path: "docs/guides/value-card.md", description: "gbrain value, a command on the brain host only (not an MCP tool): real counts of what the brain holds and has done, each measured, off or unavailable.", includeInFull: false },
      { title: "Where gbrain wins and loses", path: "docs/proof.md", description: "Ten verified wins and six honest losses from gbrain-evals at a pinned commit, each with its build, date, size, judge and interval where published, including where simpler setups win or trade accuracy for cost; vendor LongMemEval figures and why they aren't comparable.", includeInFull: false },
      { title: "What you'd build without gbrain", path: "docs/guides/what-youd-build.md", description: "Each part of gbrain (sync with a writer lock, hybrid search, facts with provenance, per-page access, entity resolution, the conversation archive, doctor and repair, the MCP server, evals), what it does and what a simpler setup covers instead.", includeInFull: false },
      { title: "The morning note", path: "docs/guides/morning-note.md", description: "What the nightly cycle learned and how to answer it: gbrain learned, learned-keep and learned-undo, the session-start count line, expiry and the defaults that turn nightly learning on.", includeInFull: false },
      { title: "Brain versus session memory", path: "docs/guides/brain-vs-memory.md", description: "Route durable facts and preferences to shared memory, configuration to the harness, and temporary work to session state.", includeInFull: false },
      // Linked, not inlined: it applies only once a brain already runs on another machine, and AGENTS.md (inlined) routes those agents to it; dropping it gave the bundle room under FULL_SIZE_BUDGET.
      { title: "Connect a hosted brain", path: "docs/guides/hosted-harness-access.md", description: "Getting the HTTPS endpoint (`gbrain mcp expose`, admin token file), host-side grants, private credential handoff, harness installation, profile repair, delegation limits and honest verification.", includeInFull: false },
      { title: "Harness adapter reference", path: "docs/guides/harness-adapters.md", description: "Registry-generated transport, authentication lifetime and configuration facts.", includeInFull: false },
      { title: "Harness validation evidence", path: "docs/guides/harness-validation.md", description: "Local lifecycle and HTTP/worker proof, reproducible tests, and the remaining actual-harness acceptance checks.", includeInFull: false },
    ],
  },
  {
    heading: "Core entry points",
    entries: [
      {
        title: "AGENTS.md",
        description:
          "Canonical agent contract: hosted/self-hosted install pointer, lookup table, memory operating protocol, shared-checkout Git rules, operator error contract, trust boundary, and on-demand task index.",
        path: "AGENTS.md",
      },
      {
        title: "CLAUDE.md",
        description:
          "Claude Code and contributor delta built on AGENTS.md: North Star, two axes, architecture invariants, on-demand reference map, and inline ship IRON RULES.",
        path: "CLAUDE.md",
      },
      {
        title: "docs/architecture/KEY_FILES.md",
        description:
          "Bounded navigation index for subsystem references: find a source file's current behavior, invariants, and test evidence without loading the entire reference corpus.",
        path: "docs/architecture/KEY_FILES.md",
        includeInFull: false,
      },
      {
        title: "docs/architecture/thin-client.md",
        description:
          "The thin-client / remote-MCP / cross-modal routing seam: isThinClient detection, callRemoteTool, SSRF-hardened URL validation, per-command routing.",
        path: "docs/architecture/thin-client.md",
        includeInFull: false,
      },
      {
        title: "docs/architecture/brains-and-sources.md",
        description:
          "The two axes: a brain is which database, a source is which repo inside it. Resolution precedence for --brain and --source, topologies, Git as the parent of a source with a checkout (mixed, strict, mirror, database-only), entity identity across sources, cross-source links and what confines remote callers.",
        path: "docs/architecture/brains-and-sources.md",
        includeInFull: false,
      },
      {
        title: "INSTALL_FOR_AGENTS.md",
        description: "Step-by-step agent installation (steps 0-9): install, keyless init, the first-run decision bundle, harness wiring, verification and upgrades.",
        path: "INSTALL_FOR_AGENTS.md",
      },
      {
        title: "docs/STABILITY.md",
        description: "Which release the default install follows (the stable channel), what stays the same on stable and how much warning a change gets, how a release becomes stable, how often stable moves, staying on stable, pinning a version, going back, where behaviour changes are announced, and what the alpha channel is for.",
        path: "docs/STABILITY.md",
      },
      {
        title: "docs/protocol/AGENT_OPERATOR_v1.md",
        description:
          "The agent operator contract: read `code`, follow `fix.next` (run / ask_user / tell_user_to_run / wait / report), run `fix.verify`. Error envelope, notices and mute, effects/actor/next table, consent and preapproval, exit codes, marker grammar, compatibility policy, first run, and how to make gbrain work better for your user.",
        path: "docs/protocol/AGENT_OPERATOR_v1.md",
      },
      {
        title: "skills/RESOLVER.md",
        description: "Skill dispatcher. Read first for any task.",
        path: "skills/RESOLVER.md",
      },
      {
        title: "README.md",
        description: "Project overview, keyless quickstart, hosted option, benchmarks, and architecture.",
        path: "README.md",
      },
      {
        title: "docs/README.md",
        description: "One-screen map of GBrain documentation with reading orders for new users, agent/MCP setup, operators, and contributors.",
        path: "docs/README.md",
        includeInFull: false,
      },
    ],
  },
  {
    heading: "Configuration",
    entries: [
      {
        title: "docs/guides/multi-hop.md",
        description: "Multi-hop relationship questions: typed hop chains over links (search planner + traverse_graph hops), evidence edges, refusals, notices, settings.",
        path: "docs/guides/multi-hop.md",
        includeInFull: false,
      },
      {
        title: "docs/ENGINES.md",
        description: "Choosing an engine (PGLite default, Postgres + pgvector, experimental off-by-default Rust), TLS, vector index limits, engine status, db-repair, and pool sizing.",
        path: "docs/ENGINES.md",
      },
      {
        title: "docs/architecture/rust-roadmap.md",
        description: "Current public Rust roadmap: supported PostgreSQL and PGLite engines, why the PostgreSQL Rust accelerator was shelved, legacy rust/ addon vs active standalone rust-next/ engine, merged milestones, remaining work, reproducible benchmark scopes, and how to contribute.",
        path: "docs/architecture/rust-roadmap.md",
        includeInFull: false,
      },
      {
        title: "docs/reference/engines-internals.md",
        description: "Engine internals and operator reference: engine-sql domains, Postgres RLS SQL recipes, openEngine embedded-host API, canonical schema sources, pool diagnostics, JSONB rules, and experimental Rust engine shell and shadow mode.",
        path: "docs/reference/engines-internals.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/engine-shadow-bench.md",
        description: "Rust engine shadow mode, criterion 8: `gbrain engine shadow bench --import <receipt.json>`, what the speed receipt must hold, how a row counts as worse, better or not measured, and what the import never does.",
        path: "docs/guides/engine-shadow-bench.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/engine-shadow-drill.md",
        description: "Rust engine shadow mode, criterion 10: `gbrain engine shadow drill`, the restore drill on the shadow store and the eval-gates fetch, what they check and keep, and what status and the swap read.",
        path: "docs/guides/engine-shadow-drill.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/move-to-postgres.md",
        description:
          "Move a PGLite brain to Postgres with its history: --url-env target setup, plan (exit 3) then --yes --expect, status/resume/rollback, what moves vs stays on this computer, recovery by error code.",
        path: "docs/guides/move-to-postgres.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/pooled-postgres-operations.md",
        description:
          "Multi-process pooled Postgres 16 + PgBouncer operations: search-outcome buckets, dual-denominator per-1,000 comparable-search cancellation normalization, independent per-workaround retirement gates, and the parameterized topology regression profile.",
        path: "docs/guides/pooled-postgres-operations.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/where-your-memory-lives.md",
        description:
          "The quotable answer to \"database, vector store or Markdown?\": Markdown with frontmatter in a folder you own (normally Git) is the record, Postgres with embeddings and keyword search is a rebuildable index, and database-only records (private pages on strict sources, facts with no page, history, receipts) need a database backup. Where the folder is, mixed vs strict sources, what to back up.",
        path: "docs/guides/where-your-memory-lives.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/page-anatomy.md",
        description:
          "Anatomy of a page on one annotated example: frontmatter keys gbrain reads and stamps, compiled truth, the `<!-- timeline -->` sentinel and `- **YYYY-MM-DD** | Source — Summary` rows, the facts and takes fences, and schema-pack types; links to the four reference docs.",
        path: "docs/guides/page-anatomy.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/entity-scoped-facts.md",
        description:
          "Different answer per client: `remember --entity` ties a fact to a page, `recall <entity>` reads only that client's facts, `recall --question` with no entity returns a flat list with each row's entity_slug, and a default kept on its own page.",
        path: "docs/guides/entity-scoped-facts.md",
        includeInFull: false,
      },
      {
        title: "docs/GBRAIN_RECOMMENDED_SCHEMA.md",
        description:
          "MECE directory structure (people/, companies/, concepts/).",
        path: "docs/GBRAIN_RECOMMENDED_SCHEMA.md",
        // v0.40.6.0: 64KB reference doc. Web index entry stays; the single-fetch
        // bundle gets the README + setup guides instead. Keeps llms-full.txt
        // under the 600KB budget as CLAUDE.md grows with each release.
        includeInFull: false,
      },
      {
        // Link-only: the bundle reached FULL_SIZE_BUDGET; this value-explainer is
        // the least operational inlined doc, so it gives way to protocol docs.
        title: "docs/what-schemas-unlock.md",
        description:
          "Why schemas matter: 7 killer use cases (4000 invisible meetings, founder ops brain, research brain, legal brain, team brain, agent-as-co-curator) + the structural argument for typed page kinds. Read this before pitching schema authoring.",
        path: "docs/what-schemas-unlock.md",
        includeInFull: false,
      },
      {
        title: "docs/schema-author-tutorial.md",
        description:
          "5-minute walkthrough: fork the bundled pack, add a custom `researcher` type, backfill existing pages via `gbrain schema sync --apply`, prove the T1.5 wiring via `gbrain whoknows`.",
        path: "docs/schema-author-tutorial.md",
        // GBRA-199: an optional walkthrough; dropped from the single-fetch
        // bundle so the memory-verb listing docs fit FULL_SIZE_BUDGET.
        // Linked, not inlined: the doctor --alert guide (troubleshooting, exit codes, cron) put llms-full.txt over FULL_SIZE_BUDGET.
        includeInFull: false,
      },
      {
        title: "docs/guides/system-one.md",
        description:
          "System One decision support (TypeSafe Jev or an llm: provider): every slot off or on, executed quickstart (`gbrain decide probe`, `probe --query`, `enable --recommended`, `status`), each slot in plain words, calibration and qualification, fail directions, egress rules, reading status/doctor, receipts, troubleshooting by refusal reason.",
        path: "docs/guides/system-one.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/retrieval-feedback.md",
        description:
          "Use-attributed retrieval feedback: answer ids, `rate_answer` / `gbrain rate` (whole answer or single pages), how ratings move page weights and ranking (bounded ±λ), citation learning, revision handling, who may teach the brain, `gbrain feedback status|reset`, config keys and every refusal code.",
        path: "docs/guides/retrieval-feedback.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/pinned-questions.md",
        description:
          "Pinned questions: cited answers kept current from your notes (`gbrain questions pin|list|status|refresh|unpin`, `questions_*` MCP tools), read-time staleness, receipts and blocked reasons, owner-private visibility, consent for paid refresh, the standing_questions phase and the dream.auto_think migration.",
        path: "docs/guides/pinned-questions.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/live-sync.md",
        description: "Incremental markdown sync setup.",
        path: "docs/guides/live-sync.md",
        // Linked, not inlined: a one-time setup runbook (56 KB) that AGENTS.md (inlined) links
        // under Configure; dropping it, with MEMORY_VERBS_v1.md, restored about 140 KB of
        // FULL_SIZE_BUDGET after the bundle reached 799,998 bytes.
        includeInFull: false,
      },
      {
        title: "docs/guides/on-commit-sync.md",
        description: "Opt-in on-commit sync in gbrain serve (sync.on_commit) and the per-source commit→searchable/embedded latency.",
        path: "docs/guides/on-commit-sync.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/shared-checkout-git.md",
        description:
          "Committing and pushing when several agents share one brain checkout: `gbrain git commit-push` / `scripts/brain-commit-push.sh` (writer lock, path-scoped commit, in-memory merge, fast-forward-only advance), the outcome table, conflict resolution with --resolve, recovering a stuck rebase, the lock contract for host daemons, and the git commands never to run there.",
        path: "docs/guides/shared-checkout-git.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/sync-unblock-runbook.md",
        description: "Operator-agent loop for a managed catch-up on a live checkout: gbrain sync status --json (cursor, committed_last_10m, each hold and the last error with class / safe_actions / needs_human), gbrain sync unblock --apply, and the decision table (page / connection / systemic) behind them.",
        path: "docs/guides/sync-unblock-runbook.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/git-canonical.md",
        description:
          "Git-canonical (strict) sources, opt-in per source: every write committed to Git through one door before the database row, the database derived from commits (Git wins), when to turn it on, `gbrain sources canonical <id> --to git|mixed` preview and apply, remote writes through the owner's door (write_pending), declared database-only classes, rollback, doctor git_index_lag / db_ahead_of_git, `sources git-gap` and `sources reindex --from-git`.",
        path: "docs/guides/git-canonical.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/multi-source-brains.md",
        description:
          "Several repos in one brain: `gbrain sources add|list|federate`, per-request `source_ids` narrowing on search and query (never widens a grant), hosting an empty source in a bare repository (`gbrain sources host-repo`), read-only mirrors and the full `gbrain sources` verb list.",
        path: "docs/guides/multi-source-brains.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/exact-search.md",
        description:
          "`gbrain search --exact \"<phrase>\"` / MCP `search_exact`: unranked, exhaustive literal scan instead of grep, with a `complete` flag that says whether the whole scope was read; filters and limits.",
        path: "docs/guides/exact-search.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/cli-socket.md",
        description:
          "Opt-in warm CLI socket on Postgres (`gbrain serve --cli-socket`): one-shot `gbrain search`, `query`, `get` and `recall` answered by the running serve, identity matching, refusals and GBRAIN_DEBUG=1 diagnostics.",
        path: "docs/guides/cli-socket.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/upgrades-auto-update.md",
        description:
          "`gbrain upgrade` and auto-update: the stable release channel, restarting every gbrain process onto the new build, doctor runtime_build_skew, known-bad releases and recovery.",
        path: "docs/guides/upgrades-auto-update.md",
        includeInFull: false,
      },
      {
        title: "docs/mcp/TOOL_REFERENCE.md",
        description:
          "Longer guidance for each starter-surface MCP tool: defaults and edge cases per parameter (search and query `source_ids`, return_unit, match: keyword), and pointers to full-surface tools such as search_exact and append_page.",
        path: "docs/mcp/TOOL_REFERENCE.md",
        includeInFull: false,
      },
      {
        title: "docs/TOOL_CATALOG.md",
        description:
          "Generated: every MCP tool by area with its scope, starter membership and config gate (upload sessions, append_page, search_exact and the rest).",
        path: "docs/TOOL_CATALOG.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/cron-schedule.md",
        description: "Recurring job scheduling.",
        path: "docs/guides/cron-schedule.md",
      },
      {
        title: "docs/guides/minions-deployment.md",
        description:
          "Deploying the gbrain jobs worker: crontab + watchdog, inline --follow, systemd/Procfile/fly.toml, upgrade checklist.",
        path: "docs/guides/minions-deployment.md",
        // v0.41.8.0: 13KB deployment runbook. Web index entry stays;
        // single-fetch bundle drops it to keep under FULL_SIZE_BUDGET
        // (CLAUDE.md grew past 600KB once master's v0.41.2-v0.41.6 +
        // this wave's annotations landed). Operators read this once;
        // agents rarely need it in context.
        includeInFull: false,
      },
      {
        title: "docs/guides/quiet-hours.md",
        description: "Notification hold + timezone-aware delivery.",
        path: "docs/guides/quiet-hours.md",
        // Linked, not inlined: the Wave B PR 2 master merge put llms-full.txt over FULL_SIZE_BUDGET.
        includeInFull: false,
      },
      {
        title: "docs/guides/scaling-skills.md",
        description:
          "Three-tier architecture for agents with 300+ skills: always-loaded, resolver-routed, and dormant. Per-turn token math, the compact list-format resolver, and the `gbrain doctor` safety net. 306 skills, ~21K tokens freed per turn, zero capability loss.",
        path: "docs/guides/scaling-skills.md",
        // Linked, not inlined: the operator-lessons wave (cron wrapper, managed checkout, identity) put llms-full.txt over FULL_SIZE_BUDGET.
        includeInFull: false,
      },
      {
        title: "docs/guides/life-chronicle.md",
        description:
          "Life Chronicle automatic event extraction (on by default): what qualifies, per-page cost and daily ceiling, privacy, the receipt -> `gbrain dream --phase chronicle` -> `gbrain day` check, skip/failure codes with fixes, opt-out `gbrain config set auto_chronicle false`, history backfill.",
        path: "docs/guides/life-chronicle.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/dream-patterns.md",
        description:
          "Dream patterns phase: settings (min_evidence, subagent timeouts), in-cycle budget sizing from the recorded `dream.patterns.last_run` (first batch, timeout halving, `insufficient_cycle_budget` skip, probe after 3 skips), reset with `gbrain config unset dream.patterns.last_run`.",
        path: "docs/guides/dream-patterns.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/facts-from-your-agent.md",
        description:
          "Working out facts moves from gbrain to your agent: what gbrain removes on or after 2027-01-12 (background fact and promise finding, snippet and concept pages, suggested opinions, the built-in agent), what stays, the text to give your agent, and how to stop the background reading now.",
        path: "docs/guides/facts-from-your-agent.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/facts-drain.md",
        description:
          "Automatic facts drain on PGLite (on by default): queued facts-absorb jobs run inside gbrain serve, serve --http and the facts_drain cycle phase with no command; per-run, daily and job-count caps, deferrals that never drop work, doctor facts_drain, opt-out `gbrain config set facts.extraction_enabled false`.",
        path: "docs/guides/facts-drain.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/push-context.md",
        description:
          "Push-based context: the brain volunteers confidence-gated pages from the rolling conversation window. Three channels (ambient reflex, volunteer_context op, gbrain watch), config knobs, and the volunteered-vs-used feedback loop.",
        path: "docs/guides/push-context.md",
        // Linked, not inlined: same budget trim as scaling-skills.md.
        includeInFull: false,
      },
      {
        title: "docs/guides/time-aware-recall.md",
        description:
          "Time-aware recall in `gbrain think`: the current date in brain.timezone (or `--reference-date`) and content dates on each page block, with the measured accuracy gain.",
        path: "docs/guides/time-aware-recall.md",
        includeInFull: false,
      },
      {
        title: "docs/evidence-delivery.md",
        description:
          "Evidence delivery (`return_unit`): window / section / page / auto evidence instead of chunks on search, query, recall and think, packed into a token budget; response fields, fallback codes, authorization guarantees, latency, and the frozen-hit `assemble_evidence` interface for evals.",
        path: "docs/evidence-delivery.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/github-source.md",
        description:
          "Mirror GitHub issues, PRs, comments, reviews and CI checks as brain pages. One key + one registration command to a searchable mirror; webhook-driven instant refresh, poll-sweep fallback, daily reconcile, App-credential option.",
        path: "docs/guides/github-source.md",
        includeInFull: false,
      },
      {
        title: "docs/mcp/DEPLOY.md",
        description: "MCP server deployment.",
        path: "docs/mcp/DEPLOY.md",
        // Fix wave 12: 42KB operator deployment runbook. Web index entry
        // stays; the single-fetch bundle drops it to stay under
        // FULL_SIZE_BUDGET (wave 12's onboard, dream and memory-verb doc
        // additions passed 800KB). Operators read it once when deploying;
        // agents follow the llms.txt link when they need it.
        includeInFull: false,
      },
      {
        title: "docs/protocol/MEMORY_VERBS_v1.md",
        description:
          "The frozen memory-verb protocol (recall/remember/entity/synthesize/forget plus context_pack and delta): response envelopes, error contract, additive-forever versioning, surface modes, conformance certification, per-harness installs.",
        path: "docs/protocol/MEMORY_VERBS_v1.md",
        // Linked, not inlined: an 85 KB frozen wire spec for harness and server implementers;
        // `gbrain protocol --json` emits the same contract and CLAUDE.md (inlined) routes to it.
        includeInFull: false,
      },
    ],
  },
  {
    heading: "AI providers",
    entries: [
      {
        title: "docs/ai-providers/google.md",
        description:
          "Google Gemini: GOOGLE_GENERATIVE_AI_API_KEY (GEMINI_API_KEY alias), GOOGLE_GENERATIVE_AI_BASE_URL override for chat, expansion and embeddings (metering proxies, regional gateways), provider_base_urls.google.",
        path: "docs/ai-providers/google.md",
        includeInFull: false,
      },
      {
        title: "docs/ai-providers/llama-server-reranker.md",
        description:
          "Local reranker via llama.cpp --reranking: Qwen3-Reranker, --alias setup, gbrain config keys, cold-start timeout, budget-cap interaction.",
        path: "docs/ai-providers/llama-server-reranker.md",
        includeInFull: false,
      },
      {
        title: "docs/ai-providers/typesafe.md",
        description:
          "TypeSafe Jev: TYPESAFE_API_KEY (JEV_TYPESAFE_API_KEY alias), pinned vs alias models, Jev search reranker setup (#5178), pricing, limits, data handling and what never leaves the machine.",
        path: "docs/ai-providers/typesafe.md",
        includeInFull: false,
      },
    ],
  },
  {
    heading: "Debugging",
    entries: [
      {
        title: "docs/GBRAIN_VERIFY.md",
        description:
          "Post-setup verification checks for the capabilities you enabled. When a gbrain call fails or something feels off, start with docs/protocol/AGENT_OPERATOR_v1.md, then run these checks.",
        path: "docs/GBRAIN_VERIFY.md",
        // Linked, not inlined: the GBRA-224 doctor --alert guide (troubleshooting rows and the Doctor alert section, train T #8302) put llms-full.txt over FULL_SIZE_BUDGET at the v0.60.620.0 merge.
        includeInFull: false,
      },
      {
        title: "docs/guides/troubleshooting.md",
        description:
          "Symptom table with who acts, consent and a read-only verify step per row, then the long-form fixes.",
        path: "docs/guides/troubleshooting.md",
      },
      {
        title: "docs/guides/error-codes.md",
        description:
          "Generated user guide: error classes, common errors, frozen legacy `error` pairs, and direct code index. Offline: `gbrain errors <code>`.",
        path: "docs/guides/error-codes.md",
        includeInFull: false,
      },
      {
        title: "docs/reference/error-codes-catalog.md",
        description:
          "Generated full catalog: every registered error code with meaning, why, next step, actor and consent, verify command, exit code, retryability, reasons, and overrides.",
        path: "docs/reference/error-codes-catalog.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/exit-codes.md",
        description: "Exit statuses (3 = confirmation_required only, 10 pending write, 11 resumable budget stop) and what the agent does on each.",
        path: "docs/guides/exit-codes.md",
        // AGENT_OPERATOR_v1.md, inlined in full, carries the same exit table; llms-full.txt sits at its byte budget.
        includeInFull: false,
      },
      {
        title: "docs/guides/minions-fix.md",
        description: "Troubleshooting the Minions job queue.",
        path: "docs/guides/minions-fix.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/repair.md",
        description:
          "`gbrain repair <kind>` user guide: preview vs --apply, kind index, resume, capacity stop, doctor remediation plans, and upgrade recovery steps.",
        path: "docs/guides/repair.md",
        includeInFull: false,
      },
      {
        title: "docs/reference/repair-runbook.md",
        description:
          "Detailed per-kind `gbrain repair` runbooks, held-files and fences walkthroughs, upgrade symptom tables, refusal codes, setup refusals, connection notices, and identity backfill.",
        path: "docs/reference/repair-runbook.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/write-refusals.md",
        description:
          "Refusal reasons (file_database_drift, ambiguous_source_path, physical_root_device_changed, cursor_processing_options_conflict, take_row_collision, invalid_source_uri, queue_capacity, parked effects) and held-file content refusals (invalid_frontmatter and its reasons, frontmatter_slug_conflict, file_too_large, content_rejected, rename_held, sync_parser_regression) with the exact recovery command. Every refusal's `docs` field links its row directly.",
        path: "docs/guides/write-refusals.md",
        includeInFull: false,
      },
      {
        title: "docs/guides/fence-format.md",
        description:
          "Facts and takes fence format, generated from the parser: markers, columns and layouts, allowed values, holders, row-number rules, one valid example per fence, what gbrain fixes by itself and what it never guesses, and the repair gates.",
        path: "docs/guides/fence-format.md",
        includeInFull: false,
      },
      {
        title: "docs/integrations/reliability-repair.md",
        description: "Data integrity recovery.",
        path: "docs/integrations/reliability-repair.md",
        // Linked, not inlined: the GBRA-200 degraded-stamp section in AGENT_OPERATOR_v1.md put llms-full.txt over FULL_SIZE_BUDGET.
        // Linked, not inlined: the GBRA-224 W3 troubleshooting rows put llms-full.txt over FULL_SIZE_BUDGET.
        // Linked, not inlined: the INSTALL_FOR_AGENTS.md Opt-ins list (GBRA-224 W5) put llms-full.txt over FULL_SIZE_BUDGET.
        includeInFull: false,
      },
    ],
  },
  {
    heading: "Migrations",
    entries: [
      {
        title: "docs/UPGRADING_DOWNSTREAM_AGENTS.md",
        description:
          "Patches for downstream agent skill forks. One section per release.",
        path: "docs/UPGRADING_DOWNSTREAM_AGENTS.md",
        // Excluded from inlined bundle (v0.41.7.0): 25KB of release-by-release
        // migration patches that are valuable as a reference but don't need
        // to ride along in every llms-full.txt fetch. Pushes the bundle back
        // under FULL_SIZE_BUDGET after the v0.41.7.0 scaling-skills guide
        // landed.
        includeInFull: false,
      },
      {
        title: "skills/migrations/",
        description:
          "Per-version agent-executable migration instructions and post-upgrade verification.",
        path: "skills/migrations/",
      },
      {
        title: "CHANGELOG.md",
        description:
          "Release-summary voice + itemized changes + self-repair block per version.",
        path: "CHANGELOG.md",
        includeInFull: false,
      },
    ],
  },
  {
    heading: "Contributing",
    optional: true,
    entries: [
      {
        title: "docs/guides/reporting-bugs-with-an-agent.md",
        description:
          "How to report and fix GBrain bugs with a coding agent: what to check before filing, how to validate a fix, report order, and follow-up.",
        path: "docs/guides/reporting-bugs-with-an-agent.md",
        includeInFull: false,
      },
      {
        title: "docs/TESTING.md",
        description:
          "Test command tiers, the test-isolation lint (R1-R4), the canonical PGLite block, withEnv, the E2E DB lifecycle, and the file taxonomy. Maintainer-facing.",
        path: "docs/TESTING.md",
        includeInFull: false,
      },
      {
        title: "docs/RELEASING.md",
        description:
          "Full release + contributor process: pre-ship test requirements, the CHANGELOG voice + release-summary template, the 'To take advantage of vX' block, version migrations, GitHub Actions SHA refresh, PR conventions, community-PR-wave. (Ship IRON RULES stay inline in CLAUDE.md.)",
        path: "docs/RELEASING.md",
        includeInFull: false,
      },
    ],
  },
  {
    heading: "Philosophy",
    optional: true,
    entries: [
      {
        title: "docs/ethos/THIN_HARNESS_FAT_SKILLS.md",
        description: "Why skills live in markdown.",
        path: "docs/ethos/THIN_HARNESS_FAT_SKILLS.md",
        includeInFull: false,
      },
      {
        title: "docs/ethos/MARKDOWN_SKILLS_AS_RECIPES.md",
        description: "Homebrew for Personal AI.",
        path: "docs/ethos/MARKDOWN_SKILLS_AS_RECIPES.md",
        includeInFull: false,
      },
    ],
  },
  {
    heading: "Optional",
    optional: true,
    entries: [
      {
        title: "docs/architecture/generations.md",
        description:
          "Derived-data safety: how atoms, chronicle events, synthesis, facts and takes publish through one generation primitive, held results, retirements versioned and restorable for 30 days by default (generations.restore_days), and release or undo.",
        path: "docs/architecture/generations.md",
        includeInFull: false,
      },
      {
        title: "docs/architecture/infra-layer.md",
        description: "Shared infra patterns.",
        path: "docs/architecture/infra-layer.md",
        includeInFull: false,
      },
      {
        title: "docs/memorable-agents.md",
        description:
          "Optional Memorable procedural-memory integration: the session-end receipt, the config gate and kill switch, the consent model, and exactly what leaves the machine.",
        path: "docs/memorable-agents.md",
        includeInFull: false,
      },
    ],
  },
];

export const INLINE_TIPS = [
  "`gbrain doctor [--json] [--fast] [--fix]` - built-in health checks.",
  "`gbrain orphans [--json]` - pages with zero inbound wikilinks.",
  "`gbrain repair-jsonb [--dry-run]` - repair v0.12.0 double-encoded JSONB rows.",
  "`gbrain repair [<kind>] [--apply]` - preview, then fix timeline, visibility and safe-chunk damage doctor reports.",
  "`gbrain upgrade` runs post-upgrade + apply-migrations.",
  "`gbrain errors <code> [--json]` - explain any error code offline; follow its `fix.next`.",
  "`gbrain search --exact \"<phrase>\"` - every page containing a literal phrase, instead of grep.",
  "`gbrain sources git-gap <id> [--json]` - read-only: how far a source's database is from what Git has committed.",
];

// Target ~800KB so llms-full.txt fits in ~200k-token contexts with room to spare.
// Bumped 600KB→700KB in v0.41.9.0, then 700KB→750KB once CLAUDE.md crossed 700KB,
// then 750KB→800KB in v0.42.10.0 when the #972 global-basename Key Files annotation
// (landing alongside master's #1696/#1699 waves) crossed the 750KB line. CLAUDE.md
// is ~540KB+ (the bulk of the bundle) and grows ~5-15KB per release with each
// feature's Key Files annotation. CLAUDE.md is the whole point of the one-fetch
// bundle, so it stays inlined; the budget tracks its legitimate growth. Still fits
// comfortably in 200k+ context models.
// Generator prints a WARN if exceeded; ship with includeInFull=false exclusions.
export const FULL_SIZE_BUDGET = 800_000;
