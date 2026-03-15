# Post Generation 2.0: The Agentic Writer

> "The tier system puts workflow decisions on humans who shouldn't have to make them."

## Vision

Replace the rigid tier dropdown (quick/lfg/mega/revise) with a conversational writing partner — an Opus extended thinking agent that receives editorial feedback, plans its approach, picks the right tools, executes, and shows its work. The admin talks to the writer like they'd talk to a senior editor. The writer decides whether to surgically edit one sentence, re-research a section, or rewrite from scratch.

```
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│  Admin:  "The lede is weak and the Bender section feels     │
│           too personal. Also clarify where 'lump of         │
│           cognition fallacy' came from."                    │
│                                                             │
│  Agent:  "I see 3 edits. Here's my plan:                    │
│           1. Sharpen the lede — explicitly list Bender's    │
│              three items (fraud, plagiarism, offloading)    │
│           2. Soften section 2 — shift from personal to     │
│              institutional critique                         │
│           3. Search for Andy Masley attribution             │
│                                                             │
│           Starting now."                                    │
│                                                             │
│  [Agent executes: search_web → revise_section ×2 →         │
│   shows diff for each change]                               │
│                                                             │
│  Agent:  "Done. 3 changes applied:                          │
│           • Lede now opens with the three bullets           │
│           • Section 2 shifted to 'this mindset is common    │
│             in institutions' framing                        │
│           • Added: 'coined by engineer Andy Masley in       │
│             internal discussions at Y Combinator'           │
│           Want to adjust anything?"                         │
│                                                             │
│  Admin:  "Make the pull-quote punchier"                     │
│                                                             │
│  Agent:  [revises one line, shows before/after]             │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

## Architecture

### System Diagram

```
                    ┌─────────────────────────────────┐
                    │          Admin UI                │
                    │  ┌────────────┐ ┌─────────────┐ │
                    │  │ Tier       │ │ Writer Chat │ │
                    │  │ Dropdown   │ │ (2.0)       │ │
                    │  │ (1.0/1.5)  │ │             │ │
                    │  └─────┬──────┘ └──────┬──────┘ │
                    └────────┼───────────────┼────────┘
                             │               │
                    ┌────────▼───────┐ ┌─────▼──────────────────┐
                    │PostRegen       │ │PostWriterAgentService   │
                    │Job             │ │  ┌──────────────────┐  │
                    │ ├ Quick        │ │  │ToolCallingLoop   │  │
                    │ ├ LFG          │ │  │ (multi-turn)     │  │
                    │ ├ Revise (1.5) │ │  │                  │  │
                    │ └ MEGA         │ │  │ Opus 4.6 +       │  │
                    └────────────────┘ │  │ max_thinking     │  │
                                       │  └────────┬─────────┘  │
                                       │           │            │
                                       │  ┌────────▼─────────┐  │
                                       │  │ Post Writer Tools │  │
                                       │  │                   │  │
                                       │  │ ┌───────────────┐ │  │
                                       │  │ │view_draft     │ │  │
                                       │  │ │view_outline   │ │  │
                                       │  │ │view_research  │ │  │
                                       │  │ │search_web     │ │  │
                                       │  │ │search_knowledge│ │  │
                                       │  │ │revise_section │ │  │
                                       │  │ │revise_full    │ │  │
                                       │  │ │enhance_outline│ │  │
                                       │  │ │regenerate_post│ │  │
                                       │  │ │compare_versions│ │  │
                                       │  │ │source_audit   │ │  │
                                       │  │ │apply_changes  │ │  │
                                       │  │ └───────────────┘ │  │
                                       │  └───────────────────┘  │
                                       └─────────────────────────┘
```

### Evolution Path: 1.0 → 1.5 → 2.0

```
1.0 (Current)              1.5 (This PR)              2.0 (Next Phase)
─────────────              ──────────────              ────────────────
Human picks tier     →     Human picks tier      →    Agent picks tools
                           (incl. "revise")            from conversation

Feedback = text blob →     Prior draft = context  →    Agent reads draft,
                                                       understands feedback

Full pipeline re-    →     Outline preserved,     →    Agent uses targeted
runs from scratch          Phase 2 surgical            tools per edit need

Admin re-reads       →     Admin re-reads         →    Agent shows diff,
entire new version         targeted changes            explains changes

