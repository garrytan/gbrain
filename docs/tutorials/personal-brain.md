# Tutorial: Set up your personal AI agent + brain from zero

By the end of this tutorial you'll have your own AI agent running on a server you control, talking to you over Telegram, with a brain that remembers everything you tell it. About two hours end-to-end, $100 to $150 a month sustained.

> **Want the result without the two hours?** [gbrain.io](https://gbrain.io/?ref=personal-brain) is hosted GBrain: nothing to deploy, always on, and connected to ChatGPT, Claude and Cursor. Prefer a hand? Email support@gbrain.io and a person will set up your first skill with you. Read on if you want to own every piece of the stack.

This is the install I'd run if I were setting up the whole stack from scratch today. I documented it live during a setup session with a collaborator (we used Granola to capture the screen because "this is already too complicated for an archetypical person"). The tutorial is the cleaned-up version of that session.

> "This is the Apple I, we're just soldering breadboards over here."

If you only want the **brain layer** (no agent, no Telegram, just gbrain as memory for an MCP client you already use), skip to the [CLI standalone install](../INSTALL.md#2-cli-standalone) in INSTALL.md. If your daily driver is a **coding agent** (Claude Code / Codex) and you want it to bootstrap its own full agent — identity, per-turn context, schedules, a private repo as its durable body — that's `gbrain bootstrap`: see the paste blocks in the README and [docs/guides/bootstrap.md](../guides/bootstrap.md). If you want the whole agent **shared with a team**, read the [company brain tutorial](company-brain.md) instead. This tutorial is the solo, full-stack, talk-to-it-on-Telegram path.

---

## What you're building

A personal AI agent with four pieces:

- **A brain** (git repo). Your knowledge base, constantly ingesting and growing.
- **A harness** (OpenClaw). The runtime that gives the LLM tools, memory, and integrations.
- **A chat interface** (Telegram). How you talk to it.
- **Skills** (50+ installed via GBrain). Reusable capabilities the agent can invoke.

Architecture:

```
Telegram → OpenClaw (harness + agent) → GBrain (knowledge/skills) → Supabase (embeddings/search)
```

Git repo is the system of record. The whole thing is multiplayer by default: any agent that hooks into the repo works. Conflicts resolve through git.

---

## Prerequisites

| Requirement | Why |
|---|---|
| GitHub account (org or personal) | For the two repos that store the agent + brain |
| Render account | For hosting the agent runtime |
| Telegram account | For talking to your agent |
| API keys: OpenAI, Anthropic at minimum | Embeddings + the Claude model |
| About $100 to $150 a month | Render Pro + Supabase + API usage |

---

## Step 1: Create two GitHub repos

You need two repos, not one.

1. **Workspace repo.** Agent configuration, skills, memory, crons. Example name: `your-org/myagent`. Private.
2. **Brain repo.** Knowledge base, people pages, meeting notes, all the content the agent reads and writes. Example name: `your-org/myagent-brain`. Private.

```
GitHub → New Repository → your-org/myagent           (workspace)
GitHub → New Repository → your-org/myagent-brain     (brain)
```

Leave both repos empty (no README): the first push in Steps 5 and 6 comes from your server.

---

## Step 2: Generate a fine-grained Personal Access Token

GitHub → Settings → Developer Settings → Personal Access Tokens → Fine-grained tokens.

- **Name:** `myagent-token`
- **Expiration:** 1 year (or no expiration if available)
- **Repository access:** select both repos only
- **Permissions:** Read AND Write access to both repos (Contents, Metadata, Pull requests)

GitHub's fine-grained PAT UI is painful. You may need to reload the page after creating repos before they appear in the selector. This is the worst part of the whole setup. Push through.

Save this token. You'll need it in Step 5.

---

## Step 3: Create a Telegram bot

1. Open Telegram, message [@BotFather](https://t.me/BotFather)
2. Send `/newbot`
3. Name your bot (whatever you want)
4. Get the bot token
5. Save it. You'll need it in Step 5.

---

## Step 4: Deploy OpenClaw on Render

OpenClaw ships its own Render blueprint, so nothing sits between Render and the agent.

1. Open [Render's deploy page for OpenClaw](https://render.com/deploy?repo=https://github.com/openclaw/openclaw) and apply the blueprint. Render builds OpenClaw's Docker image and generates a gateway token.
2. In the service's settings, raise the **instance type** to Pro and the **disk** to 10 GB. The blueprint starts on the smallest plan with a 1 GB disk, and GBrain alone nearly fills that.
3. Under **Environment**, add `HOME` with the value `/data`. `/data` is the disk, the only folder that survives a redeploy. With `HOME` there, everything in this tutorial that lives under `~` (GBrain, its settings, your git login) survives too.

**Memory matters.** If the instance runs out of memory during install, upgrade to Render Pro. The base tier is too small for GBrain + OpenClaw together: in a test container the two used about 1.7 GB before doing any real work. My production instance runs 48 cores and 64GB RAM (about $1,500 a month) but that's overkill for a new setup. Pro tier ($85 a month) is the minimum viable.

---

## Step 5: Add provider API keys and set up the agent

Still under **Environment** in Render, add your keys:

- **`ANTHROPIC_API_KEY`.** Required for Claude (the main model the agent talks through).
- **`VOYAGE_API_KEY`.** Recommended. GBrain ships with Voyage as the default embedder + reranker (`voyage-4` + `rerank-3-lite`) — one key covers both, at about half OpenAI's embedding price.
- **`OPENAI_API_KEY`.** Required for embeddings if you use the OpenAI provider.
- **`PERPLEXITY_API_KEY`.** Optional, for web search.

You can use the same keys across multiple agents. Render redeploys when you save. Wait until the service is live again, then open **Shell** in the Render dashboard. Every command from here on runs in that shell.

### 5a. Set up OpenClaw

```bash
openclaw onboard --non-interactive --accept-risk \
  --auth-choice apiKey --anthropic-api-key "$ANTHROPIC_API_KEY" --secret-input-mode ref \
  --gateway-bind lan --skip-channels --skip-skills --skip-search --no-install-daemon
openclaw agent --agent main --message "Reply with the word ready."
```

`--gateway-bind lan` is not optional here. Without it OpenClaw listens only inside its own container, Render's health check can't reach it, and the next deploy fails. `--secret-input-mode ref` keeps the key in Render and out of OpenClaw's config file.

If the second command says no model is configured, wait ten seconds and run it again: the running agent is still picking up the new settings.

### 5b. Connect Telegram

```bash
openclaw channels add --channel telegram --token <bot-token-from-step-3>
openclaw channels status --probe
```

Now send your bot any message in Telegram. It answers with a pairing code, because only people you approve may talk to it:

```bash
openclaw pairing list telegram
openclaw pairing approve telegram <CODE>
```

### 5c. Push the workspace to GitHub

OpenClaw keeps the agent's instructions, skills, and memory in `~/workspace`, which is already a git repo. Give it your workspace repo as its remote. Git asks once for your GitHub username and for the token from Step 2 (paste it as the password), then remembers it for both repos:

<!-- gbrain-allow-shared-tree-git-begin: first push of the agent workspace, not a brain checkout -->
```bash
git config --global user.name "My Agent"
git config --global user.email "you@example.com"
git config --global credential.helper store

cd ~/workspace
git add AGENTS.md SOUL.md USER.md IDENTITY.md
git commit -m "Agent workspace"
git branch -M main
git remote add origin https://github.com/your-org/myagent.git
git push -u origin main
```
<!-- gbrain-allow-shared-tree-git-end -->

---

## Step 6: Install GBrain

Install Bun, then GBrain. OpenClaw's image has no `unzip`, so this fetches Bun with `tar`:

```bash
arch=$(uname -m); [ "$arch" = x86_64 ] && arch=x64; [ "$arch" = arm64 ] && arch=aarch64
mkdir -p ~/.bun/bin
curl -fsSL "https://registry.npmjs.org/@oven/bun-linux-$arch/-/bun-linux-$arch-1.4.4.tgz" | tar -xzO package/bin/bun > ~/.bun/bin/bun && chmod +x ~/.bun/bin/bun
echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.profile && . ~/.profile
bun install -g github:garrytan/gbrain#stable && gbrain --version
```

If a later shell says `gbrain: command not found`, run `. ~/.profile` first.

### 6a. Create the brain

```bash
gbrain init --supabase
gbrain config set voyage_api_key "$VOYAGE_API_KEY"
```

`gbrain init --supabase` walks a short wizard that asks for your Supabase connection string and creates the schema. You'll get that connection string in Step 7 — read 7a, 7b and 7c first so you paste the right one (the transaction pooler, not the direct connection). If you'd rather try things locally before paying for a database, `gbrain init --pglite` gives you a zero-config embedded engine instead; you can move it to Supabase later with `gbrain migrate --to postgres` ([guide](../guides/move-to-postgres.md)). PGLite is only for a first look: one process at a time can open the brain, so only one OpenClaw conversation can use it and a second one is told it's locked. Finish 6b before 6c for the same reason, because commands in the shell can't open it either once OpenClaw has.

The second line matters because OpenClaw starts GBrain without your Render variables. Keys saved with `gbrain config set` reach it either way. For OpenAI embeddings, set `openai_api_key` instead.

### 6b. Add your brain repo

<!-- gbrain-allow-shared-tree-git-begin: first push of a brand-new brain repo nobody else writes yet -->
```bash
git clone https://github.com/your-org/myagent-brain.git ~/brain
cd ~/brain
echo "# My brain" > README.md
git add README.md && git commit -m "First page" && git push -u origin HEAD:main

gbrain sources add brain --path ~/brain
gbrain sources default brain
gbrain sync --source brain
```
<!-- gbrain-allow-shared-tree-git-end -->

The README only gives the empty repo its first commit. GBrain doesn't count it as a page, so this first sync reports 0 files.

Then let GBrain commit and push the pages the agent writes, so GitHub always has the current ones:

```bash
state=$(gbrain sources writer status brain --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["admin_state"])')
gbrain sources writer git-durability brain --enable --admin-intent writer_git_durability --expected-state "$state"
```

Skip this and pages are still saved on the server, but they never reach GitHub. A single fact about someone who has no page yet stays in the database; ask the agent to make a page and it goes to GitHub too.

### 6c. Connect GBrain to the agent

<!-- gbrain-allow-shared-tree-git-begin: the agent workspace, not a brain checkout -->
```bash
openclaw mcp add gbrain --no-probe --command "$(command -v gbrain)" --arg serve --arg --surface --arg full --env GBRAIN_HOME=$HOME
gbrain setup openclaw

cd ~/workspace
for skill in query brain-ops capture data-loss-gate resolve-before-asking; do
  gbrain skillpack scaffold $skill --workspace .
done
git add AGENTS.md skills && git commit -m "Add GBrain" && git push
```
<!-- gbrain-allow-shared-tree-git-end -->

The first line gives the agent GBrain's tools, and `gbrain setup openclaw` tells it to look in the brain before it answers. The loop copies the five brain-first skills into your agent workspace as first-class files you can edit freely. OpenClaw lists every workspace skill in every prompt, so add others by name as the agent needs them (`gbrain skillpack scaffold meeting-ingestion --workspace .`), or all 50+ with `--all`.

Restart the service in the Render dashboard (**Manual Deploy → Restart service**) so OpenClaw loads both.

From this point, the agent has working memory and the core skills.

If you also install Retrieval Reflex and your workspace sits in a subdirectory
of the host checkout, follow the
[nested workspace install steps](../mcp/OPENCLAW.md#install-retrieval-reflex-when-the-workspace-is-inside-a-git-repo).

---

## Step 7: Set up Supabase (embeddings and search)

GBrain uses Supabase for vector embeddings and full-text search at scale. There are three setup gotchas I hit the hard way. Walk through them in this order.

### 7a. Create the project and turn on pgvector

1. Create a Supabase project at [supabase.com](https://supabase.com). Pick a region close to where your Render host runs.
2. In the Supabase dashboard, go to **Database → Extensions**.
3. Find `vector` (the pgvector extension) and toggle it on.

Skip this and every embed write fails with "type vector does not exist" the moment GBrain tries to create its schema. pgvector is what stores the embeddings; the schema migrations refuse to run without it. Five seconds in the UI; an hour of debugging if you forget.

### 7b. Get the TRANSACTION POOLER connection string, not the direct one

In the Supabase dashboard, click **Connect** in the top navigation bar, then **Connection String**. Supabase shows three options. They look almost identical. Use the right one.

- **Direct connection** (port 5432, host `db.YOUR-PROJECT.supabase.co`). Talks straight to the Postgres instance. IPv6-only. Will fail if your Render host doesn't have IPv6 outbound (most don't by default).
- **Transaction pooler** (port 6543, host `aws-0-...pooler.supabase.com`). Talks through Supabase's pooler (Supavisor) in transaction mode. Works over IPv4. Survives connection storms from parallel workers. GBrain is tuned for this one: it auto-disables prepared statements on port 6543 and routes migrations, DDL, and worker locks to a separate direct connection (see 7c).
- **Session pooler** (port 5432, host `aws-0-...pooler.supabase.com`). Also works over IPv4, with full session features. You don't need it as your main URL, but it's the free way to fix the IPv4 gotcha in 7c.

You want the **Transaction pooler** string. Format looks like:

```
postgresql://postgres.YOUR-PROJECT:YOUR-PASSWORD@aws-0-us-west-1.pooler.supabase.com:6543/postgres?sslmode=require
```

You can omit `?sslmode=require` or use `?sslmode=verify-full`. For Supabase hosts, gbrain defaults to `sslmode=verify-full` over TLS 1.3 using system CAs plus the bundled Supabase Root 2021 CA (explicit `?sslmode=require` encrypts without verifying the server certificate and triggers a `gbrain doctor --only postgres_tls` warning). To supply a custom CA bundle, pass `sslrootcert=/path/to/ca.pem` or set `NODE_EXTRA_CA_CERTS` in `~/.gbrain/env` ([details](../ENGINES.md#tls-and-authentication-for-postgres-connections)).

Configure it via:

```bash
gbrain config set database_url "postgresql://postgres.YOUR-PROJECT:YOUR-PASSWORD@aws-0-us-west-1.pooler.supabase.com:6543/postgres?sslmode=require"
```

This writes `~/.gbrain/config.json` (file-plane routed) and infers
`engine: postgres` — it works even when the database is unreachable, so you can
also use it later to point an existing brain at a new URL.

### 7c. Fix the IPv4 gotcha for migrations, DDL, and worker locks

The transaction pooler (7b) carries your normal reads and writes over IPv4. But GBrain runs schema migrations, DDL, and background-worker locks on a *direct* connection, which it derives from your pooler URL by swapping the host to `db.YOUR-PROJECT.supabase.co:5432`. That direct host is **IPv6-only**. On an IPv4-only host (most Render plans), reads work but migrations hang and worker locks orphan, often silently.

Two ways to fix it. The free one first:

**Free: point GBrain's direct connection at the Session pooler.** The session pooler is the same Supavisor host on port 5432, and it's IPv4. Copy the **Session pooler** string from the same **Connect → Connection String** panel and set it as the direct-connection override:

```bash
mkdir -p ~/.gbrain
echo 'GBRAIN_DIRECT_DATABASE_URL=postgresql://postgres.YOUR-PROJECT:YOUR-PASSWORD@aws-0-us-west-1.pooler.supabase.com:5432/postgres?sslmode=require' >> ~/.gbrain/.env
chmod 600 ~/.gbrain/.env
```

Put it in that file, not in an `export`: the copy of GBrain that OpenClaw starts reads the file, but doesn't see variables from your shell.

Now both pools — reads on the transaction pooler (6543), DDL and locks on the session pooler (5432) — run over IPv4 at zero extra cost.

**Paid: buy Supabase's IPv4 add-on.** About $4 a month, Pro tier or higher. It makes the direct `db.*.supabase.co` host reachable over IPv4, so the derived direct connection just works with no extra config. In the Supabase dashboard, **Project Settings → Add-ons → IPv4 address**. Toggle on, wait a minute, retry.

Either fixes it. If `gbrain doctor` still shows connection failures that mention "network unreachable" or hangs forever on connect, you haven't done one of these yet.

### 7d. Verify the connection

```bash
gbrain doctor
```

Green checks on schema, connectivity, pgvector extension, embedding provider. If any of those are yellow, the message will tell you which gotcha you hit (and which of 7a / 7b / 7c to revisit).

### Operating note

Supabase is usually the scaling bottleneck, not CPU or LLM calls. If you're doing heavy ingestion (emails, calendar, Slack streaming in), upgrade from small to large DB instance early. Don't wait for the small instance to choke; the symptoms (silent failed inserts, sync timeouts, embedding backfill stalls) all look like different bugs but are the same bug.

---

## Step 8: Verify and chat

1. Open Telegram
2. Message your bot
3. It should respond using OpenClaw + GBrain

Send a test message. If it responds with context-awareness and can search the brain, you're live.

---

## Architecture notes

### Git as system of record

The brain repo IS the brain. Any agent that can read and write to the git repo can participate. This makes the architecture inherently multiplayer: multiple agents can share a brain, work on different parts, and resolve conflicts through git. Git holds the pages, not everything: back up the database as well ([what lives only there](../guides/where-your-memory-lives.md#only-in-the-database)).

### Thin client vs fat client

- **Fat client** (my production setup). OpenClaw + GBrain + 200 crons + email processing + Slack + calendar. About $1,500 a month. Processes everything in real time.
- **Thin client** (what this tutorial builds). OpenClaw + GBrain + Telegram. About $85 a month. Chat-driven, on-demand.

The goal for GBrain is to make the thin client as awesome as the fat client. Most users will start thin and grow.

### MCP server

GBrain exposes a Model Context Protocol server that enables inter-agent communication and integration with external systems. This is how you add read and write access to your product's API, databases, or other services.

### Brain sharing

Brains share through git. My main agent can populate another agent's brain by pushing content to its repo. The MCP layer enables cross-agent brain queries. Just push to the git repo and the other agent picks it up on next sync.

---

## What this costs

| Component | Monthly cost |
|-----------|-------------|
| Render Pro (minimum viable) | about $85 |
| Supabase (small) | free to $25 |
| OpenAI API (embeddings) | $5 to $20 (about half that on the default Voyage stack) |
| Anthropic API (Claude) | $50 to $500 (usage dependent) |
| **Total minimum** | **about $100 to $150 a month** |

My production setup is about $10,000 a month, but that's 10 instances, 200 crons, processing email and Slack and calendar in real time, running sub-agents. Not what you need on day one.

> "Next year it's not going to cost $10,000 a month. It'll cost $1,000 a month. And then the year after that, it'll be $100 a month, and then everyone will have it."

---

## Common issues

1. **Render runs out of memory during install.** Upgrade to Pro tier.
2. **GitHub PAT can't see the repos.** Reload the page after creating repos. Make sure the fine-grained token has the correct repo selection.
3. **Telegram bot doesn't respond.** Run `openclaw channels status --probe` in the Render shell; it says when Telegram rejects the token. Then check `openclaw pairing list telegram` for a request you haven't approved, and make sure the Render instance is actually running.
4. **Supabase bottleneck on heavy ingestion.** Upgrade the DB instance size before the small one chokes.
5. **Hosted-instance provisioning fails.** If you're using a hosted brain instance instead of self-hosting, it may need the Pro tier. Check the instance type in the Render dashboard.

---

## What you built

You now have a personal AI agent running on Render, talking to you on Telegram, with a brain that ingests and remembers everything you tell it. Every conversation gets indexed, every new entity (person, company, deal, concept) gets its own page, the overnight enrichment daemon dedupes and consolidates while you sleep. You wake up with a smarter agent than the one you went to bed with.

Where to go next:

- **Wire ingestion** from external systems. Email, calendar, voice calls, tweets, Slack. The skills are already installed; you just configure the credentials. See [`docs/integrations/`](../integrations/) for per-source recipes.
- **Connect your existing AI client** (Claude Code, Cursor, Claude Desktop) to the same brain. See [`docs/mcp/`](../mcp/) for per-client setup.
- **Set up the dream cycle** properly. The autopilot daemon runs overnight enrichment by default but you can tune what it does. See [`docs/architecture/`](../architecture/) for the full cycle reference.
- **Add a teammate to your brain**, or stand the whole thing up as a company brain. See the [company brain tutorial](company-brain.md) for the multi-user walkthrough.

Questions, gotchas, or wins worth sharing? Open an issue at [github.com/garrytan/gbrain](https://github.com/garrytan/gbrain/issues).
