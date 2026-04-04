# MCP Server

Model Context Protocol (MCP) gives AI assistants direct access to Garry's List tools. Instead of shelling out to `bin/gl`, Claude Code (or Claude Desktop, ChatGPT) calls tools like `find_post`, `query_database`, `workshop_image` directly over a standardized protocol. Zero boot time. Same tools. Works across clients.

## 1. How MCP Works

MCP is a JSON-RPC 2.0 protocol between an AI client and a tool server. The server exposes tools (functions with typed input schemas) and prompts (workflow templates). The client discovers them, calls them, and gets structured results back.

```
  AI Client (Claude Code, Claude Desktop, ChatGPT)
       │
       │  JSON-RPC 2.0
       │
  ┌────▼────────────────────────────────────────────┐
  │  MCP Server (/api/mcp)                          │
  │                                                  │
  │  ┌──────────┐  ┌───────────┐  ┌──────────────┐ │
  │  │ ChatTools │  │ PostWriter │  │   Prompts    │ │
  │  │ (45)      │  │ Tools (13) │  │   (4)        │ │
  │  └─────┬─────┘  └─────┬─────┘  └──────────────┘ │
  │        └──────┬────────┘                         │
  │        ┌──────▼──────┐                           │
  │        │ McpTool     │                           │
  │        │ Adapter     │                           │
  │        └──────┬──────┘                           │
  │        ┌──────▼──────┐                           │
  │        │ MCP::Server │  (mcp-rb gem)             │
  │        └─────────────┘                           │
  └──────────────────────────────────────────────────┘
```

**Transport:** Streamable HTTP at `/api/mcp`. POST for tool calls, GET for SSE streams, DELETE for session cleanup.

**Key files:**

| File | What it does |
|------|-------------|
| `app/controllers/api/mcp_controller.rb` | HTTP endpoint, auth, rate limiting |
| `lib/gl/mcp_server_factory.rb` | Builds singleton server with tools + prompts |
| `lib/gl/mcp_tool_adapter.rb` | Adapts ChatTools/PostWriterTools to MCP format |
| `lib/gl/mcp_prompt_definitions.rb` | Workflow prompts (writer-chat, journo-audit, etc.) |
| `lib/gl/mcp_proxy.rb` | stdio-to-HTTP bridge for Claude Code |

## 2. Getting Started (Claude Code / Conductor)

### It just works

`.mcp.json` is checked into the repo. It uses a stdio proxy that auto-detects your environment:

```json
{
  "mcpServers": {
    "garryslist": {
      "command": "bin/gl",
      "args": ["mcp", "proxy"]
    }
  }
}
```

**Requirements:**
1. Rails server running (`bin/rails s` or Conductor)
2. API key: `bin/gl login dev` (one-time, saves to `~/.garryslist/credentials/dev.key`)

The proxy auto-discovers your local port:
- `CONDUCTOR_PORT` env var (set by Conductor)
- `PORT` from `.env` file
- Falls back to `3000`

**Verify it works:** After starting a new Claude Code session, you should see `mcp__garryslist__*` tools available. Try:

```
Call mcp__garryslist__admin_stats with {"category": "overview"}
```

If you get stats back, MCP is working.

**Next step:** See [docs/human/WRITER_CHAT_AND_WORKSHOP.md](../human/WRITER_CHAT_AND_WORKSHOP.md) for how to use `/writer-chat` and `/writer-workshop` to edit posts.

### Troubleshooting

| Symptom | Fix |
|---------|-----|
| No `mcp__garryslist__*` tools | Restart Claude Code (it reads .mcp.json on startup) |
| "Connection refused" | Start Rails: `bin/rails s` |
| Tools exist but return errors | Check Rails console for errors |
| Wrong port | Set `CONDUCTOR_PORT` env var or check `.env` |

## 3. Environments: Dev, Staging, Production

The MCP proxy has its own target setting, separate from `gl_env` (which controls `bin/gl` CLI). This lets you run CLI commands against production while MCP talks to your local dev server.

### Viewing current target

```bash
bin/gl mcp target
# → Current MCP target: dev
```

### Switching targets

```bash
bin/gl mcp target staging   # → garryslist.dev
bin/gl mcp target prod      # → garryslist.org
bin/gl mcp target dev       # → localhost (default)
```

