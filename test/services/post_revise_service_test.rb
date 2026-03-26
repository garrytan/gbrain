require "test_helper"

class PostReviseServiceTest < ActiveSupport::TestCase
  WRITE_RESPONSE = {
    title: "Revised Title",
    subtitle: "Revised subtitle",
    tldr: "Revised TL;DR",
    body: "## Revised Body\n\nRevised content with evidence.",
    channels: ["policy"],
    related_links: [],
    call_to_action: { type: "read", text: "Read more" },
    meta: { confidence: "high", confidence_reason: "Strong evidence" }
  }.freeze

  OUTLINE = {
    "hook" => "Test hook",
    "sections" => [
      { "header" => "Section One", "theme" => "housing policy", "key_points" => ["Key fact 1"] },
      { "header" => "Section Two", "theme" => "economic impact", "key_points" => ["Key fact 2"] }
    ],
    "closing" => "Standard closing",
    "article_type" => "policy_argument",
    "featured_media_id" => nil,
    "tweet_embeds" => []
  }.freeze

  RESEARCH_CONTEXT = {
    "prior_takes" => [],
    "related_context" => [],
    "key_facts" => ["California housing crisis affects 12M residents", "Prop 33 failed in 2024"]
  }.freeze

  setup do
    @tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/revise123",
      source_type: :tweet,
      title: "Test tweet for revision",
      raw_content: "Housing policy needs revision based on new data.",
      published_at: DateTime.new(2026, 1, 15, 12, 0, 0),
      metadata: { tweet_id: "revise123", author_username: "garrytan" }
    )

    @bundle = ContentBundle.create!(
      root_content_source: @tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    @bundle.content_bundle_items.create!(
      content_source: @tweet,
      role: :root,
      position: 0
    )

    @post = Post.create!(
      content_bundle: @bundle,
      author: User.garry_tan,
      title: "Original Title",
      subtitle: "Original subtitle",
      status: :draft,
      generation_status: :generated,
      generated_at: 1.hour.ago,
      visibility: :public,
      structured_content: {
        "tldr" => "Original TL;DR",
        "body" => "## Original Body\n\nOriginal content here."
      },
      outline: OUTLINE,
      research_context: RESEARCH_CONTEXT,
      research_briefing: { "sections" => [{ "title" => "Summary", "content" => "Research summary" }] }
    )
  end

  # ── Initialization ──────────────────────────────────────────

  test "always uses Opus model" do
    AnthropicAdapter.expects(:new).with(has_entry(model: AnthropicAdapter::MODEL_OPUS)).returns(stub_everything)
    LlmClient.stubs(:new).returns(stub_everything)
    PostReviseService.new(@post)
  end

  test "raises when post has no content bundle" do
    @post.update!(content_bundle: nil)
    service = PostReviseService.new(@post, llm: create_mock_llm)
    assert_raises(RuntimeError, /content bundle/) { service.revise! }
  end

  test "raises when post has no outline" do
    @post.update!(outline: nil)
    service = PostReviseService.new(@post, llm: create_mock_llm)
    assert_raises(RuntimeError, /outline/) { service.revise! }
  end

  test "raises when post has no structured content body" do
    @post.update!(structured_content: {})
    service = PostReviseService.new(@post, llm: create_mock_llm)
    assert_raises(RuntimeError, /draft/) { service.revise! }
  end

  # ── Quality Upgrade Mode (no feedback) ──────────────────────

  test "quality upgrade skips Phase 1.5 and uses existing outline" do
    mock_llm = create_mock_llm
    service = PostReviseService.new(@post, llm: mock_llm)
    service.revise!

    @post.reload
    assert_equal "generated", @post.generation_status
    assert_equal "Revised Title", @post.title
    # Outline preserved — NOT overwritten
    assert_equal "policy_argument", @post.outline["article_type"]
    assert_equal 2, @post.outline["sections"].length
  end

  test "quality upgrade does not require user_prompt" do
    @post.update!(user_prompt: nil)
    mock_llm = create_mock_llm
    service = PostReviseService.new(@post, llm: mock_llm)
    service.revise!

    @post.reload
    assert_equal "generated", @post.generation_status
  end

  # ── Surgical Revision Mode (with feedback) ──────────────────

  test "with feedback runs Phase 1.5 outline enhancement" do
    @post.update!(user_prompt: "Make the tone more measured")

    enhancer_called = false
    PostOutlineEnhancerService.any_instance.stubs(:enhance!).with do |kwargs|
      enhancer_called = true
      assert_equal "Make the tone more measured", kwargs[:feedback]
      true
    end.returns({
      enhanced_outline: OUTLINE.deep_symbolize_keys,
      research_additions: [],
      prompt: "system prompt",
      response: "Enhanced outline"
    })

    mock_llm = create_mock_llm
    service = PostReviseService.new(@post, llm: mock_llm)
    service.revise!

    assert enhancer_called, "PostOutlineEnhancerService should be called when feedback is present"
    @post.reload
    assert_equal "generated", @post.generation_status
  end

  # ── Content Preservation ────────────────────────────────────

  test "preserves outline after revision" do
    mock_llm = create_mock_llm
    PostReviseService.new(@post, llm: mock_llm).revise!

    @post.reload
    assert_equal "policy_argument", @post.outline["article_type"]
    assert_equal 2, @post.outline["sections"].length
    assert_equal "Section One", @post.outline["sections"][0]["header"]
  end

  test "preserves research_context after revision" do
    mock_llm = create_mock_llm
    PostReviseService.new(@post, llm: mock_llm).revise!

    @post.reload
    assert_equal RESEARCH_CONTEXT["key_facts"], @post.research_context["key_facts"]
  end

  test "preserves research_briefing after revision" do
    mock_llm = create_mock_llm
    PostReviseService.new(@post, llm: mock_llm).revise!

    @post.reload
    assert_equal "Summary", @post.research_briefing["sections"][0]["title"]
  end

  test "updates title subtitle and structured_content" do
    mock_llm = create_mock_llm
    PostReviseService.new(@post, llm: mock_llm).revise!

    @post.reload
    assert_equal "Revised Title", @post.title
    assert_equal "Revised subtitle", @post.subtitle
    assert_includes @post.structured_content["body"], "Revised content"
  end

  # ── Status Preservation ─────────────────────────────────────

  test "preserves published status" do
    @post.update!(status: :published)
    mock_llm = create_mock_llm
    PostReviseService.new(@post, llm: mock_llm).revise!

    @post.reload
    assert_equal "published", @post.status
    assert_equal "generated", @post.generation_status
  end

  test "preserves draft status" do
    @post.update!(status: :draft)
    mock_llm = create_mock_llm
    PostReviseService.new(@post, llm: mock_llm).revise!

    @post.reload
    assert_equal "draft", @post.status
  end

  # ── PostVersion Snapshots ───────────────────────────────────

  test "creates PostVersion before overwriting" do
    assert_difference "PostVersion.count", 1 do
      PostReviseService.new(@post, llm: create_mock_llm).revise!
    end

    version = @post.post_versions.last
    assert_equal "regeneration", version.snapshot_trigger
    assert_equal "Original Title", version.title
  end

  test "does not create version on first generation" do
    @post.update!(generated_at: nil)

    assert_no_difference "PostVersion.count" do
      PostReviseService.new(@post, llm: create_mock_llm).revise!
    end
  end

  # ── Error Handling ──────────────────────────────────────────

  test "sets failed status on LLM error" do
    error_llm = Object.new
    error_llm.define_singleton_method(:chat) do |**kwargs|
      raise "LLM API error"
    end

    service = PostReviseService.new(@post, llm: error_llm)
    assert_raises(RuntimeError) { service.revise! }

    @post.reload
    assert_equal "failed", @post.generation_status
    assert_nil @post.async_job_type
  end

  # ── Prompt Builder Integration ──────────────────────────────

  test "passes revise_context to PostPromptBuilder" do
    revise_context_received = nil
    PostPromptBuilder.any_instance.stubs(:build).returns("test prompt")
    PostPromptBuilder.any_instance.stubs(:source_index).returns([])

    original_init = PostPromptBuilder.instance_method(:initialize)
    PostPromptBuilder.define_method(:initialize) do |*args, **kwargs|
      revise_context_received = kwargs[:revise_context]
      original_init.bind(self).call(*args, **kwargs)
    end

    mock_llm = create_mock_llm
    PostReviseService.new(@post, llm: mock_llm).revise!

    assert_not_nil revise_context_received
    assert_equal "Original Title", revise_context_received[:prior_title]
    assert_equal "Original subtitle", revise_context_received[:prior_subtitle]
    assert_includes revise_context_received[:prior_body], "Original content"
  ensure
    # Restore original initialize
    PostPromptBuilder.define_method(:initialize, original_init) if original_init
  end

  # ── auto_regenerate_x_thread! ──────────────────────────────

  test "auto_regenerate_x_thread supersedes with revision reason" do
    @post.update!(status: :published)
    mock_llm = create_mock_llm
    PostReviseService.new(@post, llm: mock_llm).revise!

    x_thread = @post.x_threads.last
    assert_not_nil x_thread, "Expected an XThread to be created"
    assert_equal "generating", x_thread.generation_status

    assert_equal "auto", x_thread.posting_mode
  end

  # ── Processing Run ──────────────────────────────────────────

  test "records processing run phases" do
    run = ProcessingRun.start!(
      job_id: SecureRandom.uuid,
      job_type: "PostRegenerationJob",
      post: @post,
      content_bundle: @bundle
    )

    mock_llm = create_mock_llm
    PostReviseService.new(@post, llm: mock_llm, processing_run: run).revise!

    run.reload
    assert_not_nil run.phase_2_started_at
    assert_not_nil run.phase_2_completed_at
    assert_not_nil run.generation_prompt
    assert_not_nil run.generation_response
  end

  # ── Pathological Cases ──────────────────────────────────────

  test "PostOutlineEnhancerService raising error marks post as failed" do
    @post.update!(user_prompt: "Rewrite with more evidence")

    PostOutlineEnhancerService.any_instance.stubs(:enhance!).raises(StandardError.new("Enhancer timeout"))

    service = PostReviseService.new(@post, llm: create_mock_llm)
    assert_raises(StandardError, /Enhancer timeout/) { service.revise! }

    @post.reload
    assert_equal "failed", @post.generation_status
    assert_nil @post.async_job_type
  end

  test "empty outline sections array still works" do
    empty_sections_outline = OUTLINE.merge("sections" => [])
    @post.update!(outline: empty_sections_outline, user_prompt: nil)

    mock_llm = create_mock_llm
    service = PostReviseService.new(@post, llm: mock_llm)
    service.revise!

    @post.reload
    assert_equal "generated", @post.generation_status
    assert_equal [], @post.outline["sections"]
  end

  test "nil research_context AND nil research_briefing simultaneously" do
    @post.update!(research_context: nil, research_briefing: nil, user_prompt: nil)

    mock_llm = create_mock_llm
    service = PostReviseService.new(@post, llm: mock_llm)
    service.revise!

    @post.reload
    assert_equal "generated", @post.generation_status
    assert_nil @post.research_context
    assert_nil @post.research_briefing
  end

  private

  def create_mock_llm
    mock_llm = Object.new
    mock_llm.define_singleton_method(:chat) do |**kwargs|
      tools = kwargs[:tools] || []
      tool_names = tools.map { |t| t[:name] }

      if tool_names.include?("create_post")
        {
          content: "",
          tool_use: [{
            name: "create_post",
            input: WRITE_RESPONSE.deep_stringify_keys
          }]
        }
      else
        raise "Unexpected tool call in revise service: #{tool_names.inspect}"
      end
    end
    mock_llm
  end
end
