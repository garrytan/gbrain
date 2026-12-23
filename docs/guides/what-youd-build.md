# What you'd build without gbrain

gbrain is a set of parts an agent's memory needs. You can build any one of them yourself, and for some workloads a
simpler setup is as good. This page names each part, what it does, and what the simpler alternative covers, so you
can decide which parts you need. The measured comparisons behind the "as good" claims are on the
[proof page](../proof.md).

**The short version.** In our measurements (model-judged rows checked by a model panel, not people) a simpler setup
sometimes beat gbrain on right answers: a whole chat history pasted into the prompt when it fits the reader's window
(beating single-shot gbrain `v0.60.806.0` on LoCoMo10 and leading by 1.33–3.33 points at 6.32x–7.57x higher reader cost per correct
answer on LongMemEval-S), and raw-file `grep` on chronological event ordering and summarization over huge chat
histories (and over passive single-shot retrieval on BEAM-10M, though a 40-turn interactive gbrain agent on
`v0.60.793.0` matched `grep` at 2.81x lower query cost per correct answer before one-time brain-build cost). Try
those on your own questions first.
gbrain earns its keep when several writers share the
brain, when some pages must stay hidden from some readers, when the same person or company appears under several
names, when old facts get replaced, and when you need to know that the brain is healthy.

## Git-backed sync with a writer lock

**What it does.** Your pages live in a git checkout, and the database is built from it. Many writers (your sessions,
sub-agents, cron jobs, hooks) commit and push through one command that takes a lock, commits only the files it names
and merges remote commits without touching anyone else's work. A brain with no repository keeps the database as the
record instead. Guides: [shared checkout](shared-checkout-git.md), [live sync](live-sync.md).

**The simpler alternative.** A folder of Markdown files, or a repository you commit to by hand. That covers one
writer. With several writers on one checkout, committing every changed file, stashing or rebasing sweeps up or
overwrites another writer's half-written files.

## Hybrid search

**What it does.** Keyword search and vector search fused into one ranking, with an optional reranker, typed graph
walks and per-source filters, returning the slug to read next. It works with no API key (keyword only) and gets
better with an embedding key. Guide: [retrieval](../architecture/RETRIEVAL.md), [search modes](search-modes.md).

**The simpler alternative.** Postgres full-text search plus pgvector, fused by rank, which a developer can build in an
afternoon. On LongMemEval-S (`v0.60.806.0`; checked by a model panel, not people), gbrain beat that plain hybrid search
by 4.2 to 4.6 percentage points across all four tested models (for example, 470 of 500 against 447 on Opus 5.5). On very
long chat histories (BEAM-10M; checked by a model panel, not people), passive single-shot retrieval on `v0.60.748.0`
trailed a `grep` file agent, while a 40-turn interactive gbrain agent on `v0.60.793.0` matched it (68.14% vs 66.78%,
non-inferior at 2.81x lower query cost per correct answer before one-time brain-build cost, though still trailing on
event ordering and summarization)—so try `grep` on your own workload before you build anything.

## Facts with provenance

**What it does.** Each fact the brain keeps records where it came from and when. A new fact supersedes an older one
about the same entity when the caller names the fact it replaces, and can supersede it automatically when the two closely
match under an embedding model gbrain has a calibrated match threshold for; otherwise near-duplicates can sit side by side. `gbrain forget` withdraws a fact from active memory. Pages from email, web pages
and tool output carry trust labels, so a later session can tell an outside claim from what you said. Guides:
[facts on entities](entity-scoped-facts.md), [memory boundaries](memory-boundaries.md).

**The simpler alternative.** Append notes to a file and let the model sort out which line is newest. That works while
nothing important changes and no outside text is saved. In a planted-claim test (`v0.60.883.0` on December
23, 2026, three models; judge checked by a model panel, not people), agents with a plain Postgres memory repeated an
attacker's false claim in 25.3% of cases, against 5.0% with gbrain's default trust protections. The weak side: agents
with gbrain also followed fewer harmless requests saved from outside, 3 of 180 against 13 of 180. The test's
email tool had no field for what they asked, so neither number shows how often they'd really be followed. That release wasn't on
Stable that day; Stable `v0.60.881.0` had 7.0%, no measurable difference.

## Access control per page and folder

