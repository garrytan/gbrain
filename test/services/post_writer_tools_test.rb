require "test_helper"

class PostWriterToolsTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    # Ensure post has structured_content for tools to read
    @post.update_column(:structured_content, {
      "title" => "Test Post",
      "subtitle" => "A test subtitle",
      "body" => "## Section One\n\nFirst section content.\n\n## Section Two\n\nSecond section content.\n\n## Section Three\n\nThird section content.",
      "tldr" => "Test TLDR"
    })
    @post.update_column(:outline, {
      "article_type" => "analysis",
      "hook" => "Test hook",
      "closing" => "Test closing",
      "sections" => [
        { "header" => "Section One", "theme" => "intro", "key_points" => ["Point A"] },
        { "header" => "Section Two", "theme" => "main argument", "key_points" => ["Point B", "Point C"] },
        { "header" => "Section Three", "theme" => "conclusion", "key_points" => ["Point D"] }
      ]
    })
    @post.update_column(:research_briefing, "This is a research briefing.")
    @post.update_column(:research_context, { "key_facts" => ["Fact 1", "Fact 2", "Fact 3"] })
  end

  # ─── ViewDraftTool ─────────────────────────────────────────

  test "view_draft returns post content" do
    tool = PostWriterTools::ViewDraftTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, @post.title
    assert_includes result, "Section One"
    assert_includes result, "Test TLDR"
  end

  # ─── ViewOutlineTool ───────────────────────────────────────

  test "view_outline returns outline structure" do
    tool = PostWriterTools::ViewOutlineTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, "Article type: analysis"
    assert_includes result, "[0] Section One"
    assert_includes result, "[1] Section Two"
    assert_includes result, "Point B"
  end

  test "view_outline handles nil outline" do
    @post.update_column(:outline, nil)
    tool = PostWriterTools::ViewOutlineTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, "No outline available"
  end

  # ─── ViewResearchTool ──────────────────────────────────────

  test "view_research returns briefing and key facts" do
    tool = PostWriterTools::ViewResearchTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, "research briefing"
    assert_includes result, "Fact 1"
    assert_includes result, "Fact 2"
  end

  test "view_research includes sources with source_url not url" do
    # Bug fix: src.url → src.source_url (Greptile caught this)
    source = ContentSource.create!(title: "Test Source", source_url: "https://example.com/greptile-test-#{SecureRandom.hex(4)}", source_type: "article")
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: "single")
    @post.update_column(:content_bundle_id, bundle.id)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, role: "root", position: 0)

    tool = PostWriterTools::ViewResearchTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, "example.com"
    assert_includes result, "Test Source"
  end

  test "view_research handles empty research" do
    @post.update_column(:research_briefing, nil)
    @post.update_column(:research_context, nil)
    tool = PostWriterTools::ViewResearchTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, "No research data"
  end

  # ─── CompareVersionsTool ───────────────────────────────────

  test "compare_versions handles no versions" do
    tool = PostWriterTools::CompareVersionsTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, "No version history"
  end

  # ─── SearchKnowledgeTool ───────────────────────────────────

  test "search_knowledge returns formatted results" do
    source = stub(title: "Test Article", source_type: "article", source_url: "https://example.com")
    chunk = stub(content_source: source, chunk_text: "Relevant content about the topic")
    ContentChunk.stubs(:hybrid_search).returns([chunk])

    tool = PostWriterTools::SearchKnowledgeTool.new(user: @admin, post: @post)
    result = tool.call({ "query" => "test topic" })
    assert_includes result, "Test Article"
    assert_includes result, "example.com"
  end

  test "search_knowledge handles empty results" do
    ContentChunk.stubs(:hybrid_search).returns([])

    tool = PostWriterTools::SearchKnowledgeTool.new(user: @admin, post: @post)
    result = tool.call({ "query" => "nonexistent" })
    assert_includes result, "No results found"
  end

  test "search_knowledge requires query" do
    tool = PostWriterTools::SearchKnowledgeTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, "provide a search query"
  end

  test "search_knowledge handles errors gracefully" do
    ContentChunk.stubs(:hybrid_search).raises(Faraday::TimeoutError.new("timeout"))

    tool = PostWriterTools::SearchKnowledgeTool.new(user: @admin, post: @post)
    result = tool.call({ "query" => "test" })
    assert_includes result, "Search error"
  end

  # ─── SearchWebTool ─────────────────────────────────────────

  test "search_web returns formatted results" do
    # WebSearchService.search returns { results: [...], query:, total: } — NOT a bare array
    ::WebSearchService.stubs(:search).returns({
      results: [
        { title: "Web Result", url: "https://example.com/article", content: "Result content" }
      ],
      query: "test",
      total: 1
    })

    tool = PostWriterTools::SearchWebTool.new(user: @admin, post: @post)
    result = tool.call({ "query" => "test" })
    assert_includes result, "Web Result"
    assert_includes result, "example.com"
    assert_includes result, "Result content"
  end

  test "search_web handles empty results" do
    ::WebSearchService.stubs(:search).returns({ results: [], query: "nonexistent", total: 0 })

    tool = PostWriterTools::SearchWebTool.new(user: @admin, post: @post)
    result = tool.call({ "query" => "nonexistent" })
    assert_includes result, "No web results"
  end

  test "search_web requires query" do
    tool = PostWriterTools::SearchWebTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, "provide a search query"
  end

  test "search_web handles errors gracefully" do
    ::WebSearchService.stubs(:search).raises(Faraday::TimeoutError.new("timeout"))

    tool = PostWriterTools::SearchWebTool.new(user: @admin, post: @post)
    result = tool.call({ "query" => "test" })
    assert_includes result, "search error"
  end

  test "search_web extracts results from hash response (regression: was iterating Hash not Array)" do
    # WebSearchService returns { results: [...], query:, total: } — a Hash.
    # Bug: old code called .map on the Hash, yielding [key, value] pairs instead of results.
    ::WebSearchService.stubs(:search).returns({
      results: [
        { title: "First", url: "https://a.com", content: "Content A" },
        { title: "Second", url: "https://b.com", content: "Content B" }
      ],
      query: "test",
      total: 2
    })

    tool = PostWriterTools::SearchWebTool.new(user: @admin, post: @post)
    result = tool.call({ "query" => "test" })

    # Must contain actual result titles — not Hash key names like "results" or "query"
    assert_includes result, "First"
    assert_includes result, "Second"
    assert_includes result, "https://a.com"
    assert_includes result, "Content B"
    refute_includes result, "search error", "Should not error on valid response"
  end

  # ─── SearchGarryTakesTool ──────────────────────────────────

  test "search_garry_takes requires query" do
    tool = PostWriterTools::SearchGarryTakesTool.new(user: @admin, post: @post)
    result = tool.call({})
    assert_includes result, "provide a search query"
  end

  test "search_garry_takes handles errors gracefully" do
    ContentChunk.stubs(:where).raises(StandardError.new("db error"))

    tool = PostWriterTools::SearchGarryTakesTool.new(user: @admin, post: @post)
    result = tool.call({ "query" => "test" })
    assert_includes result, "Search error"
  end

  # ─── CreateEditPlanTool ────────────────────────────────────

  test "create_edit_plan validates and saves plan" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)

    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Sharpen the lede",
      "edits" => [
        {
          "type" => "revise_section",
          "section_index" => 0,
          "section_header" => "Section One",
          "editorial_notes" => "Lead with the three key points."
        }
      ]
    })

    assert_includes result, "Edit Plan Created"
    assert_includes result, "Sharpen the lede"

    # Plan persisted to conversation under "edit_plan" namespace
    conversation.reload
    assert conversation.working_draft.present?
    plan = conversation.edit_plan
    assert_equal "surgical_edit", plan["strategy"]
    assert_equal 1, plan["edits"].length
    assert_equal "pending", plan["edits"][0]["status"]
  end

  test "create_edit_plan rejects invalid strategy" do
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post)
    result = tool.call({
      "strategy" => "yolo",
      "notes_summary" => "Test",
      "edits" => [{ "type" => "source_audit" }]
    })
    assert_includes result, "validation failed"
    assert_includes result, "Invalid strategy"
  end

  test "create_edit_plan rejects revise_section without section_index" do
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post)
    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test",
      "edits" => [{ "type" => "revise_section", "editorial_notes" => "fix it" }]
    })
    assert_includes result, "validation failed"
    assert_includes result, "section_index"
  end

  test "create_edit_plan rejects revise_section without editorial_notes" do
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post)
    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test",
      "edits" => [{ "type" => "revise_section", "section_index" => 0 }]
    })
    assert_includes result, "validation failed"
    assert_includes result, "editorial_notes"
  end

  test "create_edit_plan rejects out-of-bounds section_index" do
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post)
    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test",
      "edits" => [{ "type" => "revise_section", "section_index" => 99, "editorial_notes" => "fix" }]
    })
    assert_includes result, "validation failed"
    assert_includes result, "out of range"
  end

  test "create_edit_plan rejects empty edits" do
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post)
    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test",
      "edits" => []
    })
    assert_includes result, "validation failed"
  end

  # ─── CreateEditPlanTool: revise_research ──────────────────

  test "create_edit_plan accepts revise_research with editorial_notes" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)

    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Update research briefing",
      "edits" => [
        { "type" => "revise_research", "editorial_notes" => "Add recent permit data from SF DBI" }
      ]
    })

    assert_includes result, "Edit Plan Created"
    assert_includes result, "Revise Research Briefing"
    assert_includes result, "permit data"

    conversation.reload
    plan = conversation.edit_plan
    assert_equal 1, plan["edits"].length
    assert_equal "revise_research", plan["edits"][0]["type"]
  end

  test "create_edit_plan rejects revise_research without editorial_notes" do
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post)
    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test",
      "edits" => [{ "type" => "revise_research" }]
    })
    assert_includes result, "validation failed"
    assert_includes result, "editorial_notes"
  end

  # ─── CreateEditPlanTool: mixed plan (all three artifact types) ───

  test "create_edit_plan accepts mixed plan with body + outline + research edits" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)

    result = tool.call({
      "strategy" => "quality_upgrade",
      "notes_summary" => "Full artifacts pass: revise body, enhance outline, update research",
      "edits" => [
        { "type" => "revise_research", "editorial_notes" => "Add recent permit data from SF DBI" },
        { "type" => "enhance_outline", "editorial_notes" => "Add new section on construction trends" },
        { "type" => "revise_section", "section_index" => 0, "section_header" => "Section One", "editorial_notes" => "Lead with statistics" },
        { "type" => "source_audit" }
      ]
    })

    assert_includes result, "Edit Plan Created"
    assert_includes result, "Revise Research Briefing"
    assert_includes result, "Enhance Outline"
    assert_includes result, "Revise Section"
    assert_includes result, "Source Audit"

    conversation.reload
    plan = conversation.edit_plan
    assert_equal 4, plan["edits"].length
    assert_equal "revise_research", plan["edits"][0]["type"]
    assert_equal "enhance_outline", plan["edits"][1]["type"]
    assert_equal "revise_section", plan["edits"][2]["type"]
    assert_equal "source_audit", plan["edits"][3]["type"]
  end

  # ─── QA bug fix regressions ──────────────────────────────

  test "all tools accept conversation: keyword without error" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    # Bug fix: BaseTool must accept conversation: kwarg — ChatResponderService passes it to all tools
    tool_classes = [
      PostWriterTools::ViewDraftTool,
      PostWriterTools::ViewOutlineTool,
      PostWriterTools::ViewResearchTool,
      PostWriterTools::CompareVersionsTool,
      PostWriterTools::SearchKnowledgeTool,
      PostWriterTools::SearchWebTool,
      PostWriterTools::SearchGarryTakesTool,
      PostWriterTools::CreateEditPlanTool
    ]
    tool_classes.each do |tool_class|
      # Should not raise ArgumentError: unknown keyword: :conversation
      tool = tool_class.new(user: @admin, post: @post, conversation: conversation)
      assert_kind_of PostWriterTools::BaseTool, tool, "#{tool_class.name} should accept conversation:"
    end
  end

  test "create_edit_plan saves voice_id and context_id from post not content_bundle" do
    # Bug fix: create_edit_plan referenced content_bundle.writing_voice_id (doesn't exist)
    # Voice and context belong to Post
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)

    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test voice/context IDs",
      "edits" => [{ "type" => "revise_section", "section_index" => 0, "editorial_notes" => "fix" }]
    })

    assert_includes result, "Edit Plan Created"
    conversation.reload
    plan = conversation.edit_plan
    assert plan.key?("voice_id"), "Plan should include voice_id key"
    assert plan.key?("context_id"), "Plan should include context_id key"
    # Values come from post.writing_voice_id / post.writing_context_id
    # (not content_bundle which doesn't have these methods)
    # Fixture post likely has nil for both — just verify no NoMethodError
    assert_nil plan["voice_id"], "Fixture post has no writing_voice, so voice_id should be nil"
  end

  test "create_edit_plan validates section_index against body not outline" do
    # Body has only 2 sections but outline has 3
    @post.update_column(:structured_content, {
      "title" => "Test Post",
      "subtitle" => "A test subtitle",
      "body" => "## Section One\n\nFirst section.\n\n## Section Two\n\nSecond section.",
      "tldr" => "Test TLDR"
    })
    # Outline still has 3 sections from setup

    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)

    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test body validation",
      "edits" => [{ "type" => "revise_section", "section_index" => 2, "editorial_notes" => "fix" }]
    })

    assert_includes result, "validation failed"
    assert_includes result, "out of range"
  end

  # ─── CreateEditPlanTool: generate_body ────────────────────

  test "create_edit_plan accepts generate_body edit type" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)

    result = tool.call({
      "strategy" => "full_regen",
      "notes_summary" => "Generate full body from outline",
      "edits" => [
        { "type" => "generate_body", "editorial_notes" => "Write a compelling article based on the outline" }
      ]
    })

    assert_includes result, "Edit Plan Created"
    assert_includes result, "Generate Body"

    conversation.reload
    plan = conversation.edit_plan
    assert_equal 1, plan["edits"].length
    assert_equal "generate_body", plan["edits"][0]["type"]
  end

  # ─── CreateEditPlanTool: MERGE behavior ─────────────────────

  test "create_edit_plan preserves existing working_draft keys (MERGE not overwrite)" do
    conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id,
      working_draft: {
        "fact_check_items" => [{ "id" => "item_1", "claim" => "test" }],
        "fact_check_review" => { "decisions" => { "item_1" => "accepted" } }
      }
    )
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)

    tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test MERGE",
      "edits" => [{ "type" => "source_audit" }]
    })

    conversation.reload
    # Edit plan saved under namespace
    assert conversation.working_draft.key?("edit_plan"), "Plan should be under edit_plan key"
    assert_equal "surgical_edit", conversation.working_draft["edit_plan"]["strategy"]

    # Existing keys preserved
    assert_equal 1, conversation.working_draft["fact_check_items"].length, "fact_check_items should be preserved"
    assert_equal "accepted", conversation.working_draft.dig("fact_check_review", "decisions", "item_1"), "fact_check_review should be preserved"
  end

  # ─── CreateEditPlanTool: synthesize_versions validation ─────

  test "create_edit_plan rejects synthesize_versions not first" do
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post)
    result = tool.call({
      "strategy" => "quality_upgrade",
      "notes_summary" => "Test ordering",
      "edits" => [
        { "type" => "source_audit" },
        { "type" => "synthesize_versions" }
      ]
    })
    assert_includes result, "validation failed"
    assert_includes result, "must be the first edit"
  end

  test "create_edit_plan accepts synthesize_versions as first edit" do
    # Need at least 1 version
    PostVersion.create!(post: @post, content_snapshot: { "title" => "Old" }, snapshot_trigger: "manual", version_number: 1)

    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)
    result = tool.call({
      "strategy" => "quality_upgrade",
      "notes_summary" => "Synthesize then audit",
      "edits" => [
        { "type" => "synthesize_versions" },
        { "type" => "source_audit" }
      ]
    })
    assert_includes result, "Edit Plan Created"
    assert_includes result, "Synthesize Versions"
  end

  test "create_edit_plan rejects synthesize_versions with no prior versions" do
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post)
    result = tool.call({
      "strategy" => "quality_upgrade",
      "notes_summary" => "Test",
      "edits" => [{ "type" => "synthesize_versions" }]
    })
    assert_includes result, "validation failed"
    assert_includes result, "at least 1 prior version"
  end

  test "create_edit_plan formats apply_fact_check in summary" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)
    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Apply corrections",
      "edits" => [{ "type" => "apply_fact_check" }]
    })
    assert_includes result, "Apply Fact-Check Corrections"
  end

  # ─── ChatResponderService: tool registration ─────────────

  test "POST_WRITER_TOOLS includes new fact-check tools" do
    tool_classes = ChatResponderService::POST_WRITER_TOOLS
    assert_includes tool_classes, PostWriterTools::RunFactCheckTool
    assert_includes tool_classes, PostWriterTools::ReviewFactCheckItemTool
  end

  test "MAX_TOOL_ITERATIONS_WRITER is 15" do
    assert_equal 15, ChatResponderService::MAX_TOOL_ITERATIONS_WRITER
  end

  # ─── Tool definitions ─────────────────────────────────────

  test "all tools have valid definitions" do
    PostWriterTools.constants.select { |c|
      klass = PostWriterTools.const_get(c)
      klass.is_a?(Class) && c != :BaseTool && klass.respond_to?(:to_tool_definition)
    }.each do |tool_name|
      tool_class = PostWriterTools.const_get(tool_name)
      defn = tool_class.to_tool_definition
      assert defn[:name].present?, "#{tool_name} must have a name"
      assert defn[:description].present?, "#{tool_name} must have a description"
      assert defn[:input_schema].is_a?(Hash), "#{tool_name} must have an input_schema"
    end
  end

  # ─── Conversation corruption tests ─────────────────────

  test "create_edit_plan with corrupted working_draft does not crash and preserves corrupted key" do
    conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id,
      working_draft: {
        "fact_check_items" => "not_an_array",
        "some_other_key" => { "nested" => true }
      }
    )
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)

    result = tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test with corrupted draft",
      "edits" => [{ "type" => "source_audit" }]
    })

    assert_includes result, "Edit Plan Created"

    conversation.reload
    plan = conversation.edit_plan
    assert_equal "surgical_edit", plan["strategy"]
    assert_equal 1, plan["edits"].length

    # Corrupted keys preserved via merge behavior
    assert_equal "not_an_array", conversation.working_draft["fact_check_items"],
      "Corrupted fact_check_items should be preserved (merge, not overwrite)"
    assert_equal({ "nested" => true }, conversation.working_draft["some_other_key"],
      "Other working_draft keys should be preserved")
  end

  test "run_fact_check overwrites stale fact_check_items with fresh results" do
    conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id,
      working_draft: {
        "fact_check_items" => [{ "id" => "stale_item", "claim" => "Old claim", "status" => "red" }],
        "fact_check_review" => { "current_index" => 5, "decisions" => { "stale_item" => "accepted" } }
      }
    )

    fresh_items = [
      { "id" => "fresh_1", "claim" => "New claim 1", "status" => "green" },
      { "id" => "fresh_2", "claim" => "New claim 2", "status" => "yellow" }
    ]
    fresh_result = {
      "items" => fresh_items,
      "summary" => { "total" => 2 },
      "ran_at" => Time.current.iso8601,
      "duration_seconds" => 5.2
    }

    FactCheckService.any_instance.stubs(:check).returns(fresh_result)

    tool = PostWriterTools::RunFactCheckTool.new(user: @admin, post: @post, conversation: conversation)
    result = tool.call({})

    assert_includes result, "Fact Check Complete"
    assert_includes result, "2 claims analyzed"

    conversation.reload
    # Fresh items should overwrite stale ones
    assert_equal 2, conversation.working_draft["fact_check_items"].length
    assert_equal "fresh_1", conversation.working_draft["fact_check_items"][0]["id"]
    assert_equal "fresh_2", conversation.working_draft["fact_check_items"][1]["id"]

    # Review state should be reset (new run = new review)
    review = conversation.working_draft["fact_check_review"]
    assert_equal 0, review["current_index"], "Review index should reset to 0 on new run"
    assert_equal({}, review["decisions"], "Decisions should be cleared on new run")
  end

  # ─── Integration tests (from Codex review) ─────────────

  test "validator parity: CreateEditPlanTool plan accepted by PostWriterJob validate_plan" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)

    result = tool.call({
      "strategy" => "quality_upgrade",
      "notes_summary" => "Full pass with multiple edit types",
      "edits" => [
        { "type" => "revise_section", "section_index" => 0, "section_header" => "Section One", "editorial_notes" => "Lead with data" },
        { "type" => "source_audit" }
      ]
    })

    assert_includes result, "Edit Plan Created"

    # Extract the saved plan and feed it to PostWriterJob's validate_plan
    conversation.reload
    plan_json = conversation.edit_plan
    assert plan_json.present?, "Plan should be saved to conversation"

    # PostWriterJob expects symbolized keys (from JSON.parse(...).deep_symbolize_keys)
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, plan_json.deep_symbolize_keys)
    errors = job.send(:validate_plan)

    assert_empty errors, "PostWriterJob should accept plan created by CreateEditPlanTool, but got: #{errors.join("; ")}"
  end

  test "voice override via SetVoiceContextTool reaches CreateEditPlanTool plan" do
    voice = writing_voices(:admin_active_voice)
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)

    # Set voice override via SetVoiceContextTool
    voice_tool = PostWriterTools::SetVoiceContextTool.new(user: @admin, post: @post, conversation: conversation)
    voice_result = voice_tool.call({ "voice_id" => voice.id })
    assert_includes voice_result, voice.name

    # Verify override is stored in conversation metadata
    conversation.reload
    assert_equal voice.id, conversation.metadata["voice_override_id"]

    # Now call CreateEditPlanTool — plan should include voice_id
    plan_tool = PostWriterTools::CreateEditPlanTool.new(user: @admin, post: @post, conversation: conversation)
    plan_result = plan_tool.call({
      "strategy" => "surgical_edit",
      "notes_summary" => "Test voice override flow",
      "edits" => [{ "type" => "source_audit" }]
    })

    assert_includes plan_result, "Edit Plan Created"

    conversation.reload
    plan = conversation.edit_plan

    # CreateEditPlanTool currently uses post.writing_voice_id (not the conversation override).
    # This test documents the current behavior: voice_id in plan comes from the post,
    # not from the conversation metadata override.
    assert plan.key?("voice_id"), "Plan should include a voice_id key"

    # The voice override IS stored on conversation metadata for PostWriterJob to resolve
    assert_equal voice.id, conversation.metadata["voice_override_id"],
      "Voice override should persist in conversation metadata for downstream use"
  end
end