NO iteration         →     ONE shot revision      →    Multi-turn within
                                                       same session
```

### Key Principle: 1.5 Methods Become 2.0 Tools

```ruby
# 1.5: Method on PostReviseService
def enhance_outline(outline:, feedback:, research_context:)
  # → { enhanced_outline:, research_additions: }
end

# 2.0: Wrapped as a tool
class PostWriterTools::EnhanceOutlineTool < PostWriterTools::BaseTool
  def self.name = "enhance_outline"
  def self.description = "Refine the post outline based on editorial feedback"
  def self.input_schema
    { type: "object", properties: {
      feedback: { type: "string", description: "Editorial feedback to incorporate" },
      section_indices: { type: "array", items: { type: "integer" },
                         description: "Specific sections to enhance (empty = all)" }
    }, required: ["feedback"] }
  end

  def call(input)
    PostReviseService.new(@post).enhance_outline(
      outline: @post.outline.deep_symbolize_keys,
      feedback: input["feedback"],
      research_context: @post.research_context
    ).to_json
  end
end
```

## PostWriterAgentService — The 2.0 Core

### Service Design

```ruby
class PostWriterAgentService
  include ToolCallingLoop

  TOOL_CLASSES = [
    PostWriterTools::ViewDraftTool,
    PostWriterTools::ViewOutlineTool,
    PostWriterTools::ViewResearchTool,
    PostWriterTools::SearchWebTool,
    PostWriterTools::SearchKnowledgeTool,
    PostWriterTools::SearchGarryTakesTool,
    PostWriterTools::ReviseSectionTool,
    PostWriterTools::ReviseFullDraftTool,
    PostWriterTools::EnhanceOutlineTool,
    PostWriterTools::RegeneratePostTool,
    PostWriterTools::CompareVersionsTool,
    PostWriterTools::SourceAuditTool,
    PostWriterTools::ApplyChangesTool,     # Terminal tool
  ].freeze

  def initialize(post, user:)
    @post = post
    @user = user
    @conversation = PostWriterConversation.find_or_create_for(post)
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
  end

  # ToolCallingLoop interface
  def tool_classes = TOOL_CLASSES
  def loop_llm_client = @llm
  def loop_user = @user
  def loop_max_iterations = 15  # More room for multi-tool workflows
  def loop_thinking_config = { type: "enabled", budget_tokens: 16384 }
  def loop_output_config = { effort: "high" }

  def loop_system_prompt
    <<~PROMPT
      You are the writing partner for Garry's List, a 501(c)(4) civic engagement
      platform. You are helping edit and improve a blog post.

      ## Your Role
      You are a senior editor with deep expertise in political writing, civic
      engagement, and Garry Tan's voice. You receive editorial feedback and
      decide the best approach to address it:
      - Minor prose fixes → revise_section on specific sections
      - Structural feedback → enhance_outline then revise_full
      - Missing research → search_web or search_knowledge, then revise
      - Quality upgrade → revise_full with quality instructions
      - Major rethink → regenerate_post (full pipeline)

      ## Current Post
      Title: #{@post.title}
      Status: #{@post.generation_status}
      Word count: #{@post.structured_content&.dig("body")&.split&.length || 0}
      Article type: #{@post.outline&.dig("article_type")}
      Sections: #{@post.outline&.dig("sections")&.length || 0}
      Last generated: #{@post.generated_at}
      Has revision instructions: #{@post.user_prompt.present?}

      ## Workflow
      1. Read the editorial feedback carefully
      2. Plan your approach — state what you'll do and why
      3. Execute using the appropriate tools
      4. Show what changed (before/after for each edit)
      5. Ask if the admin wants to adjust anything
      6. When satisfied, call apply_changes to save

      ## Rules
      - ALWAYS plan before executing. State your approach first.
      - For surgical edits, prefer revise_section over revise_full
      - Explain WHY you made each change, linking to the feedback
      - Show before/after for every change
      - Never silently change things the feedback didn't mention
      - If feedback requires research, search FIRST, then revise
      - Preserve Garry's voice — direct, confident, data-driven

      #{format_voice_context}
      #{format_writing_context}
    PROMPT
  end

  def respond(user_message)
    # Add user message to conversation
    @conversation.add_message(role: "user", content: user_message)

    # Build messages from conversation history
    messages = @conversation.messages_for_context.map do |m|
      { role: m.role.to_sym, content: m.content }
    end

    # Run the tool-calling loop
    result = run_tool_loop(messages)

    # Save assistant response
    @conversation.add_message(
      role: "assistant",
      content: result[:content],
      metadata: { tool_calls: result[:tool_call_log] }
    )

    result
  end

  def respond_streaming(user_message, &block)
    # Same as respond but with SSE streaming
    @conversation.add_message(role: "user", content: user_message)
    messages = @conversation.messages_for_context.map { |m| { role: m.role.to_sym, content: m.content } }
    result = run_tool_loop(messages, stream: true, &block)
    @conversation.add_message(role: "assistant", content: result[:content], metadata: { tool_calls: result[:tool_call_log] })
    result
  end