After switching, restart Claude Code to reconnect.

### Verifying each environment

**Dev:**
```bash
bin/gl mcp target dev
# Restart Claude Code, then:
# Call mcp__garryslist__admin_stats with {"category": "overview"}
# Should return local data
```

**Staging:**
```bash
bin/gl login staging              # One-time: saves API key
bin/gl mcp target staging
# Restart Claude Code, then:
# Call mcp__garryslist__admin_stats with {"category": "overview"}
# Should return staging data
```

**Production:**
```bash
bin/gl login prod                 # One-time: saves API key
bin/gl mcp target prod
# Restart Claude Code, then:
# Call mcp__garryslist__admin_stats with {"category": "overview"}
# Should return production data
```

### How port detection works (dev mode)

```
CONDUCTOR_PORT env var set?
  ├── YES → use it (Conductor workspace)
  └── NO
       PORT in .env file?
         ├── YES → use it
         └── NO → use 3000
```

## 4. Authentication

### All environments use Bearer token auth

API keys are stored per-environment. The MCP controller requires admin auth for all requests.

**Setup (one-time per environment):**

```bash
bin/gl login dev      # Auto-retrieves from local server
bin/gl login staging  # Auto-retrieves via fly ssh
bin/gl login prod     # Auto-retrieves via fly ssh
```

Keys are saved in `~/.garryslist/credentials/{dev,staging,prod}.key`.

**Priority order:**
1. `GL_API_KEY` env var (overrides everything)
2. Saved key file (`~/.garryslist/credentials/{env}.key`)

### OAuth (for Claude Desktop and ChatGPT)

Direct HTTP clients (not going through the proxy) use OAuth 2.1 with PKCE:

| Setting | Value |
|---------|-------|
| Auth URL | `{base_url}/oauth/authorize` |
| Token URL | `{base_url}/oauth/token` |
| Client IDs | `claude-code`, `claude-desktop`, `chatgpt` |
| Grant type | Authorization code with PKCE |
| Token lifetime | 30 days (refreshable) |

The first connection opens a browser window where you log in as an admin. The token is stored by the client.

### Rate limiting

120 requests/minute per IP. You'll never hit this in normal use.

## 5. Configuration Reference

### Files

| File | Location | Purpose |
|------|----------|---------|
| `.mcp.json` | Repo root (checked in) | Claude Code MCP server config |
| `~/.gstack/config.yaml` | User home | `mcp_target` setting (dev/staging/prod) |
| `~/.garryslist/credentials/*.key` | User home | Saved API keys per environment |

### Config keys in `~/.gstack/config.yaml`

| Key | Values | Default | Purpose |
|-----|--------|---------|---------|
| `mcp_target` | `dev`, `staging`, `prod` | `dev` | Where MCP proxy connects |
| `gl_env` | `dev`, `staging`, `prod` | `prod` | Where `bin/gl` CLI connects (separate) |

### Environment variables

| Variable | Purpose |
|----------|---------|
| `CONDUCTOR_PORT` | Override dev port (set by Conductor) |
| `GL_API_KEY` | Override API key for staging/prod |
| `PORT` | Fallback port (read from `.env`) |

### CLI commands

```bash
bin/gl mcp target              # Show current MCP target
bin/gl mcp target <env>        # Set MCP target (dev/staging/prod)
bin/gl mcp proxy               # Run stdio proxy (called by .mcp.json)
bin/gl mcp setup claude-code   # Generate .mcp.json with OAuth (direct HTTP)
bin/gl mcp setup claude-desktop # Print OAuth config for Claude Desktop
bin/gl mcp setup chatgpt       # Print OAuth config for ChatGPT
```

## 6. Building Skills with MCP Tools

Skills are markdown files (`.claude/skills/<name>/SKILL.md`) that teach Claude Code how to use MCP tools for specific workflows. They're the "fat client" layer that turns raw tool calls into guided, interactive experiences.

### Anatomy of a skill

```markdown
# /skill-name -- One-line description

Paragraph explaining what this skill does and when to use it.

## MCP Health Check (run first)

Verify MCP server is reachable by calling `mcp__garryslist__admin_stats`
with `{"category": "overview"}`.
If it fails: "MCP server not reachable. Start Rails: bin/rails s"

## Workflow

### Phase 1: DO SOMETHING
Call `mcp__garryslist__some_tool` with `{"param": "value"}`.

### Phase 2: DO SOMETHING ELSE
...
```

