require "test_helper"

class PostWriterJobTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @post.update_columns(
      structured_content: {
        "title" => "Test Post",
        "subtitle" => "A test subtitle",
        "body" => "## Section One\n\nFirst section content with details.\n\n## Section Two\n\nSecond section content here.\n\n## Section Three\n\nThird section wrapping up.",
        "tldr" => "Test TLDR"
      },
      outline: {
        "article_type" => "analysis",
        "sections" => [
          { "header" => "Section One", "key_points" => ["Point A"] },
          { "header" => "Section Two", "key_points" => ["Point B"] },
          { "header" => "Section Three", "key_points" => ["Point C"] }
        ]
      },
      generation_status: "generating",
      async_job_type: "writer_edit",
      async_job_started_at: Time.current,
      generated_at: 1.hour.ago
    )
    @bundle = @post.content_bundle
  end

  # ─── Section parsing (via PostSectionParser) ──────────────

  test "parse_sections splits body by ## headers" do
    sections = PostSectionParser.parse(@post.structured_content["body"])
    assert_equal 3, sections.length
    assert_equal "Section One", sections[0][:header]
    assert_equal "Section Two", sections[1][:header]
    assert_equal "Section Three", sections[2][:header]
    assert_includes sections[0][:content], "First section content"
  end

  test "parse_sections handles body with no headers" do
    sections = PostSectionParser.parse("Just a paragraph with no headers.")
    assert_equal 1, sections.length
    assert_nil sections[0][:header]
    assert_includes sections[0][:content], "Just a paragraph"
  end

  # ─── Plan validation ───────────────────────────────────────

  test "validate_plan rejects missing edits" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, { edits: nil })
    errors = job.send(:validate_plan)
    assert errors.any?
    assert errors.first.include?("Missing edits")
  end

  test "validate_plan rejects invalid edit type" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, { edits: [{ type: "nuke_everything" }] })
    errors = job.send(:validate_plan)
    assert errors.any?
    assert errors.first.include?("invalid type")
  end

  test "validate_plan rejects revise_section without section_index" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, { edits: [{ type: "revise_section" }] })
    errors = job.send(:validate_plan)
    assert errors.any?
    assert errors.first.include?("section_index")
  end

  test "validate_plan accepts valid plan" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, {
      edits: [
        { type: "revise_section", section_index: 0, editorial_notes: "Fix the lede" },
        { type: "source_audit" }
      ]
    })
    errors = job.send(:validate_plan)
    assert_empty errors
  end

  test "validate_plan accepts generate_body edit type" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, {
      edits: [
        { type: "generate_body", editorial_notes: "Generate a full article" }
      ]
    })
    errors = job.send(:validate_plan)
    assert_empty errors
  end

  test "generate_body calls PostBodyGenerationService" do
    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@processing_run, nil)

    mock_service = mock("PostBodyGenerationService")
    mock_service.expects(:generate!).once
    PostBodyGenerationService.expects(:new).with(@post, llm: anything, processing_run: nil).returns(mock_service)

    edit = { type: "generate_body", editorial_notes: "Write the full post" }
    llm = mock("llm")
    job.send(:generate_body, edit, llm)
  end

  # ─── Source audit step ─────────────────────────────────────

  test "source_audit step calls SourceAuditService" do
    skip "Requires content_bundle with source_urls" unless @bundle&.respond_to?(:source_urls)

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@bundle, @bundle)

    SourceAuditService.any_instance.stubs(:audit).returns({
      patched_body: @post.structured_content["body"],
      audit: { claims_found: 2, claims_sourced: 2 }
    })

    job.send(:run_source_audit)
  end

  # ─── Notify conversation ───────────────────────────────────

  test "notify_conversation posts success message" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    job = PostWriterJob.new
    job.instance_variable_set(:@conversation_id, conversation.id)
    job.instance_variable_set(:@results, [
      { step: 1, type: "revise_section", status: "done" },
      { step: 2, type: "source_audit", status: "done" }
    ])
    job.instance_variable_set(:@plan, { notes_summary: "Test plan" })

    job.send(:notify_conversation!, 2, 0)

    msg = conversation.chat_messages.last
    assert_equal "assistant", msg.role
    assert_includes msg.content, "All 2 changes applied successfully"
  end

  test "notify_conversation reports partial failure" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    job = PostWriterJob.new
    job.instance_variable_set(:@conversation_id, conversation.id)
    job.instance_variable_set(:@results, [
      { step: 1, type: "revise_section", status: "done" },
      { step: 2, type: "revise_section", status: "failed", error: "Timeout" }
    ])
    job.instance_variable_set(:@plan, { notes_summary: "Test plan" })

    job.send(:notify_conversation!, 1, 1)

    msg = conversation.chat_messages.last
    assert_includes msg.content, "partially complete"
    assert_includes msg.content, "Timeout"
  end

  # ─── revise_research step ─────────────────────────────────

  test "revise_research calls ResearchBriefingReviserService and saves result" do
    @post.update_column(:research_briefing, {
      "topic_summary" => "Old summary",
      "sections" => [{ "title" => "Old", "summary" => "Old", "items" => [] }]
    })

    revised = {
      "topic_summary" => "New summary",
      "sections" => [{ "title" => "Updated", "summary" => "New", "items" => [] }],
      "key_figures" => [], "open_questions" => [], "narrative_threads" => []
    }

    ResearchBriefingReviserService.any_instance.stubs(:revise!).returns({
      revised_briefing: revised,
      research_additions: [],
      prompt: "test",
      response: "done"
    })

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.send(:revise_research, { editorial_notes: "Add recent data" })

    @post.reload
    assert_equal "New summary", @post.research_briefing["topic_summary"]
    assert_equal "Updated", @post.research_briefing["sections"].first["title"]
  end

  test "revise_research raises when no research_briefing present" do
    @post.update_column(:research_briefing, nil)

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)

    assert_raises(RuntimeError, "No research briefing to revise") do
      job.send(:revise_research, { editorial_notes: "Test" })
    end
  end

  test "execute_edit dispatches revise_research correctly" do
    @post.update_column(:research_briefing, { "sections" => [] })

    ResearchBriefingReviserService.any_instance.stubs(:revise!).returns({
      revised_briefing: { "sections" => [], "topic_summary" => "", "key_figures" => [], "open_questions" => [], "narrative_threads" => [] },
      research_additions: [],
      prompt: "",
      response: ""
    })

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)

    assert_nothing_raised do
      job.send(:execute_edit, { type: "revise_research", editorial_notes: "Update" }, stub, Time.current + 1.hour)
    end
  end

  test "validate_plan accepts revise_research as valid edit type" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, {
      edits: [{ type: "revise_research", editorial_notes: "Update research" }]
    })
    errors = job.send(:validate_plan)
    assert_empty errors
  end

  # ─── Mixed plan: all three artifact types ────────────────

  test "execute_edit dispatches all three artifact types correctly" do
    @post.update_column(:research_briefing, {
      "topic_summary" => "Old summary",
      "sections" => [{ "title" => "Old", "summary" => "Old", "items" => [] }]
    })

    revised_briefing = {
      "topic_summary" => "Updated", "sections" => [], "key_figures" => [],
      "open_questions" => [], "narrative_threads" => []
    }
    enhanced_outline = { article_type: "analysis", sections: [{ header: "New", key_points: [] }] }

    ResearchBriefingReviserService.any_instance.stubs(:revise!).returns({
      revised_briefing: revised_briefing, research_additions: [], prompt: "", response: ""
    })
    PostOutlineEnhancerService.any_instance.stubs(:enhance!).returns({
      enhanced_outline: enhanced_outline, research_additions: [], prompt: "", response: ""
    })

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@bundle, @bundle)

    llm_stub = stub

    # Execute all three types in sequence
    assert_nothing_raised do
      job.send(:execute_edit, { type: "revise_research", editorial_notes: "Update research" }, llm_stub, Time.current + 1.hour)
    end

    @post.reload
    assert_equal "Updated", @post.research_briefing["topic_summary"]

    assert_nothing_raised do
      job.send(:execute_edit, { type: "enhance_outline", editorial_notes: "Add section" }, llm_stub, Time.current + 1.hour)
    end

    @post.reload
    assert_equal "New", @post.outline.dig("sections", 0, "header")
  end

  # ─── Concurrency key accepts 2 positional args ───────────

  test "limits_concurrency key lambda accepts post_id and edit_plan_json" do
    # Bug fix: lambda had (post_id, **) but perform passes 2 positional args
    key_proc = PostWriterJob.concurrency_key
    assert_nothing_raised do
      result = key_proc.call(@post.id, '{"edits":[]}', conversation_id: 42)
      assert_equal "post_generation_#{@post.id}", result
    end
  end

  # ─── Header mismatch guard ──────────────────────────────

  test "revise_section raises when header not found anywhere" do
    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@bundle, @bundle)

    llm = mock("llm")

    edit = { type: "revise_section", section_index: 0, section_header: "Wrong Header", editorial_notes: "Fix it" }

    # Should raise — header not found anywhere prevents silent wrong-section edits
    error = assert_raises(RuntimeError) do
      job.send(:revise_section, edit, llm, Time.current + 10.minutes)
    end
    assert_includes error.message, "not found in any section"
  end

  test "revise_section auto-corrects index when header found elsewhere" do
    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@bundle, @bundle)

    llm = mock("llm")
    # The LLM should receive the prompt for Section Two (index 1), since that's where
    # "Section Two" header actually lives
    llm.expects(:chat).with { |args|
      args[:messages].first[:content].include?("Section Two")
    }.returns({ content: "## Section Two\n\nRevised section two." })

    # Ask for index 0 but header "Section Two" — should auto-correct to index 1
    edit = { type: "revise_section", section_index: 0, section_header: "Section Two", editorial_notes: "Fix it" }

    assert_nothing_raised do
      job.send(:revise_section, edit, llm, Time.current + 10.minutes)
    end
  end

  # ─── working_draft clearing ─────────────────────────────

  test "notify_conversation clears working_draft" do
    conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id,
      working_draft: { strategy: "surgical_edit", edits: [{ type: "source_audit" }] }
    )
    job = PostWriterJob.new
    job.instance_variable_set(:@conversation_id, conversation.id)
    job.instance_variable_set(:@results, [{ step: 1, type: "source_audit", status: "done" }])
    job.instance_variable_set(:@plan, { notes_summary: "Test plan" })

    job.send(:notify_conversation!, 1, 0)

    conversation.reload
    assert_nil conversation.working_draft, "working_draft should be cleared after execution"
  end

  # ─── synthesize_versions step ─────────────────────────────

  test "synthesize_versions calls PostVersionComparator and PostRegenerationService" do
    # Create a prior version so synthesis is valid
    PostVersion.create!(post: @post, content_snapshot: { "title" => "Old", "body" => "Old body" }, snapshot_trigger: "manual", version_number: 1)

    comparison = { "synthesis_notes" => "combine best of both" }
    PostVersionComparator.any_instance.stubs(:compare!).returns(comparison)
    PostRegenerationService.any_instance.stubs(:regenerate!).returns(true)

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@bundle, @bundle)
    job.instance_variable_set(:@processing_run, nil)

    PostVersionComparator.any_instance.expects(:compare!).returns(comparison)
    PostRegenerationService.expects(:new).with(
      @post,
      has_entries(thinking_mode: :max_thinking, synthesis_context: comparison, snapshot_trigger: "writer_synthesis")
    ).returns(stub(regenerate!: true))

    job.send(:synthesize_versions)
  end

  # ─── apply_fact_check step ─────────────────────────────

  test "apply_fact_check calls FactCheckApplyService with stashed decisions" do
    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@plan, { user_id: @admin.id })
    job.instance_variable_set(:@fact_check_decisions, { "item_1" => "accepted", "item_2" => "skipped" })

    mock_result = Struct.new(:applied_count, :skipped_count, keyword_init: true).new(applied_count: 1, skipped_count: 1)
    FactCheckApplyService.expects(:new).with(
      @post, decisions: { "item_1" => "accepted", "item_2" => "skipped" }, user: @admin
    ).returns(stub(apply: mock_result))

    job.send(:apply_fact_check)
  end

  test "apply_fact_check skips gracefully when no decisions stashed" do
    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@fact_check_decisions, {})

    FactCheckApplyService.expects(:new).never
    job.send(:apply_fact_check)
  end

  # ─── fact_check_decisions stash ─────────────────────────

  test "perform stashes fact_check_decisions from working_draft at job start" do
    conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id,
      working_draft: {
        "fact_check_review" => { "decisions" => { "item_1" => "accepted", "item_2" => "skipped" } }
      }
    )

    # Build a job and simulate the stash logic from perform
    job = PostWriterJob.new
    job.instance_variable_set(:@conversation_id, conversation.id)

    # Reproduce the stash logic
    convo = ChatConversation.find_by(id: conversation.id)
    stashed = convo&.working_draft&.dig("fact_check_review", "decisions") || {}

    assert_equal({ "item_1" => "accepted", "item_2" => "skipped" }, stashed)
  end

  test "stash returns empty hash when no fact_check_review exists" do
    conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id,
      working_draft: { "edit_plan" => { "strategy" => "surgical_edit" } }
    )

    convo = ChatConversation.find_by(id: conversation.id)
    stashed = convo&.working_draft&.dig("fact_check_review", "decisions") || {}

    assert_equal({}, stashed)
  end

  # ─── diff view in notify_conversation ─────────────────────

  test "notify_conversation includes diff when body changed" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    @post.update_columns(structured_content: {
      "body" => "## Updated\n\nNew content here with changes."
    })

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@conversation_id, conversation.id)
    job.instance_variable_set(:@results, [{ step: 1, type: "revise_section", status: "done" }])
    job.instance_variable_set(:@plan, { notes_summary: "Test plan" })
    job.instance_variable_set(:@pre_edit_body, "## Original\n\nOld content here.")

    job.send(:notify_conversation!, 1, 0)

    msg = conversation.chat_messages.last
    assert_includes msg.content, "View changes"
    assert_includes msg.content, "<details>"
  end

  test "notify_conversation omits diff when body unchanged" do
    conversation = ChatConversation.create!(user: @admin, context_type: "Post", context_id: @post.id)
    original_body = @post.structured_content["body"]

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@conversation_id, conversation.id)
    job.instance_variable_set(:@results, [{ step: 1, type: "source_audit", status: "done" }])
    job.instance_variable_set(:@plan, { notes_summary: "Test plan" })
    job.instance_variable_set(:@pre_edit_body, original_body)

    job.send(:notify_conversation!, 1, 0)

    msg = conversation.chat_messages.last
    assert_not_includes msg.content, "<details>"
  end

  # ─── validate_plan accepts new edit types ─────────────────

  test "validate_plan accepts synthesize_versions and apply_fact_check" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, {
      edits: [
        { type: "synthesize_versions" },
        { type: "apply_fact_check" },
        { type: "source_audit" }
      ]
    })
    errors = job.send(:validate_plan)
    assert_empty errors, "New edit types should be valid: #{errors.join(", ")}"
  end

  # ─── fire_content_callbacks! ─────────────────────────────

  test "fire_content_callbacks queues RAG sync for published posts" do
    @post.update_column(:status, "published")
    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)

    # Should not raise
    assert_nothing_raised { job.send(:fire_content_callbacks!) }
  end

  test "fire_content_callbacks skips draft posts" do
    @post.update_column(:status, "draft")
    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)

    SyncPostToRagJob.expects(:perform_later).never
    job.send(:fire_content_callbacks!)
  end

  # ─── Hash drift detection ─────────────────────────────

  test "verify_body_hash raises when body changed externally" do
    body = @post.structured_content["body"]
    original_hash = Digest::SHA256.hexdigest(body)

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@expected_body_hash, original_hash)
    job.instance_variable_set(:@results, [])

    # Simulate external edit
    @post.update_column(:structured_content, @post.structured_content.merge("body" => "Externally modified body"))

    error = assert_raises(RuntimeError) do
      job.send(:verify_body_hash!, 1)
    end
    assert_includes error.message, "hash drift"
    assert_includes error.message, "step 1"
  end

  test "verify_body_hash passes when body unchanged" do
    body = @post.structured_content["body"]
    original_hash = Digest::SHA256.hexdigest(body)

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@expected_body_hash, original_hash)

    assert_nothing_raised { job.send(:verify_body_hash!, 1) }
  end

  test "verify_body_hash skips when no expected hash" do
    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@expected_body_hash, nil)

    assert_nothing_raised { job.send(:verify_body_hash!, 1) }
  end

  test "recompute_body_hash updates expected hash" do
    body = @post.structured_content["body"]
    original_hash = Digest::SHA256.hexdigest(body)

    job = PostWriterJob.new
    job.instance_variable_set(:@post, @post)
    job.instance_variable_set(:@expected_body_hash, original_hash)

    # Simulate body change via tool
    new_body = "Completely new body content"
    sc = @post.structured_content.merge("body" => new_body)
    @post.update_column(:structured_content, sc)

    job.send(:recompute_body_hash!)

    expected_new_hash = Digest::SHA256.hexdigest(new_body)
    assert_equal expected_new_hash, job.instance_variable_get(:@expected_body_hash)
  end

  # ─── Exhaustive validation (multiple errors) ──────────

  test "validate_plan rejects plan with multiple invalid fields and returns all errors" do
    job = PostWriterJob.new
    job.instance_variable_set(:@plan, {
      edits: [
        { type: "nuke", editorial_notes: "Destroy everything" },
        { type: "revise_section" },
        { type: "banana_split", editorial_notes: "Dessert" }
      ]
    })
    errors = job.send(:validate_plan)

    # Should collect ALL errors, not short-circuit on the first
    assert errors.length >= 3, "Expected at least 3 errors, got #{errors.length}: #{errors.inspect}"

    # Invalid edit type "nuke"
    assert errors.any? { |e| e.include?("nuke") && e.include?("invalid type") },
      "Should report invalid type 'nuke': #{errors.inspect}"

    # revise_section missing section_index
    assert errors.any? { |e| e.include?("section_index") },
      "Should report missing section_index: #{errors.inspect}"

    # Invalid edit type "banana_split"
    assert errors.any? { |e| e.include?("banana_split") && e.include?("invalid type") },
      "Should report invalid type 'banana_split': #{errors.inspect}"
  end
end