end
```

## Tool Catalog

### Read Tools (Context Gathering)

```
┌──────────────────────────────────────────────────────────────────┐
│ TOOL                │ WHAT IT RETURNS               │ WHEN USED │
├─────────────────────┼───────────────────────────────┼───────────┤
│ view_draft          │ Current post body, title,     │ Start of  │
│                     │ subtitle, tldr, metadata      │ session   │
├─────────────────────┼───────────────────────────────┼───────────┤
│ view_outline        │ Outline sections, themes,     │ Planning  │
│                     │ sources, evidence, media      │ edits     │
├─────────────────────┼───────────────────────────────┼───────────┤
│ view_research       │ Research context, tool log,   │ Checking  │
│                     │ key facts, prior takes        │ sources   │
├─────────────────────┼───────────────────────────────┼───────────┤
│ compare_versions    │ Diff against prior versions,  │ Review    │
│                     │ side-by-side excerpts         │ history   │
└─────────────────────┴───────────────────────────────┴───────────┘
```

### Research Tools (Gap Filling)

```
┌──────────────────────────────────────────────────────────────────┐
│ TOOL                │ WHAT IT DOES                  │ WHEN USED │
├─────────────────────┼───────────────────────────────┼───────────┤
│ search_knowledge    │ RAG search across ingested    │ Finding   │
│                     │ articles, tweets, sources     │ evidence  │
├─────────────────────┼───────────────────────────────┼───────────┤
│ search_web          │ Exa web search for external   │ New facts │
│                     │ sources not in knowledge base │ needed    │
├─────────────────────┼───────────────────────────────┼───────────┤
│ search_garry_takes  │ Search Garry's prior posts,   │ Voice     │
│                     │ tweets, public statements     │ alignment │
└─────────────────────┴───────────────────────────────┴───────────┘
```

### Write Tools (Editing)

```
┌──────────────────────────────────────────────────────────────────┐
│ TOOL                │ WHAT IT DOES                  │ WHEN USED │
├─────────────────────┼───────────────────────────────┼───────────┤
│ revise_section      │ Rewrites a specific section   │ Targeted  │
│                     │ by index, preserving context. │ edits     │
│                     │ Shows before/after diff.      │           │
│                     │ Input: section_index, instr.  │           │
├─────────────────────┼───────────────────────────────┼───────────┤
│ revise_full         │ Rewrites entire draft using   │ Quality   │
│                     │ existing outline + prior      │ upgrade   │
│                     │ draft as context. Opus call.  │ or major  │
│                     │ Wraps PostReviseService.      │ feedback  │
├─────────────────────┼───────────────────────────────┼───────────┤
│ enhance_outline     │ Refines outline sections      │ Structure │
│                     │ based on feedback. Can add    │ changes   │
│                     │ evidence notes, reorder.      │           │
│                     │ Wraps PostReviseService.      │           │
├─────────────────────┼───────────────────────────────┼───────────┤
│ regenerate_post     │ Full pipeline: Phase 1 →      │ Major     │
│                     │ Phase 2 → Phase 3. Nuclear    │ rethink   │
│                     │ option. Creates version.      │           │
├─────────────────────┼───────────────────────────────┼───────────┤
│ source_audit        │ Runs SourceAuditService on    │ After     │
│                     │ current body. Patches links.  │ edits     │
└─────────────────────┴───────────────────────────────┴───────────┘
```

### Terminal Tool

```
┌──────────────────────────────────────────────────────────────────┐
│ apply_changes       │ Saves current working draft   │ When      │
│                     │ to the Post record. Creates   │ satisfied │
│                     │ PostVersion snapshot. Final.   │           │
│                     │ Agent must call this to save.  │           │
└─────────────────────┴───────────────────────────────┴───────────┘
```

## revise_section: The Key Innovation

The most frequently used tool. Instead of rewriting the entire post, it targets a single section:

```ruby
class PostWriterTools::ReviseSectionTool < PostWriterTools::BaseTool
  def self.name = "revise_section"
  def self.description = <<~DESC
    Rewrite a specific section of the post. Preserves all other sections.
    Shows before/after diff. Use for targeted edits.
  DESC

  def self.input_schema
    {
      type: "object",
      properties: {
        section_index: {
          type: "integer",
          description: "0-based index of the section to revise (from view_outline)"
        },
        instructions: {
          type: "string",
          description: "What to change about this section"
        },
        additional_context: {
          type: "string",
          description: "Optional: new research or facts to incorporate"
        }
      },
      required: ["section_index", "instructions"]
    }
  end

  def call(input)
    post = @context[:post]
    body = post.structured_content&.dig("body") || ""
    outline = post.outline&.deep_symbolize_keys

    # Parse body into sections by headers
    sections = parse_sections(body)
    target = sections[input["section_index"]]

    return "Section #{input["section_index"]} not found" unless target

    # Single Opus call: revise just this section
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
    revised = llm.chat(
      messages: [{
        role: :user,
        content: build_section_revision_prompt(
          section: target,
          instructions: input["instructions"],
          context: input["additional_context"],
          full_outline: outline,
          voice_context: voice_context_for(post)
        )
      }],
      thinking: { type: "enabled", budget_tokens: 8192 },
      max_tokens: 4096
    )

    # Replace section in body
    new_body = replace_section(body, input["section_index"], revised[:content])

    # Store working draft (not saved to DB yet — apply_changes does that)
    @context[:working_draft] ||= post.structured_content.dup
    @context[:working_draft]["body"] = new_body

    # Return diff
    <<~RESULT
      ## Section #{input["section_index"]} Revised

      ### Before:
      #{target[:content].truncate(500)}

      ### After:
      #{revised[:content].truncate(500)}

      ### What changed:
      #{input["instructions"]}

      Working draft updated. Call apply_changes when satisfied, or continue editing.
    RESULT
  end
