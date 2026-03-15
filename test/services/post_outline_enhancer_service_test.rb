require "test_helper"

class PostOutlineEnhancerServiceTest < ActiveSupport::TestCase
  ORIGINAL_OUTLINE = {
    article_type: "policy_argument",
    hook: "Housing crisis hook",
    closing: "Standard closing",
    sections: [
      { header: "Section One", theme: "housing policy", key_points: ["Key fact 1"], sources: [] },
      { header: "Section Two", theme: "economic impact", key_points: ["Key fact 2"], sources: [] }
    ],
    featured_media_id: nil,
    tweet_embeds: [],
    screenshottable_lines: ["Good pull quote"],
    sounds_like_garry: ["This is what happens when..."]
  }.freeze

  ENHANCED_OUTLINE = {
    article_type: "policy_argument",
    sections: [
      { header: "Section One", theme: "housing policy enhanced", key_points: ["Key fact 1", "New research point"],
        editorial_notes: "Softened tone per feedback" },
      { header: "Section Two", theme: "economic impact", key_points: ["Key fact 2"],
        editorial_notes: "Tightened paragraph per feedback" }
    ]
  }.freeze

  setup do
    @tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/enhance123",
      source_type: :tweet,
      title: "Test tweet for enhancer",
      raw_content: "Housing policy content.",
      published_at: DateTime.new(2026, 1, 15, 12, 0, 0),
      metadata: { tweet_id: "enhance123", author_username: "garrytan" }
    )

    @bundle = ContentBundle.create!(
      root_content_source: @tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    @bundle.content_bundle_items.create!(content_source: @tweet, role: :root, position: 0)

    @post = Post.create!(
      content_bundle: @bundle,
      author: User.garry_tan,
      title: "Enhancer Test Post",
      status: :draft,
      generation_status: :generated,
      visibility: :public,
      outline: ORIGINAL_OUTLINE.deep_stringify_keys
    )
  end

  # ── Basic Enhance ───────────────────────────────────────────

  test "enhance! returns enhanced outline with same structure" do
    service = PostOutlineEnhancerService.new(@post, llm: create_enhancer_mock)
    result = service.enhance!(
      outline: ORIGINAL_OUTLINE,
      feedback: "Soften the tone in section 1",
      research_context: { "key_facts" => ["fact 1"] }
    )

    assert_kind_of Hash, result
    assert_kind_of Hash, result[:enhanced_outline]
    assert_equal "policy_argument", result[:enhanced_outline][:article_type]
    assert_equal 2, result[:enhanced_outline][:sections].length
  end

  test "enhance! returns research_additions from tool calls" do
    service = PostOutlineEnhancerService.new(@post, llm: create_enhancer_mock(with_search: true))
    result = service.enhance!(
      outline: ORIGINAL_OUTLINE,
      feedback: "Clarify the lump of cognition fallacy origin",
      research_context: {}
    )

    assert_kind_of Array, result[:research_additions]
    # research_additions excludes the terminal tool
    assert result[:research_additions].none? { |t| t[:name] == "complete_outline" }
  end

  test "enhance! returns prompt and response" do
    service = PostOutlineEnhancerService.new(@post, llm: create_enhancer_mock)
    result = service.enhance!(
      outline: ORIGINAL_OUTLINE,
      feedback: "Test feedback",
      research_context: {}
    )

    assert_kind_of String, result[:prompt]
    assert_kind_of String, result[:response]
  end

  # ── Fallback Behavior ───────────────────────────────────────

  test "falls back to forced tool_choice when complete_outline not called" do
    # First call returns no tool use, second call (forced) returns the outline
    call_count = 0
    mock_llm = Object.new
    mock_llm.define_singleton_method(:chat) do |**kwargs|
      call_count += 1
      tool_choice = kwargs[:tool_choice]

      if tool_choice&.dig(:name) == "complete_outline"
        # Forced retry — return the terminal tool
        {
          content: "Forced completion",
          tool_use: [{
            id: "forced_1",
            name: "complete_outline",
            input: ENHANCED_OUTLINE.deep_stringify_keys
          }]
        }
      else
        # First call — just return text, no tool use
        { content: "I'll just describe the changes...", tool_use: nil }
      end
    end

    service = PostOutlineEnhancerService.new(@post, llm: mock_llm)
    result = service.enhance!(
      outline: ORIGINAL_OUTLINE,
      feedback: "Test feedback",
      research_context: {}
    )

    assert_not_nil result[:enhanced_outline]
    assert call_count >= 2, "Should have retried with forced tool_choice"
  end

  test "returns original outline when both attempts fail" do
    mock_llm = Object.new
    mock_llm.define_singleton_method(:chat) do |**kwargs|
      { content: "No tool use at all", tool_use: nil }
    end

    service = PostOutlineEnhancerService.new(@post, llm: mock_llm)
    result = service.enhance!(
      outline: ORIGINAL_OUTLINE,
      feedback: "Test feedback",
      research_context: {}
    )

    # Should fall back to original outline
    assert_equal ORIGINAL_OUTLINE[:article_type], result[:enhanced_outline][:article_type]
  end

  # ── Tool Integration ────────────────────────────────────────

  test "search tools are available in the tool loop" do
    service = PostOutlineEnhancerService.new(@post, llm: create_enhancer_mock)
    tool_names = service.tool_classes.map(&:name)

    assert_includes tool_names, "search_knowledge"
    assert_includes tool_names, "search_web"
    assert_includes tool_names, "complete_outline"
  end

  test "max iterations is 3" do
    service = PostOutlineEnhancerService.new(@post, llm: create_enhancer_mock)
    assert_equal 3, service.loop_max_iterations
  end

  private

  def create_enhancer_mock(with_search: false)
    call_count = 0
    mock_llm = Object.new
    mock_llm.define_singleton_method(:chat) do |**kwargs|
      call_count += 1
      tools = kwargs[:tools] || []
      tool_names = tools.map { |t| t[:name] }

      if with_search && call_count == 1
        # First iteration: do a search
        {
          content: "Let me search for that...",
          tool_use: [{
            id: "search_1",
            name: "search_knowledge",
            input: { "query" => "lump of cognition fallacy origin", "limit" => 3 }
          }]
        }
      else
        # Return the terminal tool
        {
          content: "Enhanced the outline based on feedback.",
          tool_use: [{
            id: "complete_1",
            name: "complete_outline",
            input: ENHANCED_OUTLINE.deep_stringify_keys
          }]
        }
      end
    end
    mock_llm
  end
end
