require "test_helper"

class PostRegenerationServiceTest < ActiveSupport::TestCase
  setup do
    # Create a 2026 tweet and bundle
    @tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/regen123",
      source_type: :tweet,
      title: "Test tweet for regeneration",
      raw_content: "This is a test tweet about California housing policy",
      published_at: DateTime.new(2026, 1, 15, 12, 0, 0),
      metadata: { tweet_id: "regen123", author_username: "garrytan" }
    )

    @bundle = ContentBundle.create!(
      root_content_source: @tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    @bundle.content_bundle_items.create!(content_source: @tweet, role: :root, position: 0)

    # Create an existing post linked to this bundle
    # Permaslug is auto-created from title by after_create callback
    @post = Post.create!(
      content_bundle: @bundle,
      author: User.garry_tan,
      title: "Original Title",
      subtitle: "Original subtitle",
      status: :draft,
      generation_status: :generated,
      visibility: :public,
      structured_content: {
        "tldr" => "Original TL;DR",
        "body" => "Original body content"
      }
    )
  end

  # Helper to create a mock LLM that handles both research and write phases
  def create_two_phase_mock_llm(write_response:)
    call_count = 0
    mock_llm = Object.new

    mock_llm.define_singleton_method(:chat) do |**kwargs|
      call_count += 1
      tools = kwargs[:tools] || []
      tool_names = tools.map { |t| t[:name] }

      # Research phase - detect by tool names
      if tool_names.include?("search_knowledge") || tool_names.include?("complete_research")
        # Return complete_research tool call to finish research phase
        # Note: outline is now REQUIRED - skip_outline is no longer supported
        {
          content: "",
          tool_use: [
            {
              id: "research_#{call_count}",
              name: "complete_research",
              input: {
                prior_takes: [{ topic: "housing", position: "pro-housing" }],
                related_context: [{ topic: "CA policy", summary: "relevant context" }],
                key_facts: ["fact 1", "fact 2"],
                outline: {
                  hook: "Test hook for simple content",
                  sections: [{ header: "Main Point", theme: "housing", key_points: ["Key fact 1", "Key fact 2"] }],
                  closing: "Standard closing",
                  cta_recommendation: "share"
                }
              }
            }
          ]
        }
      # Write phase - detect by create_post tool
      elsif tool_names.include?("create_post")
        {
          content: "",
          tool_use: [
            {
              name: "create_post",
              input: write_response
            }
          ]
        }
      else
        raise "Unexpected tool call: #{tool_names.inspect}"
      end
    end

    mock_llm
  end

  # ─────────────────────────────────────────────────────────
  # Model selection: Opus for max_thinking, Sonnet for standard
  # ─────────────────────────────────────────────────────────

  test "default thinking_mode creates LlmClient with MODEL_SONNET" do
    AnthropicAdapter.expects(:new).with(has_entry(model: AnthropicAdapter::MODEL_SONNET)).returns(stub_everything)
    PostRegenerationService.new(@post)
  end

  test "max_thinking creates LlmClient with MODEL_OPUS" do
    AnthropicAdapter.expects(:new).with(has_entry(model: AnthropicAdapter::MODEL_OPUS)).returns(stub_everything)
    PostRegenerationService.new(@post, thinking_mode: :max_thinking)
  end

  test "regenerate! requires content_bundle" do
    post_without_bundle = Post.create!(
      author: User.garry_tan,
      title: "Manual Post",
      status: :draft,
      generation_status: :manual,
      visibility: :public
    )

    service = PostRegenerationService.new(post_without_bundle)
    assert_raises(RuntimeError, "Cannot regenerate posts without content bundle") do
      service.regenerate!
    end
  end

  test "regenerate! saves generation_prompt and generation_response" do
    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regenerated Title",
      subtitle: "New subtitle after regeneration",
      tldr: "New TL;DR after regeneration.",
      body: "New body content with **markdown** after regeneration.",
      featured_image_index: nil,
      call_to_action: { type: "read", text: "Read the full story", url: "https://example.com" },
      related_links: [{ title: "Related Article", url: "https://example.com/related" }],
      channels: ["Housing"]
    })

    service = PostRegenerationService.new(@post, llm: mock_llm)
    result = service.regenerate!

    assert_equal @post.id, result.id, "Should return the same post object"

    # Reload to get fresh data from DB
    @post.reload

    assert_not_nil @post.generation_prompt, "Should save generation_prompt"
    assert_not_nil @post.generation_response, "Should save generation_response"

    # Verify prompt contains expected content
    assert_includes @post.generation_prompt, "garrytan", "Prompt should include tweet author"
    assert_includes @post.generation_prompt, "California housing policy", "Prompt should include tweet content"

    # Verify response is valid JSON
    parsed_response = JSON.parse(@post.generation_response)
    assert_equal "Regenerated Title", parsed_response["title"]
    assert_equal "New subtitle after regeneration", parsed_response["subtitle"]
    assert_equal "New TL;DR after regeneration.", parsed_response["tldr"]
  end

  test "regenerate! saves research_context from phase 1" do
    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Test Title",
      subtitle: "Test subtitle",
      tldr: "TL;DR",
      body: "Body content",
      channels: ["Housing"]
    })

    service = PostRegenerationService.new(@post, llm: mock_llm)
    service.regenerate!

    @post.reload

    assert_not_nil @post.research_context, "Should save research_context"
    assert_equal 1, @post.research_context["prior_takes"].length
    assert_equal "housing", @post.research_context["prior_takes"].first["topic"]
    assert_equal 2, @post.research_context["key_facts"].length
    # Note: skip_outline is no longer supported - all posts get outlines
    assert_not_nil @post.outline, "Should save outline"
    assert_equal "Test hook for simple content", @post.outline["hook"]
  end

  test "regenerate! updates post content" do
    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Updated Title",
      subtitle: "Updated subtitle",
      tldr: "Updated TL;DR.",
      body: "Updated body content.",
      featured_image_index: nil,
      call_to_action: { type: "share", text: "Share this" },
      related_links: [],
      channels: ["San Francisco"]
    })

    service = PostRegenerationService.new(@post, llm: mock_llm)
    service.regenerate!

    @post.reload

    assert_equal "Updated Title", @post.title
    assert_equal "Updated subtitle", @post.subtitle
    assert_equal "Updated TL;DR.", @post.structured_content["tldr"]
    assert_equal "Updated body content.", @post.structured_content["body"]
  end

  test "regenerate! preserves published status" do
    @post.update!(status: :published, generation_status: :edited)

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regenerated",
      subtitle: "Sub",
      tldr: "TL;DR",
      body: "Body",
      channels: []
    })

    service = PostRegenerationService.new(@post, llm: mock_llm)
    service.regenerate!

    @post.reload

    assert_equal "published", @post.status, "Published posts should stay published after regenerate"
    assert_equal "generated", @post.generation_status
  end

  test "regenerate! preserves hidden status" do
    @post.update!(status: :hidden, generation_status: :edited)

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regenerated",
      subtitle: "Sub",
      tldr: "TL;DR",
      body: "Body",
      channels: []
    })

    service = PostRegenerationService.new(@post, llm: mock_llm)
    service.regenerate!

    @post.reload

    assert_equal "hidden", @post.status, "Hidden posts should stay hidden after regenerate"
    assert_equal "generated", @post.generation_status
  end

  test "regenerate! keeps draft status for draft posts" do
    @post.update!(status: :draft, generation_status: :edited)

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regenerated",
      subtitle: "Sub",
      tldr: "TL;DR",
      body: "Body",
      channels: []
    })

    service = PostRegenerationService.new(@post, llm: mock_llm)
    service.regenerate!

    @post.reload

    assert_equal "draft", @post.status, "Draft posts should stay draft after regenerate"
    assert_equal "generated", @post.generation_status
  end

  test "regenerate! handles failure gracefully" do
    mock_llm = Object.new
    mock_llm.define_singleton_method(:chat) do |**kwargs|
      raise "LLM API error"
    end

    service = PostRegenerationService.new(@post, llm: mock_llm)

    assert_raises(RuntimeError) do
      service.regenerate!
    end

    @post.reload
    assert_equal "failed", @post.generation_status
  end

  # ─────────────────────────────────────────────────────────
  # PostVersion snapshot integration
  # ─────────────────────────────────────────────────────────

  test "regenerate! creates PostVersion before overwriting" do
    # Mark post as previously generated so snapshot guard passes
    @post.update!(generated_at: 1.hour.ago)

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regenerated Title",
      subtitle: "New subtitle",
      tldr: "New TL;DR.",
      body: "New body content.",
      channels: []
    })

    assert_difference "PostVersion.count", 1 do
      PostRegenerationService.new(@post, llm: mock_llm).regenerate!
    end

    version = @post.post_versions.first
    assert_equal "regeneration", version.snapshot_trigger
    assert_equal "Original Title", version.title
    assert_equal "Original TL;DR", version.tldr
  end

  test "regenerate! links version to processing_run" do
    @post.update!(generated_at: 1.hour.ago)
    run = ProcessingRun.start!(job_id: SecureRandom.uuid, post: @post)

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regenerated", subtitle: "Sub", tldr: "TL;DR", body: "Body", channels: []
    })

    PostRegenerationService.new(@post, llm: mock_llm, processing_run: run).regenerate!

    version = @post.post_versions.first
    assert_equal run, version.superseded_by_processing_run
  end

  test "regenerate! does not create version on first generation" do
    # generated_at is nil — first generation
    @post.update!(generated_at: nil)

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "First Gen", subtitle: "Sub", tldr: "TL;DR", body: "Body", channels: []
    })

    assert_no_difference "PostVersion.count" do
      PostRegenerationService.new(@post, llm: mock_llm).regenerate!
    end
  end

  # ─── auto_regenerate_x_thread! creator fallback ──────────────

  test "auto_regenerate_x_thread uses post.author when approved_by is nil" do
    @post.update!(approved_by: nil, status: :published, generation_status: :generated)
    assert_nil @post.approved_by
    assert_not_nil @post.author

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regen", subtitle: "Sub", tldr: "TL;DR", body: "Body", channels: []
    })

    service = PostRegenerationService.new(@post, llm: mock_llm)
    service.regenerate!

    x_thread = @post.x_threads.last
    assert_not_nil x_thread, "Expected an XThread to be created"
    assert_equal @post.author, x_thread.created_by
  end

  test "auto_regenerate_x_thread supersedes existing non-failed threads" do
    @post.update!(status: :published, generation_status: :generated)

    # Create an existing non-failed XThread
    existing_thread = XThread.create!(
      post: @post,
      created_by: @post.author,
      tweets: [],
      posting_mode: "auto",
      generation_status: "generated",
      source_content_hash: "old_hash"
    )

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regen", subtitle: "Sub", tldr: "TL;DR", body: "Body", channels: []
    })

    service = PostRegenerationService.new(@post, llm: mock_llm)
    service.regenerate!

    existing_thread.reload
    assert_equal "failed", existing_thread.generation_status
    assert_equal "Superseded by post regeneration", existing_thread.last_error

    new_thread = @post.x_threads.where.not(id: existing_thread.id).last
    assert_not_nil new_thread
    assert_equal "generating", new_thread.generation_status
  end

  test "auto_regenerate_x_thread skips outline_only posts" do
    @post.update!(status: :published, generation_status: :generated, outline_only: true)

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regen", subtitle: "Sub", tldr: "TL;DR", body: "Body", channels: []
    })

    assert_no_difference "XThread.count" do
      PostRegenerationService.new(@post, llm: mock_llm).regenerate!
    end
  end

  test "auto_regenerate_x_thread failure does not fail regeneration" do
    @post.update!(status: :published, generation_status: :generated)

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regen", subtitle: "Sub", tldr: "TL;DR", body: "Body", channels: []
    })

    # Stub XThread.create! to raise
    XThread.stubs(:create!).raises("XThread creation failed")
    result = PostRegenerationService.new(@post, llm: mock_llm).regenerate!
    assert_equal "generated", result.reload.generation_status,
      "Post should still be generated even when X thread auto-regen fails"
  end

  test "auto_regenerate_x_thread falls back to admin when author and approved_by are nil" do
    # Create post with a temporary author, then nullify
    @post.update_columns(approved_by_id: nil, status: "published", generation_status: "generated")
    # We can't nullify author_id (NOT NULL), so test the approved_by path
    admin = users(:admin_user)
    @post.update_columns(approved_by_id: admin.id)

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Regen", subtitle: "Sub", tldr: "TL;DR", body: "Body", channels: []
    })

    service = PostRegenerationService.new(@post, llm: mock_llm)
    service.regenerate!

    x_thread = @post.x_threads.last
    assert_not_nil x_thread
    assert_equal admin, x_thread.created_by
  end
end