end
```

## State Machine: Agent Session

```
                    ┌──────────┐
                    │  IDLE    │ ◄── New session or post
                    └────┬─────┘     loaded
                         │
                    ┌────▼─────┐
          ┌────────│ PLANNING  │ ◄── Agent receives feedback,
          │        │           │     states approach
          │        └────┬─────┘
          │             │
          │        ┌────▼─────┐
          │   ┌───►│ EXECUTING│ ◄── Agent calls tools
          │   │    │           │     (search, revise, etc.)
          │   │    └────┬─────┘
          │   │         │
          │   │    ┌────▼─────┐
          │   └────│ SHOWING  │ ◄── Agent shows before/after
          │        │ CHANGES  │     for each edit
          │        └────┬─────┘
          │             │
          │        ┌────▼─────┐
          │        │ AWAITING │ ◄── Agent asks: "adjust anything?"
          │        │ FEEDBACK │
          │        └────┬─────┘
          │             │
          │      ┌──────┴──────┐
          │      │             │
          │ More edits    Satisfied
          │      │             │
          │      │        ┌────▼─────┐
          └──────┘        │ APPLYING │ ◄── apply_changes tool
                          │          │     saves to DB
                          └────┬─────┘
                               │
                          ┌────▼─────┐
                          │  DONE    │ ◄── PostVersion created,
                          │          │     post updated
                          └──────────┘