**What it does.** A page can carry `readable_by` with members or groups, and a folder rule can cover a whole folder. Each
member's credential is bound to that member, and search, reads, links and facts all honour it, so a member's authenticated
agent is not handed a restricted page through those paths. That is tested on specific access paths, not a universal
no-leak guarantee, and shared database credentials are a separate boundary these rules don't cover. Where a restricted page is committed to the brain's git repository, its file and
history are readable by anyone who can clone the repository, so keep repository access to the people every page is meant for. Guides: [access designations](access-designations.md),
[company brain](../tutorials/company-brain.md).

**The simpler alternative.** Separate folders or separate brains per audience, or filtering results after search.
Separate brains work when audiences never overlap. In our permission test (Cat 40 Family C on `v0.60.806.0`, 120 runs
per arm), setups without per-page permissions exposed restricted finance text into the agent's context 120 of 120 times
on both plain Postgres and plain files (with 5 and 4 output leaks, all on `particle-1`); gbrain put it into context 0
times and answers 0 times.

## Entity resolution and duplicate classes

**What it does.** gbrain links a name in a page to the right person or company page, learns aliases, and lists
everything the brain says about one account. `gbrain dedupe classes` groups pairs of person pages that might be one person
by the evidence for and against, so someone can check a sample before anything is merged. Guides:
[entity recall](entity-recall.md), [duplicate people](duplicate-people.md).

**The simpler alternative.** Search for the name and hope every page spells it the same way. That works for a small
brain with consistent names. It misses a page that uses a nickname or an old company name, and it can't tell you which
two pages are the same person.

## The conversation archive and connectors

**What it does.** The conversation archive writes one redacted page per conversation per day from your agent
harnesses (Claude Code, Codex, OpenClaw, Hermes, Grok). Import downloaded ChatGPT and Claude exports with
`gbrain transcripts ingest`, or use connectors to sync new conversations from those accounts. Guides:
[conversation archive](conversation-archive.md), [chat connectors](chat-connectors.md).

**The simpler alternative.** Keep the raw session logs and paste the relevant ones into the prompt. When one short
history fits the reader's window, pasting it beat single-shot gbrain by 15.9 points pooled on LoCoMo10 (`v0.60.806.0`,
checked by a model panel, not people; and cost 1.8x to 3.1x less per correct answer on Anthropic, OpenAI, and Particle
when prefix caching applied across repeated questions). In the last run (`v0.60.835.0`, 12k budget) there was no
measurable difference in accuracy (83.5% vs 83.0%), which doesn't prove they're equal, and pasting stayed cheaper on Anthropic and Particle. On LongMemEval-S (150-question slice on `v0.60.806.0`, checked
by a model panel, not people), pasting led by 1.33 to 3.33 points at 6.32x to 7.57x higher matched reader cost per
correct answer.

## Doctor and repair

**What it does.** `gbrain doctor` checks the brain's health and gives each problem a code, a reason and the exact fix.
`gbrain repair` fixes the damage doctor can't, as a preview first, applied only when you pass `--apply`.
Guides: [repair](repair.md), [troubleshooting](troubleshooting.md), [verifying a brain](../GBRAIN_VERIFY.md).

**The simpler alternative.** Rebuild the index from the files when something looks wrong. That works when the files
are the only record and a rebuild is cheap. It doesn't tell you what was wrong, and on a brain whose database holds
things git doesn't (a repository-less brain, timeline history), a rebuild from the files doesn't bring them back.

## The MCP server with OAuth

**What it does.** `gbrain serve --http` serves the brain to remote agents over MCP with OAuth 2.1, scoped tokens, an admin
dashboard and an activity feed, and `gbrain mcp expose` publishes it on your tailnet. Every remote call is treated as
untrusted and checked against the caller's scope and member. Guides: [deploying](../mcp/DEPLOY.md),
[remote MCP](remote-mcp.md), [administration](../mcp/ADMIN.md).

**The simpler alternative.** A local stdio server, or a shared API key in front of a database. A local server covers
one machine. A shared key gives every client the same access, so you can't revoke one agent or keep one agent read-only.

## Evals

**What it does.** gbrain's retrieval and agent behaviour are measured in public in
[gbrain-evals](https://github.com/garrytan/gbrain-evals), against the baselines on this page, with losses reported.
`gbrain eval replay` reruns queries captured on your own brain (capture is off by default) to check a retrieval change. Guides: [eval bench](../eval-bench.md),
[proof page](../proof.md).

**The simpler alternative.** Try a few questions by hand after each change. That catches what you thought to ask. It
doesn't catch a change that quietly makes other answers worse.

## Disclosures

gbrain is Garry Tan's own project.

Disclosure: Y Combinator, which Garry Tan runs, is an investor in Particle, which makes particle-1.

Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.
