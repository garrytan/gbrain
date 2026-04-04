# frozen_string_literal: true

# MCP Prompt definitions for Garry's List.
# Prompts are parameterized workflow templates that MCP clients render as slash commands.
# Uses MCP::Prompt.define (class-based, like MCP::Tool.define).

module Gl
  class McpPromptDefinitions
    def self.all
      [writer_chat, journo_audit, journo_extract, data_investigation]
    end

    def self.writer_chat
      MCP::Prompt.define(
        name: "writer-chat",
        description: "Edit a Garry's List post — find it, review the draft, plan edits, execute, and verify.",
        arguments: [
          MCP::Prompt::Argument.new(name: "post_query", description: "Post title, URL, or ID to edit", required: false)
        ]
      ) do |args|
        post_line = args[:post_query] ? "\nStart by calling `find_post` with query: \"#{args[:post_query]}\"" : "\nStart by calling `find_post` to find the post you want to edit."

        MCP::Prompt::Result.new(messages: [
          MCP::Prompt::Message.new(
            role: "user",
            content: MCP::Content::Text.new(<<~PROMPT)
              You are editing a Garry's List post. Follow this workflow:

              1. **Find the post** — call `find_post` to get the post_id#{post_line}
              2. **Read the draft** — call `view_draft(post_id)` to see current content
              3. **Review context** — call `view_outline` and `view_research` for structure and sources
              4. **Discuss edits** — talk with me about what to change
              5. **Plan edits** — call `create_edit_plan(post_id, ...)` with a structured plan
              6. **Execute** — when I approve, call `execute_edit_plan(post_id)` to run the edits
              7. **Poll** — call `get_job_status(job_id)` every 5 seconds until complete (jobs take 1-5 min)
              8. **Verify** — call `view_draft(post_id)` to show the updated post

              ## Research tools
              - `search_knowledge(query)` — RAG search on knowledge base
              - `search_web(query)` — web search for current information
              - `search_garry_takes(query)` — search Garry's tweets and positions

              ## Fact-checking workflow (two modes)

              ### Mode A: Hybrid (recommended, transparent, ~30s)
              1. Read the post with `view_draft(post_id)`
              2. Extract claims yourself: for each verifiable claim, note text, category
                 (statistic/attribution/date_timeline/entity/cause_effect/other),
                 context_sentence, has_existing_link, existing_link_url
              3. Show claims to the user, let them remove false positives
              4. `search_evidence(post_id, claims: [...])` — parallel API blast, returns evidence per claim (~10-15s)
              5. Judge each claim with the evidence in context — show verdicts, reasoning, proposed corrections
              6. Apply corrections via `create_edit_plan` with `apply_fact_check` edit type

              ### Mode B: Legacy (server-side, 1-2 min)
              1. `run_fact_check(post_id)` — starts async fact-check
              2. `get_job_status(job_id)` — poll until complete
              3. `review_fact_check_item(action: "next")` — see first issue
              4. For each item: `action: "accept"` or `action: "ignore"` with `item_id`
              5. Include `apply_fact_check` edit type in your plan to apply corrections

              ## Image workshop workflow
              1. `workshop_image(action: "generate_concepts", concept_direction: "...")` — get 3-4 concepts
              2. `workshop_image(action: "generate_images", concepts: [...])` — generate images (~60s)
              3. `get_job_status(job_id)` — poll until complete
              4. `review_image_options(action: "show")` — see all generated images
              5. `review_image_options(action: "select", index: N)` — pick one
              6. Include `set_featured_image` with `media_id` in your plan
              Optional: `refine` with refinement direction, or `regenerate` with new concept

              ## Voice and context
              - `set_voice_context()` — view current voice/context and available options
              - `set_voice_context(voice_id: N)` — change writing voice
              - `set_voice_context(context_id: N)` — change writing context

              ## Edit plan reference
              Strategies: surgical_edit, quality_upgrade, research_then_edit, full_regen
              Edit types: revise (needs editorial_notes), revise_section (needs section_index),
              revise_full, enhance_outline, source_audit, revise_research, generate_body,
              synthesize_versions (must be first), apply_fact_check, set_featured_image (needs media_id)

              ## Post-execution
              After edits complete, call `view_draft` to verify. Call `compare_versions` to see what changed.
            PROMPT
          )
        ])
      end
    end

    def self.journo_audit
      MCP::Prompt.define(
        name: "journo-audit",
        description: "Investigate journalist bias with hypothesis-driven article diarization.",
        arguments: [
          MCP::Prompt::Argument.new(name: "writer_name", description: "Journalist name to investigate", required: true),
          MCP::Prompt::Argument.new(name: "hypotheses", description: "Comma-separated bias hypotheses to test", required: false)
        ]
      ) do |args|
        writer = args[:writer_name]
        hypotheses = args[:hypotheses] || "framing bias, source selection bias, omission of context"

        MCP::Prompt::Result.new(messages: [
          MCP::Prompt::Message.new(
            role: "user",
            content: MCP::Content::Text.new(<<~PROMPT)
              Investigate #{writer} for potential bias. Hypotheses to test: #{hypotheses}

              Workflow:
              1. Build corpus: call `corpus_search(writer: "#{writer}")` to find articles
              2. Ingest articles: call `ingest_url(url)` for each article not yet in the system
              3. Read each article: call `read_article(url)` for full text
              4. Diarize: for each article, evaluate against each hypothesis with evidence for/against
              5. Synthesize: produce a defensible report with per-hypothesis verdicts

              Be thorough. Read every article fully. No metadata-only analysis.
            PROMPT
          )
        ])
      end
    end

    def self.journo_extract
      MCP::Prompt.define(
        name: "journo-extract",
        description: "Build a complete corpus of articles by a journalist.",
        arguments: [
          MCP::Prompt::Argument.new(name: "writer_name", description: "Journalist name to research", required: true)
        ]
      ) do |args|
        writer = args[:writer_name]

        MCP::Prompt::Result.new(messages: [
          MCP::Prompt::Message.new(
            role: "user",
            content: MCP::Content::Text.new(<<~PROMPT)
              Build a complete corpus of articles by #{writer}.

              1. Search: call `corpus_search(writer: "#{writer}")` to find existing articles
              2. Web search: call `search_web("#{writer} journalist articles")` for additional URLs
              3. Ingest: call `ingest_url(url)` for each new article URL found
              4. Verify: call `corpus_search` again to confirm all articles are ingested
              5. Summary: report total articles found, publications, date range, and topics covered
            PROMPT
          )
        ])
      end
    end

    def self.data_investigation
      MCP::Prompt.define(
        name: "data-investigation",
        description: "Run a data investigation using SQL queries and knowledge search.",
        arguments: [
          MCP::Prompt::Argument.new(name: "question", description: "The question to investigate", required: true)
        ]
      ) do |args|
        question = args[:question]

        MCP::Prompt::Result.new(messages: [
          MCP::Prompt::Message.new(
            role: "user",
            content: MCP::Content::Text.new(<<~PROMPT)
              Investigate: #{question}

              Available tools:
              - `query_database(sql)` for read-only SQL queries
              - `search_knowledge(query)` for RAG knowledge base
              - `lookup_user(identifier)` for user lookup by email, name, or ID
              - `admin_stats(category)` for platform statistics
              - `search_articles(query)` for ingested articles
              - `writer_profile(name)` for journalist/writer analysis

              Start by understanding the schema (call `read_model_schema` if needed), then build queries.
            PROMPT
          )
        ])
      end
    end
  end
end