```

## Frontend: Writer Chat Component

### Design

The Writer Chat is a specialized variant of ChatApp.tsx for post editing:

```
┌─────────────────────────────────────────────────────────────────┐
│ Post Editor                                     [Draft ▼] [×]  │
├─────────────────────────────┬───────────────────────────────────┤
│                             │                                   │
│  Post Preview               │  Writer Chat                      │
│  ─────────────              │  ────────────                     │
│                             │                                   │
│  [Title]                    │  🤖 I see this post has 4         │
│  [Subtitle]                 │  sections. What would you like    │
│                             │  to improve?                      │
│  [Body with section         │                                   │
│   highlights showing        │  👤 The lede is weak and the      │
│   which sections were       │  Bender section feels too         │
│   changed]                  │  personal.                        │
│                             │                                   │
│  ┌─ Changed ──────────┐    │  🤖 Plan:                         │
│  │ This section was    │    │  1. Sharpen lede with 3 bullets   │
│  │ revised. [Accept]   │    │  2. Soften section 2              │
│  │ [Revert] [Edit]     │    │                                   │
│  └─────────────────────┘    │  ⚡ revise_section(0, ...)        │
│                             │     3.2s                           │
│  [Unchanged sections        │                                   │
│   show normally]            │  ⚡ revise_section(1, ...)        │
│                             │     4.1s                           │
│                             │                                   │
│                             │  🤖 Done. 2 sections revised:     │
│                             │  • Lede: [before/after]           │
│                             │  • Section 2: [before/after]      │
│                             │                                   │
│                             │  ┌──────────────────────────────┐ │
│                             │  │ Type your feedback...    [→] │ │
│                             │  └──────────────────────────────┘ │
└─────────────────────────────┴───────────────────────────────────┘
```

### Key UI Features

1. **Split view:** Post preview on left, chat on right. Changes highlight in real-time.
2. **Section-level accept/revert:** Each changed section shows accept/revert controls, not all-or-nothing.
3. **Diff highlights:** Changed text gets a subtle highlight (green for additions, red strikethrough for removals).
4. **Tool cards:** Same as ChatApp — shows tool execution with name, duration, and result summary.
5. **Plan display:** When the agent plans its approach, show it as a numbered list with checkmarks as each step completes.
6. **Working draft vs saved:** Clear indicator showing "Working Draft (unsaved)" vs "Saved" state.

### Streaming Events (extend existing SSE)

```
writer_plan          # Agent's stated approach
section_diff         # Before/after for a specific section
                     # { section_index, before, after, instructions }
working_draft_update # Full working draft state
apply_complete       # Changes saved to DB
```

## Conversation Storage

### Option A: Reuse ChatConversation (Recommended)

Add a polymorphic `context` to ChatConversation:

```ruby
# No new table. Just add to ChatConversation:
add_column :chat_conversations, :context_type, :string  # "Post", nil
add_column :chat_conversations, :context_id, :bigint    # post_id, nil
add_index :chat_conversations, [:context_type, :context_id]
```

Benefits: reuse all existing chat infrastructure (messages, admin dashboard, analytics).

### Option B: New PostWriterSession model

```ruby
create_table :post_writer_sessions do |t|
  t.references :post, null: false
  t.references :user, null: false
  t.string :status, default: "active"  # active, completed, abandoned
  t.jsonb :working_draft               # In-progress edits not yet applied
  t.jsonb :tool_call_log               # Full tool history
  t.jsonb :metadata                    # Session stats, model, etc.
  t.timestamps
end
```

Benefits: cleaner separation, working_draft storage, session lifecycle.

**Recommendation:** Option A for MVP, Option B if sessions need working-draft persistence between browser refreshes.

## Agent Decision Tree

The agent's extended thinking should follow this decision tree when receiving feedback:

```
Feedback received
│
├─ Is it about a SPECIFIC section/paragraph?
│   │
│   YES → Is it a prose/tone change? ──────────── YES → revise_section
│   │     Is it about missing facts? ──────────── YES → search_* → revise_section
│   │     Is it about structure (move/merge)? ─── YES → enhance_outline → revise_full
│   │
│   NO → Is it about OVERALL quality?
│        │
│        YES → Is the draft fundamentally sound? ─ YES → revise_full (quality upgrade)
│        │     Is the argument wrong? ──────────── YES → enhance_outline → revise_full
│        │     Is the research lacking? ─────────── YES → regenerate_post
│        │
│        NO → Is it about RESEARCH gaps?
│             │
│             YES → search_* → revise_section(s) where gaps were
│             NO  → Ask for clarification
```

## Eval Strategy: The Quality Ladder

### Principle: 2.0 >= 1.5 >= 1.0

Every test case runs at all three levels. Quality must monotonically increase:

```
Test Case: "Emily Bender editorial feedback"
├── 1.0 (Quick + dump feedback):    garry_approval: 0.65, feedback_resp: 0.40
├── 1.5 (Revise tier):              garry_approval: 0.75, feedback_resp: 0.80
└── 2.0 (Agent session):            garry_approval: 0.85, feedback_resp: 0.95

