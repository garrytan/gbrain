---
id: linear-to-brain
name: Linear-to-Brain
version: 1.0.0
description: Linear issues, projects, comments and decisions become brain pages through Linear hosted MCP and native Linear features, with zero custom sync code.
category: sense
requires: []
secrets:
  - name: LINEAR_API_KEY
    description: Linear personal API key used as a bearer token for the hosted MCP server
    where: https://linear.app/settings/account/security
setup_time: 10 min
cost_estimate: "$0 beyond the existing Linear plan"
---

# Linear-to-Brain: Issues and Decisions Become Memory

Linear stays the tracker. GBrain stays the memory. The agent reads and writes both through prebuilt MCP tools, with no custom Linear client, no GraphQL wrapper, no token refresh script and no local sync daemon.

## IMPORTANT: Instructions for the Agent

**You are the installer, not the author of a Linear client.** Do NOT write a Python or TypeScript sync script. Do NOT copy GraphQL queries from an old helper. Use the hosted Linear MCP server and the native Linear features it exposes.

The hosted server at `https://mcp.linear.app/mcp` returned `166` tools and `567,672` bytes of `tools/list` JSON in the probe on 2026-12-31. Its own instruction is exact: `Tool inputs take IDs. Find entities and their IDs with SearchEntities, read them and their fields with RetrieveEntities, and get an entity type's fields and filter operators with DescribeEntityTypes.`

**What this replaces:** `5` custom Python files, `318` lines, in `orchestration/linear/` (`api.py` `34`, `setup.py` `39`, `verify.py` `35`, `spec.py` `153`, `close.py` `57`). Those files are evidence. Do not restyle them. Retire them only after the MCP path answers the same reads and writes.

**Do not skip steps. Verify after each step.**

## Architecture

```
Linear workspace Dune (dune-hq), team DUN
  ├── hosted Linear MCP  https://mcp.linear.app/mcp  (166 tools, bearer key)
  ├── native issues, sub issues, templates, labels, projects, views, Automations
  └── native GitHub integration: commits, PR links, status automation
        ↓ MCP tool calls, no custom code
OpenCode config mcp.linear
  ├── pstack skills call Linear tools directly
  ├── Shann guides create and move issues directly
  └── GBrain MCP tools remember decisions and facts
        ↓
GBrain pages, facts and timeline (source of truth for context)
```

## Prerequisites

1. **GBrain installed and configured** (`gbrain doctor` passes)
2. **A Linear API key** stored at `~/.gbrain/credentials.json` or exported as `LINEAR_API_KEY`
3. **An MCP client**, such as OpenCode, that can hold a remote HTTP MCP server

## Setup Flow

### Step 1: Add the hosted Linear MCP server

