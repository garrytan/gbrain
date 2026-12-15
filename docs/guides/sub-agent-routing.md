# Sub-Agent Model Routing

> **Deprecation notice:** `gbrain agent run` and the built-in public AI subagent runner are deprecated (removal no earlier than 30 calendar days after Stage 1 reaches `stable`; see [subagent-migration.md](subagent-migration.md)). `models.tier.subagent` remains active for internal Dream, SkillOpt, and book-mirror calls.

## Goal

Route sub-agents to the cheapest model that can do the job, saving large
multiples on cost without sacrificing quality.

## What the User Gets

Without this: every sub-agent runs on your most expensive model. Consented
entity detection runs at top-tier rates; research tasks cost
several dollars each.

With this: entity detection runs on a cheap fast model, research execution
runs on a budget model, and only planning/synthesis touch the expensive
model. Total cost drops 70-80%.

(Illustrative input-token anchors from gbrain's canonical pricing table,
`src/core/model-pricing.ts`: Opus-class $5/MTok, Sonnet-class $3/MTok,
Haiku-class $1/MTok. Budget providers run well under $1/MTok. Prices
drift — the pricing table is the source of truth, not this doc.)

## Implementation

### GBrain's native mechanism: model tiers

Before hardcoding vendors, use gbrain's tier routing. Every gbrain
subagent/LLM call resolves through a named tier
(`utility` / `reasoning` / `deep` / `subagent`), and you point each tier
at whatever model you want once:

```bash
gbrain config set models.tier.subagent anthropic:claude-haiku-4-5
gbrain config set models.tier.deep anthropic:claude-opus-4-7
```

Per-call override: `gbrain agent run --model <provider:model>`. The
conventions file `skills/conventions/model-routing.md` is the canonical
routing policy; this guide is the cost rationale behind it.

### Routing Table

| Task Type | Recommended Model | Why |
|-----------|------------------|-----|
| Main session / complex instructions | Opus-class (default) | Best reasoning and instruction following |
| Research / synthesis / analysis | DeepSeek Flash or equivalent | about 7-17x cheaper than Anthropic Sonnet 5.5 to Opus 5.5 at peak rates, strong on exploratory work |
| Structured output / long context | Large context model (Qwen, Gemini) | 200K+ context, reliable JSON output |
| Fast lightweight sub-agents | Fast inference model (Groq) | 500 tok/s, cheap, good for quick tasks |
| Deep reasoning (use sparingly) | Reasoning model (DeepSeek-R1, o3) | Best for hard problems, expensive |
| Entity detection (signal detector) | Sonnet-class | Fast, cheap, sufficient quality for detection |

### The Signal Detector Pattern

Automatic capture is off by default. Only after the user opts in, spawn a
lightweight signal detector for inbound messages covered by that consent.
Ordinary recall and explicit requests to remember do not require this detector.
Paid enrichment and delegation require their own authority.

```
on_every_message(text):
  if not automatic_capture_opted_in or chat_only(text):
    return
  if not authorized_delegation:
    return
  // Spawn async — don't block the response
  spawn_subagent({
    task: `SIGNAL DETECTION — scan this message:
    "${text}"

    1. IDEAS FIRST: Is the user expressing an original thought?
       If yes -> create/update brain/originals/ with EXACT phrasing
    2. ENTITIES: Extract person names, company names, media titles
       For each -> check brain; enrich only with separate authorization
    3. FACTS: New info about existing entities -> update timeline
    4. CITATIONS: Every fact needs [Source: ...] attribution
    5. Sync changes to brain repo`,
    model: "sonnet-class",  // fast + cheap; haiku-class is cheaper still
    timeout: 120s
  })
```

**Why a cheaper class for detection:** Entity detection is pattern matching,
not deep reasoning. Sonnet-class runs at a fraction of Opus-class cost, and
Haiku-class at a fraction of that — both fast enough for async detection.
The main session continues on your best model while detection runs in
parallel.

### Research Pipeline Pattern

For research-heavy tasks, use a multi-model pipeline:

```
1. PLANNING (Opus):     Write research brief, identify what to look for
2. EXECUTION (DeepSeek): Sub-agent does the actual research (web, APIs, docs)
3. SYNTHESIS (Opus):     Read research output, add strategic analysis
```

**Why this works:** The planning and synthesis steps need taste and judgment
(Opus-class). The execution step is mechanical data gathering (a budget
model at a small fraction of the cost). You get top-tier output at
budget-model cost for 80% of the work.

### When to Spawn Sub-Agents

| Situation | Spawn? | Model |
|-----------|--------|-------|
| Inbound message covered by automatic-capture consent | Only after opt-in | Sonnet |
| Research request | YES | DeepSeek for execution |
| Quick lookup / fact check | YES | Fast model (Groq) |
| Complex analysis | NO -- handle in main session | Opus |
| Writing / editing | NO -- handle in main session | Opus |

### Cost Optimization

The main session runs on your best model. Everything else runs on the
cheapest model that can do the job. In practice, 60-70% of sub-agent
work is entity detection and research execution, which run at a small
fraction of the main session model's cost.

## Tricky Spots

1. **A cheap class, not Opus, for detection.** The most common mistake is
   running entity detection on Opus-class. Detection is pattern matching, not
   deep reasoning. Sonnet- or Haiku-class is several times cheaper and fast
   enough. Reserve Opus-class for the main session where reasoning quality
   matters.

2. **Don't block the main thread.** Sub-agents must run asynchronously. If the
   signal detector runs synchronously, the user waits 30-120 seconds for every
   message while entity detection completes. Spawn and forget. The user sees
   a response immediately.

3. **Cost optimization is multiplicative.** After capture opt-in, entity
   detection on covered messages can compound the per-call price across 50+
   messages/day. Routing detection from Opus-class ($5/MTok in) to
   Haiku-class ($1/MTok in) is a flat 5x cut on your highest-frequency LLM
   call — over a month, the wrong model choice for detection alone costs
   real money. (Current per-model rates: `src/core/model-pricing.ts`.)

## How to Verify

1. **After capture opt-in, check the detector's model.** Send a covered message and verify
   the sub-agent was spawned on Sonnet-class, not Opus. Check the model field
   in the sub-agent config or logs.

2. **Check cost per day.** After running for a day with sub-agent routing,
   compare total API costs against the previous day without routing. You
   should see a 50-80% reduction in total cost.

3. **Verify async execution.** Send a message and measure response time. The
   response should arrive in under 5 seconds. If it takes 30+ seconds, the
   signal detector is running synchronously and blocking the main thread.

---

*Part of the [GBrain Skillpack](../GBRAIN_SKILLPACK.md).*