Regression if: 2.0 < 1.5 on ANY criterion for ANY test case
```

### New Eval Criteria for 2.0

| Criterion | What it measures | Threshold |
|-----------|-----------------|-----------|
| `feedback_responsiveness` | Did each feedback bullet get addressed? | 0.8 |
| `structural_continuity` | Did section structure survive editing? | 0.8 |
| `change_precision` | Ratio of changed text to feedback scope (lower = more surgical) | 0.6 |
| `explanation_quality` | Did the agent explain what it changed and why? | 0.7 |
| `conversation_efficiency` | Edits completed per conversation turn | N/A (metric) |
| `voice_preservation` | Does edited text still sound like Garry? | 0.7 |

### Eval Runner for 2.0

```ruby
# New method in eval runner
def generate_agent_session(bundle, feedback:)
  # 1. Generate Quick baseline (cached)
  quick_post = generate_quick(bundle)

  # 2. Create agent session
  agent = PostWriterAgentService.new(quick_post, user: admin_user)

  # 3. Send feedback as first message
  result = agent.respond(feedback)

  # 4. If agent asks for clarification, auto-respond "proceed with your plan"
  if result[:content].include?("?") && result[:tool_call_log].empty?
    result = agent.respond("Proceed with your plan.")
  end

  # 5. Wait for apply_changes to be called
  max_turns = 5
  turns = 0
  until result[:tool_call_log]&.any? { |t| t[:name] == "apply_changes" } || turns >= max_turns
    result = agent.respond("Continue.")
    turns += 1
  end

  quick_post.reload
  quick_post