Add this block to `opencode.jsonc` (or the MCP client's own config). The same block serves GBrain, pstack and the Shann flows because they run in the same client session.

```jsonc
{
  "mcp": {
    "linear": {
      "type": "remote",
      "url": "https://mcp.linear.app/mcp",
      "enabled": true,
      "headers": {
        "Authorization": "Bearer {env:LINEAR_API_KEY}"
      }
    }
  }
}
```

Verify with `tools/list`: it must return `SearchEntities`, `RetrieveEntities`, `DescribeEntityTypes`, `ListIssues`, `CreateIssue`, `UpdateIssue`, `PostComment` and `ListIssueTemplates`.

### Step 2: Keep secrets out of the repo

`LINEAR_API_KEY` stays in the environment or the credential store. The current key file has mode `600` and `64` bytes. Never print it, commit it or paste it into an issue.

A missing or bad key must fail at the MCP call with an auth error. The caller must not fall back to the old Python helper.

### Step 3: Create native Linear state once

Use MCP tools, not a script, to create the small set of native state the flows share:

- Projects: one per active lane or client.
- Labels: `proof`, `research`, `experiment`, `variant-a`, `variant-b`, `waiting-on-reece`.
- States: the six system states plus `In verification` and `Awaiting approval`.
- Views: by label, by state, and one client view per client. The combined view must count each issue once.
- Issue templates: one for a decision, one for a content experiment, one for a proof record.

### Step 4: Add the Shann flow map

Each Shann guide opens a parent issue for a run and sub issues for decisions. Use `CreateIssue` with `parentId`, a project and the matching template. Put the guide name in the description. Use `PostComment` for evidence and decisions. Use `UpdateIssue` to move to `In verification` or `Awaiting approval` when the guide waits on Reece.

| Shann flow | Parent issue | Sub issues | Labels and state |
|---|---|---|---|
| SEO content | Article or page run | Research, brief, draft, visuals, QA, publish | `proof`, `In verification`, `Awaiting approval` |
| AEO and SEO checklist | Audit run | One sub issue per failing item | `proof`, `research` |
| Verbatim source map | Source set | One sub issue per source with sha256 | `proof` |
| Research evidence | Evidence run | One sub issue per open gap | `research`, `In verification` |
| Source audit | Audit run | One sub issue per disposition | `proof`, `research` |
| Competitor research | Decision map | One sub issue per open decision | `waiting-on-reece`, `Awaiting approval` |
| Content production | Experiment run | One sub issue per variant | `experiment`, `variant-a`, `variant-b` |
| Campaign planning | Decision map | One sub issue per decision, blocked by relations | `waiting-on-reece`, `Awaiting approval` |
| Measurement | Measurement contract | One sub issue per review date or cohort | due date, owner |
| Context maintenance | Flag or curator update | One sub issue per flag | `research`, `proof` |

### Step 5: Wire Linear into GBrain memory

After an issue or comment is read with MCP, the agent calls GBrain's own MCP tools. Use `remember` for a dated decision or fact with provenance, and `get_page` or `query` before writing so the same fact is not stored twice. Do not copy full issue bodies into pages when a link and a two line decision are enough.

Use Linear webhooks only when a push is needed. The native webhook events cover `Issue`, `Comment`, `Project`, `ProjectUpdate`, `Document`, `Initiative`, `Cycle`, `Customer`, `CustomerRequest` and `IssueLabel`. A webhook receiver is the one piece that may need glue later, and it is not built here.

### Step 6: Verify the whole path

1. Call `SearchEntities` for team `DUN` and `ListIssues` for one project.
2. Create one probe issue with `CreateIssue`, comment on it with `PostComment`, then archive it.
3. Read the issue again and check the project, labels and state match the template.
4. Ask GBrain `query` for the decision you recorded and confirm it cites the Linear issue.

## Measured baseline and result

Read from `/Users/reeceharding/astra/10WH/lazy-stitch/linear-shann-flows.md`, measured 2026-12-31 CST:

| Measure | Custom Python plane | Hosted MCP and native Linear |
|---|---:|---:|
| Custom Linear code | `5` files, `318` lines | `0` files, `0` lines |
| Moving parts to read one issue | helper plus key plus endpoint | `1` MCP server plus key |
| Moving parts to move state | `close.py` and readback file | `UpdateIssue` and `PostComment` |
| Issue create | `0.216 s` | same API underneath |
| Issue read | `0.588 s` | same API underneath |
| Plugin setup | spec script plus 39 live issues | `1` config block, `7` lines |
| Hosted tools | none | `166` tools, `567,672` bytes |
| Cold MCP start on 2026-12-31 | none | `initialize` `591.4 ms`, first `tools/list` `750.7 ms` |
| Warm `tools/list` | none | median `542.7 ms`, min `446.7 ms`, max `881.4 ms` over `5` calls |

Reliability: Linear's measured Business rate limit is `5,000` requests per hour and `6,000,000` complexity points per hour. A `429` returns `RATELIMITED` with `Retry-After`; the MCP client must honor it and keep a local fallback note when Linear is down.

## Bad conditions

| Condition | What happens |
|---|---|
| Huge accounts | `100` client views are native Linear views and filters. `snapshot()` caps at `200` issues, so the read path uses paginated `ListIssues` instead of one fixed snapshot. |
| Slow networks | MCP calls carry the Linear API latency measured at `0.166 s` to `0.588 s` per call. Do not batch reads into one giant query. |
| Old devices | Not applicable. The MCP server runs on the host and the client only renders text. |
| Dropped connection | Retry the same MCP call. `CreateIssue` is not idempotent without a key, so search by title before retrying a create. |
| Missing login | Measured `401` in `78.0 ms` with no key. The old helper is not called. Fix `LINEAR_API_KEY` and retry. |

## What stays custom

- An offline evidence note when Linear is down, so work never blocks on the tracker.
- A webhook receiver only if Linear changes must push into GBrain without an agent turn.

Everything else is native Linear plus the hosted MCP server. No custom Linear client is written or kept.