### Calling MCP tools from skills

In skill markdown, reference tools by their full MCP name. Claude Code resolves these automatically because `.mcp.json` registers the `garryslist` server.

```markdown
Call `mcp__garryslist__find_post` with `{"query": "housing bill"}`.
```

The tool name format is `mcp__{server}__{tool}` where:
- `server` = `garryslist` (from `.mcp.json`)
- `tool` = the tool name (e.g., `find_post`, `query_database`)

### Available tools (58 total)

**Search & Knowledge:**
- `search_knowledge` -- RAG search on knowledge base
- `search_web` -- Web search
- `search_articles` -- Search ingested articles
- `search_garry_takes` -- Search Garry's tweets/positions
- `corpus_search` -- Search for journalist articles

**Posts & Content:**
- `find_post` -- Find post by ID, URL, slug, or title
- `view_draft` -- Read post content (title, subtitle, TLDR, body)
- `view_outline` -- Post structure, sections, themes
- `view_research` -- Research briefing, key facts, sources
- `compare_versions` -- Version history and diffs
- `create_edit_plan` -- Submit structured edit plan
- `execute_edit_plan` -- Run approved edit plan (async)

**Fact-Checking:**
- `run_fact_check` -- Start async fact-check (returns job_id)
- `review_fact_check_item` -- Walk through issues (next/accept/ignore)

**Images:**
- `workshop_image` -- Generate concepts and images
- `review_image_options` -- Show/select/refine images

**Data & Admin:**
- `query_database` -- Read-only SQL (SELECT only, 100-row cap)
- `read_model_schema` -- Model columns, associations, statuses
- `admin_stats` -- Platform metrics (members, content, engagement)
- `lookup_user` -- User lookup by email, name, or ID
- `export_csv` -- Export query to CSV

**Voice & Context:**
- `set_voice_context` -- View/change writing voice and context

**Jobs:**
- `get_job_status` -- Poll async job status (queued/running/completed/failed)

### Async job pattern

Some tools trigger background jobs that take 1-5 minutes. They return a `job_id` for polling.

```markdown
1. Call `mcp__garryslist__run_fact_check` with `{"post_id": 42}`
   -- Returns `{"job_id": "abc-123"}`

2. Poll `mcp__garryslist__get_job_status` with `{"job_id": "abc-123"}` every 5 seconds:
   -- "queued" → waiting
   -- "running" → in progress
   -- "completed" → done, proceed
   -- "failed" → show error

3. After completion, continue with next step.
```

**Tools that return jobs:**
- `run_fact_check` (1-2 min)
- `workshop_image` with `action: "generate_images"` (~60s)
- `execute_edit_plan` (1-5 min)

### Interactive feedback with AskUserQuestion

Use `mcp__conductor__AskUserQuestion` to prompt the user for decisions:

```markdown
Present the edit plan to the user. Use AskUserQuestion:

"Here's the edit plan for 'Housing Bill Analysis':
- Revise intro paragraph (add new data from city report)
- Update sources section
- Regenerate TLDR

Ready to execute?"

Options:
- A) Execute the plan
- B) Modify the plan
- C) Cancel
```

### Visual feedback with GStack browser ($B)

Skills can pop pages in a headed browser for visual verification.

**Setup (at top of skill):**
```markdown
Detect GStack browser:
\`\`\`bash
_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
B="$_ROOT/.claude/skills/gstack/browse/dist/browse"
[ -x "$B" ] && echo "BROWSE_READY" || echo "NO_BROWSE"
\`\`\`
```

**Navigate to a page:**
```markdown
Pop the article in the browser:
\`\`\`bash
$B goto http://localhost:${CONDUCTOR_PORT:-3000}/posts/SLUG
\`\`\`
```

**Take a screenshot:**
```markdown
\`\`\`bash
$B screenshot /tmp/article-preview.png
\`\`\`
```

**Get interactive element refs:**
```markdown
\`\`\`bash
$B snapshot -i    # Returns @e1 [button] "Submit", @e2 [link] "Edit", etc.
$B click @e1      # Click the Submit button
\`\`\`
```