end
```

## Disney Method: All Possible Ideas

Everything that could exist, organized from core to aspirational.

### Tier 1: Core (Ship with 2.0 MVP)

- [x] Conversational interface for editorial feedback
- [x] Agent plans approach before executing
- [x] Section-level revision tool
- [x] Full draft revision tool
- [x] Research gap-filling with search tools
- [x] Before/after diffs for each change
- [x] apply_changes terminal tool
- [x] Working draft state (changes accumulate before saving)
- [x] Conversation history (multi-turn within session)

### Tier 2: Delight (Ship within 2 weeks of 2.0)

- [ ] **Inline diff highlights in post preview** — Green/red highlighting showing exactly what changed in the rendered post, not just raw text
- [ ] **Section-level accept/revert** — Accept the lede change but revert the closing change, without affecting other sections
- [ ] **"What changed" summary** — Auto-generated bullet list mapping each feedback item to the specific change made, with word count delta
- [ ] **Voice consistency score** — After revision, quick Sonnet call to score voice fidelity of changed sections vs unchanged. Flag drift.
- [ ] **Undo stack** — Each tool call is reversible. "Undo the last change" restores the working draft to its prior state. Stack depth = number of tool calls.
- [ ] **Agent memory across sessions** — "You usually ask to tighten closings — should I proactively do that?" Stored as editorial preferences on the User model.
- [ ] **Auto-suggest mode** — Agent reads the draft and proactively suggests improvements BEFORE being asked. "I notice the closing repeats the 'pessimists lost' idea from section 2. Want me to compress it?"
- [ ] **Cost display** — Show running cost of the agent session (input tokens + output tokens + tool calls). Admin knows what each edit costs.

### Tier 3: Advanced (Month 2+)

- [ ] **Multi-post editorial sessions** — "Apply the same voice tightening to the last 5 drafts." Agent iterates across posts in a single session.
- [ ] **A/B draft comparison** — Agent generates two versions of a section with different approaches. Admin picks which one. Like PostVersionComparator but for individual sections.
- [ ] **Editorial pattern learning** — Across all sessions, agent extracts patterns: "Garry always asks to remove exclamation points" → auto-applies to new drafts. Stored as WritingContext updates.
- [ ] **Publish readiness scoring** — Agent evaluates the draft across all judge criteria (pg_approval, berkeley_reader, etc.) and gives a "publish readiness" score. Like running evals in production.
- [ ] **Collaborative editing** — Multiple admins can be in the same writer session. Agent mediates conflicting feedback.
- [ ] **Draft to X thread** — After editing the post, agent can also revise the auto-generated X thread to match changes.
- [ ] **Version timeline** — Visual timeline showing all versions, with the agent session as a first-class entry alongside Quick/LFG/MEGA generations.
- [ ] **Context-aware greeting** — When opening the writer chat, agent summarizes the post's generation history: "This post was generated Quick on March 15, then manually edited. You have revision instructions saved but not applied."
- [ ] **Fact-check integration** — Agent can run FactCheckService on specific claims within the draft. "Is the claim about Bender's career accurate?" → fact-check tool → shows evidence.
- [ ] **Style transfer** — "Make this section sound more like [specific prior post]." Agent pulls voice patterns from the referenced post and applies them.

### Tier 4: Moonshots (Speculative)

- [ ] **Real-time co-writing** — Admin writes in one pane, agent suggests improvements in real-time (like Copilot for prose). Uses streaming to show suggestions as admin types.
- [ ] **Reader simulation** — Agent simulates different reader personas (Paul Graham, Berkeley reader, journalist) and predicts their reactions to the draft. "A Berkeley reader might find the Bender critique too aggressive."
- [ ] **Automated editorial loops** — Agent reads every new Quick draft and auto-generates editorial feedback, which it then auto-applies. Human reviews the final output. Fully autonomous quality pipeline.
- [ ] **Cross-platform consistency** — Agent ensures the post, X thread, newsletter excerpt, and chat responses about this topic all say consistent things.
- [ ] **Source verification agent** — Before publishing, agent independently verifies each cited source is real, the quote is accurate, and the claim is supported. Uses web search to cross-reference.
- [ ] **Headline A/B testing** — Agent generates 5 headline variants, admin picks one. Or: agent generates variants, auto-posts to X as poll, uses results to pick the winner.
- [ ] **Engagement prediction** — Based on historical data, agent predicts which version will perform better. "Version A's headline has 23% more click-through potential based on similar posts."

## Security Model

```
┌────────────────────────────────────────────────┐
│ THREAT              │ MITIGATION               │
├─────────────────────┼──────────────────────────┤
│ Prompt injection via│ Agent system prompt is    │
│ editorial feedback  │ hardcoded, not user-      │
│                     │ controllable. Feedback    │
│                     │ goes in user message.     │
├─────────────────────┼──────────────────────────┤
│ Unauthorized access │ Admin-only. Same auth     │
│ to writer chat      │ as existing admin panel.  │
├─────────────────────┼──────────────────────────┤
│ Agent writes to     │ apply_changes is the ONLY │
│ wrong post          │ tool that persists. All   │
│                     │ other tools are read or   │
│                     │ working-draft only.       │
├─────────────────────┼──────────────────────────┤
│ Agent runs away     │ loop_max_iterations = 15. │
│ (infinite tool loop)│ Cooperative deadline.     │
│                     │ Cost cap per session.     │
├─────────────────────┼──────────────────────────┤
│ Data exfiltration   │ No tools expose user PII. │
│ via tool results    │ Post data is admin-       │
│                     │ visible anyway.           │
├─────────────────────┼──────────────────────────┤
│ Working draft loss  │ Working draft stored in   │
│ on browser close    │ session (DB), not just    │
│                     │ browser state.            │
└─────────────────────┴──────────────────────────┘
```

## Observability

### Logging

Every tool call logged with:
- Tool name, input params, duration_ms
- Result length, result_count
- Error class if failed
- Session ID, post ID, user ID

### Metrics

| Metric | What it tells you |
|--------|-------------------|
| `writer_sessions.created` | Adoption |
| `writer_sessions.tools_per_session` | Complexity of edits |
| `writer_sessions.turns_to_completion` | Conversation efficiency |
| `writer_sessions.apply_rate` | % of sessions that save changes |
| `writer_sessions.revert_rate` | % of section-level reverts |
| `writer_sessions.cost_per_session` | Cost efficiency |
| `writer_sessions.duration_seconds` | Time to completion |

### Admin Dashboard

New panel on `/admin/chats`:
- Writer sessions by post (which posts get the most editing?)
- Common feedback patterns (what do admins ask for most?)
- Tool usage distribution (which tools are used most?)
- Before/after quality scores (did editing actually improve the post?)

## Migration Path

### Phase 1: Ship 1.5 (This PR)
- PostReviseService with tool-shaped methods
- Revise tier in admin UI
- Eval comparison vs current approach
- Design doc (this file)

### Phase 2: Backend Agent (2-3 weeks after 1.5)
- PostWriterAgentService
- PostWriterTools (wrap 1.5 methods + new tools)
- PostWriterConversation model (or ChatConversation extension)
- Controller endpoints for agent sessions
- Eval runner for agent sessions

### Phase 3: Frontend (1-2 weeks after Phase 2)
- Writer Chat component (fork of ChatApp.tsx)
- Split view (preview + chat)
- Section-level diff highlights
- SSE streaming integration

### Phase 4: Delight (ongoing)
- Accept/revert per section
- Voice consistency scoring
- Agent memory
- Auto-suggest mode

## Cost Model

```
Operation                          Estimated Cost
─────────────────────────────────  ──────────────
Revise tier (1.5):
  Phase 1.5 outline enhancement    $0.30-0.80 (if feedback present)
  Phase 2 Opus write               $1.00-2.00
  Phase 3 source audit             $0.10-0.30
  TOTAL                            $1.40-3.10

Agent session (2.0, typical):
  3-5 tool calls                   $0.50-1.50
  2-3 revise_section calls         $1.50-4.50
  1 source_audit                   $0.10-0.30
  TOTAL                            $2.10-6.30

Agent session (2.0, complex):
  8-12 tool calls                  $1.50-3.00
  1 revise_full + 2 revise_section $3.00-7.00
  2 search calls                   $0.20-0.50
  1 source_audit                   $0.10-0.30
  TOTAL                            $4.80-10.80

For reference:
  Quick generation                 $0.30-0.80
  LFG generation                   $1.50-3.00
  MEGA generation                  $4.00-8.00
```

## Open Questions

1. **Should the agent have access to the post's full generation history** (all ProcessingRuns, all PostVersions) or just the current state? Full history = more context for the agent but larger prompt.

2. **Should revise_section use the same create_post tool schema** as Phase 2, or a simpler schema that just returns text? Simpler is faster but loses structured metadata (channels, meta).

3. **Should the agent be able to edit the outline directly** (modify sections, reorder, add/remove), or only through enhance_outline? Direct editing is more flexible but risks structural drift.

4. **Should working drafts auto-save on each tool call** (DB persistence) or only save on explicit apply_changes? Auto-save = no data loss but more DB writes.

5. **Should the agent session be tied to a specific PostVersion** so you can always see "what did the agent start with vs what it produced"?

## Appendix: Existing Infrastructure Reuse Map

| 2.0 Component | Existing Code | Location |
|---|---|---|
| Multi-turn agent loop | ToolCallingLoop | `app/models/concerns/tool_calling_loop.rb` |
| Tool base class | ChatTools::BaseTool | `app/services/chat_tools/base_tool.rb` |
| Knowledge search | SearchKnowledgeTool | `app/services/chat_tools/search_knowledge_tool.rb` |
| Web search | WebSearchTool | `app/services/chat_tools/web_search_tool.rb` |
| Garry takes search | SearchGarryTakesTool | `app/services/x_thread_tools/search_garry_takes_tool.rb` |
| Version comparison | PostVersionComparator | `app/services/post_version_comparator.rb` |
| Source audit | SourceAuditService | `app/services/source_audit_service.rb` |
| Prompt building | PostPromptBuilder | `app/services/post_prompt_builder.rb` |
| Phase 2 generation | PostGenerationCore | `app/services/concerns/post_generation_core.rb` |
| Streaming UI | ChatApp.tsx | `app/javascript/react/ChatApp.tsx` |
| SSE events | Chat::MessagesController | `app/controllers/chat/messages_controller.rb` |
| Voice/context | GarryVoiceConcern | `app/services/concerns/garry_voice_concern.rb` |
| Post-processing | AntiAiWritingConcern | `app/services/concerns/anti_ai_writing_concern.rb` |
| Progress tracking | ProcessingRun | `app/models/processing_run.rb` |
| Version snapshots | PostVersion | `app/models/post_version.rb` |

**Nothing in 2.0 requires building from scratch.** Every component is either directly reusable or a thin wrapper around existing code.