**Key $B commands:**

| Command | Purpose |
|---------|---------|
| `$B goto <url>` | Navigate to URL |
| `$B snapshot -i` | List interactive elements with @refs |
| `$B click <@ref>` | Click element |
| `$B fill <sel> <value>` | Fill input field |
| `$B screenshot [path]` | Take screenshot |
| `$B text` | Get page text |
| `$B js <expr>` | Execute JavaScript |

### Serving custom HTML with $D serve

For richer UI (image grids, diff views, selection panels), generate HTML and serve it via GStack's bun server:

```markdown
Generate an HTML file with the image options and serve it:
\`\`\`bash
cat > /tmp/image-workshop.html << 'HTMLEOF'
<!DOCTYPE html>
<html>
<head><title>Image Workshop</title></head>
<body>
  <h1>Select Featured Image</h1>
  <div id="grid">
    <!-- Images populated dynamically -->
  </div>
  <script>
    // window.__GSTACK_SERVER_URL is injected by $D serve
    function selectImage(index) {
      fetch(window.__GSTACK_SERVER_URL + '/api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ index: index })
      });
    }
  </script>
</body>
</html>
HTMLEOF

$D serve --html /tmp/image-workshop.html --timeout 300
\`\`\`
```

**How $D serve works:**

1. Starts a local Bun HTTP server on an auto-assigned port
2. Opens the HTML in the user's default browser
3. Injects `window.__GSTACK_SERVER_URL` so client JS can call back
4. Listens for `POST /api/feedback` from the page
5. Writes feedback to `feedback.json` next to the HTML file
6. Exits after receiving feedback (or on timeout)

**Polling for feedback:**
```markdown
Poll for the user's selection:
\`\`\`bash
while [ ! -f /tmp/feedback.json ]; do sleep 2; done
cat /tmp/feedback.json
rm /tmp/feedback.json
\`\`\`
```

**Feedback JSON format:**
```json
{
  "index": 2,
  "preferred": "B",
  "ratings": { "A": 3, "B": 5 },
  "comments": { "B": "Love it" },
  "regenerated": false
}
```

**Two feedback types:**
- `feedback.json` -- User clicked Submit (final, server exits)
- `feedback-pending.json` -- User clicked Regenerate/More Like This (server stays alive, agent generates new options and calls `POST /api/reload` with new HTML)

### Edit plan reference

When building edit plans via `create_edit_plan`, use these parameters:

**Strategies:**
- `surgical_edit` -- Targeted fixes, minimal changes
- `quality_upgrade` -- Broad quality improvement
- `research_then_edit` -- Research first, then revise with new facts
- `full_regen` -- Regenerate from scratch

**Edit types:**

| Type | Purpose | Required params |
|------|---------|----------------|
| `revise` | Rewrite using editorial notes | `editorial_notes` |
| `revise_section` | Rewrite one section | `section_index` |
| `revise_full` | Full draft revision | -- |
| `enhance_outline` | Improve outline structure | -- |
| `source_audit` | Check sources for accuracy | -- |
| `revise_research` | Revise research briefing | -- |
| `generate_body` | Generate body from outline | -- |
| `synthesize_versions` | Merge best of prior versions | Must be first edit |
| `apply_fact_check` | Apply accepted corrections | -- |
| `set_featured_image` | Set featured image | `media_id` |

### Example: Complete skill structure

See `.claude/skills/writer-chat/SKILL.md` for a full example that combines:
- MCP health check
- Content status dashboard (SQL query via MCP)
- Multi-phase workflow (find, read, research, edit, verify)
- Async job polling (fact-check, image gen, edit execution)
- Visual feedback ($B goto for article preview)
- Custom HTML serving ($D serve for image grid and diff view)
- AskUserQuestion for approval gates

## 7. MCP with Claude Desktop, ChatGPT, and Web Clients

### How it differs from Claude Code

Claude Code uses the **stdio proxy** (checked-in `.mcp.json`). Claude Desktop and ChatGPT connect **directly via HTTP** with OAuth authentication.

| Feature | Claude Code | Claude Desktop | ChatGPT |
|---------|------------|---------------|---------|
| Transport | stdio (via proxy) | streamable-http | streamable-http |
| Auth | API key (auto) | OAuth (browser login) | OAuth (browser login) |
| Skills | Yes (SKILL.md files) | No | No |
| $B browser | Yes (GStack) | No | No |
| $D serve | Yes (GStack) | No | No |
| Prompts | Yes (+ skills) | Yes (MCP prompts) | Yes (MCP prompts) |
| Tools | All 58 | All 58 | All 58 |

### Setup for Claude Desktop

```bash
bin/gl mcp setup claude-desktop
```

Prints config to add in Claude Desktop settings (Settings > Developer > MCP Servers):

```
Server URL: http://localhost:3000/api/mcp
Auth URL:   http://localhost:3000/oauth/authorize
Token URL:  http://localhost:3000/oauth/token
Client ID:  claude-desktop
```

First connection opens a browser window to log in as admin. Token is stored by Claude Desktop.

### Setup for ChatGPT

```bash
bin/gl mcp setup chatgpt
```

Prints config for ChatGPT (Settings > Connected apps > Add):

```
Server URL: http://localhost:3000/api/mcp
Auth URL:   http://localhost:3000/oauth/authorize
Token URL:  http://localhost:3000/oauth/token
Client ID:  chatgpt
```

Requires ChatGPT Plus or Team. MCP support may be in beta.

### How skills work without GStack

In Claude Desktop and ChatGPT, there are no skill files (SKILL.md). Instead, workflow guidance comes from **MCP prompts** defined in `lib/gl/mcp_prompt_definitions.rb`.

When you type `/writer-chat` in Claude Desktop, it loads the writer-chat prompt which instructs the AI to follow the find-read-plan-execute-verify workflow. All the same MCP tools are available.

**What you lose without GStack:**
- No headed browser ($B) for visual article preview
- No $D serve for image selection grids or diff views
- No AskUserQuestion for structured decision points
- No file system access for feedback polling

**What still works:**
- All 58 tools (query, search, edit, fact-check, image workshop)
- MCP prompts guide the workflow
- Async job polling (get_job_status)
- Full edit plan creation and execution
- Version comparison and voice/context configuration

**Workaround for visual feedback:** In Claude Desktop/ChatGPT, the AI can provide URLs to the admin interface. You open them manually:
- Article preview: `http://localhost:3000/posts/SLUG`
- Edit page: `http://localhost:3000/admin/posts/ID/edit`
- Fact-check page: `http://localhost:3000/admin/posts/ID/fact_check`

### Remote access (staging/production)

For Claude Desktop and ChatGPT connecting to staging or production, change the base URL when setting up:

```bash
# Point setup at staging
GL_ENV=staging bin/gl mcp setup claude-desktop
# → Uses https://garryslist.dev as base URL

# Point setup at production
GL_ENV=prod bin/gl mcp setup claude-desktop
# → Uses https://garryslist.org as base URL
```

OAuth login works over HTTPS. You'll authenticate against the remote server.

## Appendix: All Tools by Category

### Search & Knowledge (6)
`search_knowledge`, `search_web`, `search_articles`, `search_garry_takes`, `news_explorer`, `news_article`

### Content & Posts (7)
`find_post`, `view_draft`, `view_outline`, `view_research`, `compare_versions`, `create_edit_plan`, `execute_edit_plan`

### Fact-Checking (2)
`run_fact_check`, `review_fact_check_item`

### Images (2)
`workshop_image`, `review_image_options`

### Voice & Context (1)
`set_voice_context`

### Data & Admin (5)
`query_database`, `read_model_schema`, `admin_stats`, `lookup_user`, `export_csv`

### User Management (6)
`set_address`, `set_name`, `set_user_district`, `update_profile`, `save_memory`, `recall_memories`

### Elections (5)
`candidate_lookup`, `election_results`, `election_discovery`, `measure_lookup`, `endorsements_lookup`

### Journalist Investigation (4)
`corpus_search`, `read_article`, `writer_profile`, `outlet_profile`

### Operations (5)
`job_inspector_tool`, `deployment_status_tool`, `cron_status_tool`, `log_reader_tool`, `session_log_tool`

### Jobs (1)
`get_job_status`

### Other (5)
`analyze_article`, `fact_check_article`, `read_document`, `application_queue_tool`, `my_ballot`
