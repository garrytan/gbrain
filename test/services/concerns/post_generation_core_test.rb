require "test_helper"

class PostGenerationCoreTest < ActiveSupport::TestCase
  # Test harness class that includes the concern
  class TestHarness
    include PostGenerationCore

    attr_accessor :bundle, :post, :llm

    def initialize(bundle:, post: nil, llm: nil)
      @bundle = bundle
      @post = post
      @llm = llm
    end
  end

  setup do
    @bundle = content_bundles(:thread_bundle)
    @post = posts(:multi_bundle_post)
    @harness = TestHarness.new(bundle: @bundle, post: @post, llm: stub("llm"))
  end

  # ─────────────────────────────────────────────────────────
  # normalize_outline
  # ─────────────────────────────────────────────────────────

  test "normalize_outline passes through a Hash unchanged" do
    outline = { sections: [{ header: "Section 1" }], hook: "Great hook" }
    result = @harness.send(:normalize_outline, outline)
    assert_equal outline, result
  end

  test "normalize_outline parses a JSON string into a Hash" do
    outline_hash = { "sections" => [{ "header" => "Section 1" }], "hook" => "Great hook" }
    json_string = JSON.generate(outline_hash)

    result = @harness.send(:normalize_outline, json_string)

    assert_instance_of Hash, result
    assert_equal [{ "header" => "Section 1" }], result["sections"]
    assert_equal "Great hook", result["hook"]
  end

  test "normalize_outline returns nil for non-JSON string" do
    result = @harness.send(:normalize_outline, "not valid json at all")
    assert_nil result
  end

  test "normalize_outline passes through nil" do
    result = @harness.send(:normalize_outline, nil)
    assert_nil result
  end

  test "normalize_outline handles extra trailing brace from LLM stringification" do
    # LLM sometimes leaks an extra } from the enclosing complete_research input
    outline_hash = { "article_type" => "policy_argument", "hook" => "Great hook", "sections" => [], "featured_media_id" => 123 }
    json_with_extra_brace = JSON.generate(outline_hash) + "}"

    result = @harness.send(:normalize_outline, json_with_extra_brace)

    assert_instance_of Hash, result
    assert_equal "policy_argument", result["article_type"]
    assert_equal 123, result["featured_media_id"]
  end

  test "normalize_outline handles multiple extra trailing braces" do
    outline_hash = { "hook" => "Hook", "sections" => [] }
    json_with_extra_braces = JSON.generate(outline_hash) + "}}"

    result = @harness.send(:normalize_outline, json_with_extra_braces)

    assert_instance_of Hash, result
    assert_equal "Hook", result["hook"]
  end

  test "normalize_outline extracts JSON from text-prefixed string" do
    outline_hash = { "article_type" => "policy_argument", "hook" => "Great hook", "sections" => [] }
    prefixed_string = "Here is the outline:\n#{JSON.generate(outline_hash)}"

    result = @harness.send(:normalize_outline, prefixed_string)

    assert_instance_of Hash, result
    assert_equal "policy_argument", result["article_type"]
    assert_equal "Great hook", result["hook"]
  end

  test "normalize_outline sends Sentry warning when outline is truly unparseable" do
    sentry_mock = mock("Sentry")
    sentry_mock.expects(:capture_message).with(
      "Outline discarded: unparseable string",
      has_entries(level: :warning)
    ).once

    # Temporarily replace Sentry constant
    Object.const_set(:Sentry, sentry_mock) unless defined?(Sentry)
    original_sentry = Sentry if defined?(Sentry) && Sentry != sentry_mock
    Object.send(:remove_const, :Sentry) if original_sentry
    Object.const_set(:Sentry, sentry_mock)

    begin
      result = @harness.send(:normalize_outline, "totally invalid not json at all")
      assert_nil result
    ensure
      Object.send(:remove_const, :Sentry)
      Object.const_set(:Sentry, original_sentry) if original_sentry
    end
  end

  # ─────────────────────────────────────────────────────────
  # build_research_context
  # ─────────────────────────────────────────────────────────

  test "build_research_context returns expected keys" do
    research = {
      prior_takes: [{ topic: "housing", position: "pro-YIMBY" }],
      related_context: [{ topic: "SF policy", summary: "Housing crisis" }],
      key_facts: ["Fact 1", "Fact 2"],
      tool_log: [{ tool: "search_knowledge", input: { query: "test" } }],
      research_prompt: "Research prompt text",
      research_response: "{ \"result\": \"success\" }"
    }

    result = @harness.send(:build_research_context, research)

    assert result.key?("prior_takes")
    assert result.key?("related_context")
    assert result.key?("key_facts")
    assert result.key?("tool_log")
    assert result.key?("research_prompt")
    assert result.key?("research_response")
    assert_equal [{ topic: "housing", position: "pro-YIMBY" }], result["prior_takes"]
  end

  # ─────────────────────────────────────────────────────────
  # build_outline_data
  # ─────────────────────────────────────────────────────────

  test "build_outline_data returns expected keys" do
    outline = {
      hook: "Attention-grabbing hook",
      featured_media_id: 123,
      featured_media_rationale: "Best image available",
      tweet_embeds: [{ tweet_url: "https://x.com/user/status/123", mode: "compact" }],
      sections: [{ header: "Section 1", theme: "Theme 1", key_points: ["Point 1"] }],
      closing: "Powerful closing",
      cta_recommendation: "read"
    }

    result = @harness.send(:build_outline_data, outline)

    assert result.key?("hook")
    assert result.key?("featured_media_id")
    assert result.key?("featured_media_rationale")
    assert result.key?("tweet_embeds")
    assert result.key?("sections")
    assert result.key?("closing")
    assert result.key?("cta_recommendation")
    assert_equal "Attention-grabbing hook", result["hook"]
    assert_equal 123, result["featured_media_id"]
  end

  test "build_outline_data returns nil when outline is nil" do
    result = @harness.send(:build_outline_data, nil)
    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # build_structured_content
  # ─────────────────────────────────────────────────────────

  test "build_structured_content returns expected keys" do
    structured = {
      tldr: "TL;DR summary",
      body: "Article body content",
      call_to_action: { type: "read", text: "Read more", url: "https://example.com" },
      related_links: [{ title: "Link 1", url: "https://example.com/1" }],
      channels: ["Housing", "Politics"],
      read_time_minutes: 5,
      meta: { confidence: "high", confidence_reason: "Good source material" }
    }

    result = @harness.send(:build_structured_content, structured)

    assert result.key?("tldr")
    assert result.key?("body")
    assert result.key?("call_to_action")
    assert result.key?("related_links")
    assert result.key?("channels")
    assert result.key?("read_time_minutes")
    assert result.key?("meta")
    assert_equal "TL;DR summary", result["tldr"]
  end

  test "build_structured_content includes featured_media_id from outline" do
    structured = { body: "Content", channels: ["Test"] }
    outline = { featured_media_id: 456 }

    result = @harness.send(:build_structured_content, structured, outline: outline)

    assert_equal 456, result["featured_media_id"]
  end

  test "build_structured_content works without outline" do
    structured = { body: "Content", channels: ["Test"] }

    result = @harness.send(:build_structured_content, structured)

    refute result.key?("featured_media_id")
  end

  # ─────────────────────────────────────────────────────────
  # apply_tweet_embed_modes
  # ─────────────────────────────────────────────────────────

  test "apply_tweet_embed_modes adds compact suffix to planned compact tweets" do
    body = "Check out this tweet:\n\n{{tweet:https://x.com/garrytan/status/123456789}}\n\nGreat content!"
    tweet_embeds = [{ tweet_url: "https://x.com/garrytan/status/123456789", mode: "compact" }]

    result = @harness.send(:apply_tweet_embed_modes, body, tweet_embeds)

    assert_includes result, "{{tweet:https://x.com/garrytan/status/123456789|compact}}"
  end

  test "apply_tweet_embed_modes keeps expanded tweets as-is" do
    body = "Check out this tweet:\n\n{{tweet:https://x.com/garrytan/status/123456789|compact}}\n\nGreat content!"
    tweet_embeds = [{ tweet_url: "https://x.com/garrytan/status/123456789", mode: "expanded" }]

    result = @harness.send(:apply_tweet_embed_modes, body, tweet_embeds)

    # Should remove compact suffix since mode is expanded
    assert_includes result, "{{tweet:https://x.com/garrytan/status/123456789}}"
    refute_includes result, "|compact"
  end

  test "apply_tweet_embed_modes normalizes twitter.com to x.com" do
    body = "{{tweet:https://twitter.com/garrytan/status/123456789}}"
    tweet_embeds = [{ tweet_url: "https://x.com/garrytan/status/123456789", mode: "compact" }]

    result = @harness.send(:apply_tweet_embed_modes, body, tweet_embeds)

    assert_includes result, "|compact"
  end

  test "apply_tweet_embed_modes handles multiple tweets" do
    body = "{{tweet:https://x.com/user1/status/111}}\n\n{{tweet:https://x.com/user2/status/222}}"
    tweet_embeds = [
      { tweet_url: "https://x.com/user1/status/111", mode: "compact" },
      { tweet_url: "https://x.com/user2/status/222", mode: "expanded" }
    ]

    result = @harness.send(:apply_tweet_embed_modes, body, tweet_embeds)

    assert_includes result, "{{tweet:https://x.com/user1/status/111|compact}}"
    assert_includes result, "{{tweet:https://x.com/user2/status/222}}"
  end

  test "apply_tweet_embed_modes returns body unchanged if no tweet_embeds" do
    body = "Just some text {{tweet:https://x.com/user/status/123}}"

    result = @harness.send(:apply_tweet_embed_modes, body, nil)
    assert_equal body, result

    result = @harness.send(:apply_tweet_embed_modes, body, [])
    assert_equal body, result
  end

  test "apply_tweet_embed_modes handles string keys" do
    body = "{{tweet:https://x.com/user/status/123}}"
    tweet_embeds = [{ "tweet_url" => "https://x.com/user/status/123", "mode" => "compact" }]

    result = @harness.send(:apply_tweet_embed_modes, body, tweet_embeds)

    assert_includes result, "|compact"
  end

  # ─────────────────────────────────────────────────────────
  # attach_featured_image
  # ─────────────────────────────────────────────────────────

  test "attach_featured_image returns early for nil media_id" do
    # Should not raise or do anything
    assert_nothing_raised { @harness.send(:attach_featured_image, @post, nil) }
    assert_nothing_raised { @harness.send(:attach_featured_image, @post, "not_an_integer") }
  end

  test "attach_featured_image logs warning for non-existent media" do
    # Should log warning but not raise
    assert_nothing_raised { @harness.send(:attach_featured_image, @post, 999999999) }
  end

  test "attach_featured_image rejects media from different bundle" do
    # Create a media record in a different bundle
    other_source = ContentSource.create!(
      source_type: :article,
      source_url: "https://example.com/other-article-#{SecureRandom.hex(4)}",
      title: "Other article",
      raw_content: "content"
    )
    other_bundle = ContentBundle.create!(
      bundle_type: "thread",
      root_content_source: other_source,
      post_worthy: true,
      worthiness_evaluated_at: Time.current
    )
    other_bundle.content_bundle_items.create!(
      content_source: other_source,
      role: :linked_article,
      position: 1
    )
    other_media = other_source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )
    # Attach a file so displayable_as_image? returns true
    other_media.file.attach(
      io: StringIO.new("fake image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # Post belongs to a different bundle
    post = Post.create!(
      title: "Test Post",
      author: users(:admin_user),
      status: :draft,
      content_bundle: @bundle
    )

    @harness.send(:attach_featured_image, post, other_media.id)

    assert_nil post.featured_content_media_id, "Should not attach media from a different bundle"
  end

  test "attach_featured_image accepts media from same bundle" do
    # Create a media in the test bundle
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/test/status/same_bundle_#{SecureRandom.hex(4)}",
      title: "Same bundle source",
      raw_content: "test"
    )
    @bundle.content_bundle_items.create!(
      content_source: source,
      role: :root,
      position: 1
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )
    media.file.attach(
      io: StringIO.new("fake image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    post = Post.create!(
      title: "Test Post",
      author: users(:admin_user),
      status: :draft,
      content_bundle: @bundle
    )

    @harness.send(:attach_featured_image, post, media.id)

    assert_equal media.id, post.featured_content_media_id, "Should attach media from same bundle"
  end

  test "attach_featured_image bypasses bundle validation when post has no bundle" do
    # Create a media record (not in any bundle)
    source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "uploaded://#{SecureRandom.uuid}",
      title: "Uploaded image",
      raw_content: "content"
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )
    media.file.attach(
      io: StringIO.new("fake image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    # Post with no bundle (manual post)
    post = Post.create!(
      title: "Manual Post",
      author: users(:admin_user),
      status: :draft,
      content_bundle: nil
    )

    @harness.send(:attach_featured_image, post, media.id)

    assert_equal media.id, post.featured_content_media_id, "Should attach without bundle validation for manual posts"
  end

  # ─────────────────────────────────────────────────────────
  # save_channel_classifications
  # ─────────────────────────────────────────────────────────

  test "save_channel_classifications creates classifications for valid channels" do
    # Create a test channel
    channel = channels(:housing)

    initial_count = @post.post_classifications.count
    @harness.send(:save_channel_classifications, @post, [channel.name])

    assert_equal initial_count + 1, @post.post_classifications.count
    assert @post.post_classifications.where(channel: channel).exists?
  end

  test "save_channel_classifications skips unknown channels" do
    initial_count = @post.post_classifications.count
    @harness.send(:save_channel_classifications, @post, ["NonexistentChannel123"])

    assert_equal initial_count, @post.post_classifications.count
  end

  test "save_channel_classifications removes old classifications when replace is true" do
    # Use a fresh post without existing classifications
    post = posts(:draft_post)
    post.post_classifications.destroy_all

    housing = channels(:housing)
    safety = channels(:public_safety)
    post.post_classifications.create!(channel: housing, confidence: 1.0, inherited: false)
    assert_equal 1, post.post_classifications.count

    # Replace with a different channel - old one should be removed
    @harness.send(:save_channel_classifications, post, [safety.name], replace: true)

    assert_equal 1, post.post_classifications.count
    assert post.post_classifications.where(channel: safety).exists?
    refute post.post_classifications.where(channel: housing).exists?
  end

  test "save_channel_classifications handles blank channel_names" do
    initial_count = @post.post_classifications.count
    @harness.send(:save_channel_classifications, @post, nil)
    @harness.send(:save_channel_classifications, @post, [])

    assert_equal initial_count, @post.post_classifications.count
  end

  # ─────────────────────────────────────────────────────────
  # ARTICLE_TYPES constant
  # ─────────────────────────────────────────────────────────

  test "ARTICLE_TYPES contains all eight article types" do
    assert_equal %w[
      policy_argument community_defense tech_vision profile_piece
      expose_accountability character_study data_demolition satire_creative
    ], PostGenerationCore::ARTICLE_TYPES
  end

  test "ARTICLE_TYPES is frozen" do
    assert PostGenerationCore::ARTICLE_TYPES.frozen?
  end

  test "DEFAULT_ARTICLE_TYPE is policy_argument" do
    assert_equal "policy_argument", PostGenerationCore::DEFAULT_ARTICLE_TYPE
  end

  # ─────────────────────────────────────────────────────────
  # build_outline_data — article_type + screenshottable_lines
  # ─────────────────────────────────────────────────────────

  test "build_outline_data includes article_type" do
    outline = {
      hook: "Hook",
      sections: [{ header: "S1" }],
      closing: "Closing",
      article_type: "community_defense"
    }
    result = @harness.send(:build_outline_data, outline)
    assert_equal "community_defense", result["article_type"]
  end

  test "build_outline_data defaults article_type to policy_argument when absent" do
    outline = {
      hook: "Hook",
      sections: [{ header: "S1" }],
      closing: "Closing"
    }
    result = @harness.send(:build_outline_data, outline)
    assert_equal "policy_argument", result["article_type"]
  end

  test "build_outline_data includes screenshottable_lines" do
    outline = {
      hook: "Hook",
      sections: [{ header: "S1" }],
      closing: "Closing",
      screenshottable_lines: ["That's not a policy failure. That's an expulsion order."]
    }
    result = @harness.send(:build_outline_data, outline)
    assert_equal ["That's not a policy failure. That's an expulsion order."], result["screenshottable_lines"]
  end

  test "build_outline_data handles nil screenshottable_lines" do
    outline = { hook: "Hook", sections: [], closing: "End" }
    result = @harness.send(:build_outline_data, outline)
    assert_nil result["screenshottable_lines"]
  end

  # ─────────────────────────────────────────────────────────
  # generation_tool
  # ─────────────────────────────────────────────────────────

  test "generation_tool returns valid tool definition" do
    tool = @harness.send(:generation_tool)

    assert_equal "create_post", tool[:name]
    assert tool[:description].present?
    assert tool[:input_schema].present?
    assert_includes tool[:input_schema][:required], "title"
    assert_includes tool[:input_schema][:required], "body"
    assert_includes tool[:input_schema][:required], "channels"
  end

  # ─────────────────────────────────────────────────────────
  # generate_with_tool_use (Phase 2 retry logic)
  # ─────────────────────────────────────────────────────────

  test "generate_with_tool_use retries with forced tool_choice when model skips create_post with auto tool_choice" do
    mock_llm = mock("llm")
    harness = TestHarness.new(bundle: @bundle, post: @post, llm: mock_llm)
    harness.instance_variable_set(:@thinking_strategy, ThinkingStrategy.standard)

    # First call: model responds with text only (no create_post tool)
    first_response = {
      content: "I'll create the post now.",
      content_blocks: [{ type: "text", text: "I'll create the post now." }],
      tool_use: nil,
      stop_reason: "end_turn",
      metadata: { model: "claude-opus-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 1000 }
    }

    # Second call: forced tool_choice succeeds
    tool_input = { title: "Test", subtitle: "Test sub", tldr: "Test tldr", body: "Test body", channels: ["Housing"] }
    second_response = {
      content: "",
      content_blocks: [{ type: "tool_use", id: "toolu_1", name: "create_post", input: tool_input }],
      tool_use: [{ id: "toolu_1", name: "create_post", input: tool_input }],
      stop_reason: "tool_use",
      metadata: { model: "claude-opus-4-6", input_tokens: 100, output_tokens: 200, latency_ms: 2000 }
    }

    mock_llm.expects(:chat).twice.returns(first_response, second_response)

    structured, raw_response = harness.send(:generate_with_tool_use, "Write a post about housing")

    assert_equal "Test", structured[:title]
    assert_equal "Test body", structured[:body]
    assert_kind_of String, raw_response
  end

  test "generate_with_tool_use raises when both attempts fail with auto tool_choice" do
    mock_llm = mock("llm")
    harness = TestHarness.new(bundle: @bundle, post: @post, llm: mock_llm)
    harness.instance_variable_set(:@thinking_strategy, ThinkingStrategy.standard)

    # Both calls return no create_post tool
    no_tool_response = {
      content: "I can't do that.",
      content_blocks: [{ type: "text", text: "I can't do that." }],
      tool_use: nil,
      stop_reason: "end_turn",
      metadata: { model: "claude-opus-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 1000 }
    }

    mock_llm.expects(:chat).twice.returns(no_tool_response, no_tool_response)

    error = assert_raises(RuntimeError) do
      harness.send(:generate_with_tool_use, "Write a post about housing")
    end

    assert_equal "No tool response from LLM", error.message
  end

  test "generate_with_tool_use raises immediately with forced tool_choice when no tool response" do
    mock_llm = mock("llm")
    harness = TestHarness.new(bundle: @bundle, post: @post, llm: mock_llm)
    harness.instance_variable_set(:@thinking_strategy, ThinkingStrategy.quick)

    no_tool_response = {
      content: "I can't do that.",
      tool_use: nil,
      stop_reason: "end_turn"
    }

    # Forced tool_choice (quick preset): only one call (no retry)
    mock_llm.expects(:chat).once.returns(no_tool_response)

    error = assert_raises(RuntimeError) do
      harness.send(:generate_with_tool_use, "Write a post")
    end
    assert_equal "No tool response from LLM", error.message
  end

  # ─────────────────────────────────────────────────────────
  # generate_with_tool_use — ThinkingStrategy branching
  # ─────────────────────────────────────────────────────────

  test "generate_with_tool_use sends quick strategy params (forced tool_choice, no thinking)" do
    mock_llm = mock("llm")
    harness = TestHarness.new(bundle: @bundle, post: @post, llm: mock_llm)
    harness.instance_variable_set(:@thinking_strategy, ThinkingStrategy.quick)

    tool_input = { title: "Test", subtitle: "Sub", tldr: "Tldr", body: "Body", channels: ["Housing"] }
    tool_response = {
      content: "",
      tool_use: [{ id: "toolu_1", name: "create_post", input: tool_input }],
      stop_reason: "tool_use",
      metadata: { model: "claude-opus-4-6", input_tokens: 100, output_tokens: 200, latency_ms: 1000 }
    }

    # Quick strategy: forced tool_choice, no thinking, max_tokens from strategy
    captured_params = nil
    mock_llm.expects(:chat).with { |params|
      captured_params = params
      params[:max_tokens] == 65536 &&
        params[:tool_choice] == { type: "tool", name: "create_post" }
    }.returns(tool_response)

    structured, _raw = harness.send(:generate_with_tool_use, "Write a post")
    assert_equal "Test", structured[:title]

    # Verify thinking is NOT passed in quick strategy
    refute captured_params.key?(:thinking), "Quick strategy should not send thinking params"
    assert_equal "max", captured_params[:effort], "Quick strategy should send effort max"
  end

  test "generate_with_tool_use sends standard strategy params (auto tool_choice, adaptive thinking, effort max)" do
    mock_llm = mock("llm")
    harness = TestHarness.new(bundle: @bundle, post: @post, llm: mock_llm)
    harness.instance_variable_set(:@thinking_strategy, ThinkingStrategy.standard)

    tool_input = { title: "Test", subtitle: "Sub", tldr: "Tldr", body: "Body", channels: ["Housing"] }
    tool_response = {
      content: "",
      tool_use: [{ id: "toolu_1", name: "create_post", input: tool_input }],
      stop_reason: "tool_use",
      metadata: { model: "claude-opus-4-6", input_tokens: 100, output_tokens: 200, latency_ms: 5000 }
    }

    mock_llm.expects(:chat).with(
      has_entries(
        max_tokens: 65536,
        thinking: { type: "adaptive" },
        effort: "max"
      )
    ).returns(tool_response)

    structured, _raw = harness.send(:generate_with_tool_use, "Write a post")
    assert_equal "Test", structured[:title]
  end

  # ─────────────────────────────────────────────────────────
  # generate_with_tool_use: LLM string-as-object normalization
  # ─────────────────────────────────────────────────────────

  test "generate_with_tool_use normalizes meta returned as JSON string" do
    mock_llm = mock("llm")
    harness = TestHarness.new(bundle: @bundle, post: @post, llm: mock_llm)
    harness.instance_variable_set(:@thinking_strategy, ThinkingStrategy.quick)

    meta_hash = { "confidence" => "high", "confidence_reason" => "Great sources" }
    tool_input = {
      title: "Test", subtitle: "Sub", tldr: "Tldr", body: "Body",
      channels: ["Housing"], meta: JSON.generate(meta_hash)
    }
    tool_response = {
      content: "",
      tool_use: [{ id: "toolu_1", name: "create_post", input: tool_input }],
      stop_reason: "tool_use",
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 200, latency_ms: 1000 }
    }
    mock_llm.expects(:chat).returns(tool_response)

    structured, _raw = harness.send(:generate_with_tool_use, "Write a post")

    assert_instance_of Hash, structured[:meta], "meta should be normalized from JSON string to Hash"
    assert_equal "high", structured[:meta][:confidence]
    assert_equal "Great sources", structured[:meta][:confidence_reason]
  end

  test "generate_with_tool_use normalizes call_to_action returned as JSON string" do
    mock_llm = mock("llm")
    harness = TestHarness.new(bundle: @bundle, post: @post, llm: mock_llm)
    harness.instance_variable_set(:@thinking_strategy, ThinkingStrategy.quick)

    cta_hash = { "type" => "read", "text" => "Read more", "url" => "https://example.com" }
    tool_input = {
      title: "Test", subtitle: "Sub", tldr: "Tldr", body: "Body",
      channels: ["Housing"], call_to_action: JSON.generate(cta_hash)
    }
    tool_response = {
      content: "",
      tool_use: [{ id: "toolu_1", name: "create_post", input: tool_input }],
      stop_reason: "tool_use",
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 200, latency_ms: 1000 }
    }
    mock_llm.expects(:chat).returns(tool_response)

    structured, _raw = harness.send(:generate_with_tool_use, "Write a post")

    assert_instance_of Hash, structured[:call_to_action], "call_to_action should be normalized from JSON string to Hash"
    assert_equal "read", structured[:call_to_action][:type]
  end

  test "generate_with_tool_use sets unparseable string fields to nil" do
    mock_llm = mock("llm")
    harness = TestHarness.new(bundle: @bundle, post: @post, llm: mock_llm)
    harness.instance_variable_set(:@thinking_strategy, ThinkingStrategy.quick)

    tool_input = {
      title: "Test", subtitle: "Sub", tldr: "Tldr", body: "Body",
      channels: ["Housing"], meta: "not valid json"
    }
    tool_response = {
      content: "",
      tool_use: [{ id: "toolu_1", name: "create_post", input: tool_input }],
      stop_reason: "tool_use",
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 200, latency_ms: 1000 }
    }
    mock_llm.expects(:chat).returns(tool_response)

    structured, _raw = harness.send(:generate_with_tool_use, "Write a post")

    assert_nil structured[:meta], "Unparseable JSON string should become nil"
  end

  test "generate_with_tool_use leaves Hash meta untouched" do
    mock_llm = mock("llm")
    harness = TestHarness.new(bundle: @bundle, post: @post, llm: mock_llm)
    harness.instance_variable_set(:@thinking_strategy, ThinkingStrategy.quick)

    tool_input = {
      title: "Test", subtitle: "Sub", tldr: "Tldr", body: "Body",
      channels: ["Housing"], meta: { confidence: "high", confidence_reason: "Good" }
    }
    tool_response = {
      content: "",
      tool_use: [{ id: "toolu_1", name: "create_post", input: tool_input }],
      stop_reason: "tool_use",
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 200, latency_ms: 1000 }
    }
    mock_llm.expects(:chat).returns(tool_response)

    structured, _raw = harness.send(:generate_with_tool_use, "Write a post")

    assert_instance_of Hash, structured[:meta]
    assert_equal "high", structured[:meta][:confidence]
  end

  # ─────────────────────────────────────────────────────────
  # Multi-pass improvement: prior_generation_insights
  # ─────────────────────────────────────────────────────────

  test "prior_generation_insights parses stringified meta from structured_content" do
    meta_hash = {
      "confidence" => "low",
      "confidence_reason" => "thin sources",
      "confusion" => ["ambiguous timeline"]
    }
    post_with_string_meta = Post.new(
      title: "String Meta Post",
      status: :draft,
      structured_content: { "meta" => JSON.generate(meta_hash) }
    )
    harness = TestHarness.new(bundle: @bundle, post: post_with_string_meta, llm: stub("llm"))

    insights = harness.send(:prior_generation_insights)

    assert_not_nil insights
    assert_equal "low", insights[:confidence]
    assert_equal "thin sources", insights[:confidence_reason]
    assert_equal ["ambiguous timeline"], insights[:confusion]
  end

  test "prior_generation_insights returns nil for unparseable string meta" do
    post_with_bad_meta = Post.new(
      title: "Bad Meta Post",
      status: :draft,
      structured_content: { "meta" => "not json at all" }
    )
    harness = TestHarness.new(bundle: @bundle, post: post_with_bad_meta, llm: stub("llm"))

    assert_nil harness.send(:prior_generation_insights)
  end

  test "prior_generation_insights returns nil when post has no structured_content" do
    fresh_post = Post.new(title: "Fresh", status: :draft)
    harness = TestHarness.new(bundle: @bundle, post: fresh_post, llm: stub("llm"))
    assert_nil harness.send(:prior_generation_insights)
  end

  test "prior_generation_insights returns nil when structured_content has no meta key" do
    legacy_post = Post.new(title: "Legacy", status: :draft, structured_content: { "body" => "Some body text" })
    harness = TestHarness.new(bundle: @bundle, post: legacy_post, llm: stub("llm"))
    assert_nil harness.send(:prior_generation_insights)
  end

  test "prior_generation_insights extracts all fields from prior meta and outline" do
    post_with_meta = Post.new(
      title: "Prior Post",
      status: :draft,
      structured_content: {
        "meta" => {
          "confusion" => ["unclear if bill passed"],
          "missing_info" => ["no budget numbers"],
          "suggested_searches" => ["SF building permits 2024 vs 2023"],
          "confidence" => "medium",
          "confidence_reason" => "good sources but missing opposition",
          "improvements_for_next_pass" => ["Search for vote count on SB 423"]
        }
      },
      outline: {
        "weakest_point" => "Section 3 relies on one source",
        "source_density" => "thin"
      }
    )
    harness = TestHarness.new(bundle: @bundle, post: post_with_meta, llm: stub("llm"))

    insights = harness.send(:prior_generation_insights)

    assert_not_nil insights
    assert_equal "Prior Post", insights[:prior_title]
    assert_equal ["unclear if bill passed"], insights[:confusion]
    assert_equal ["no budget numbers"], insights[:missing_info]
    assert_equal ["SF building permits 2024 vs 2023"], insights[:suggested_searches]
    assert_equal "medium", insights[:confidence]
    assert_equal "good sources but missing opposition", insights[:confidence_reason]
    assert_equal ["Search for vote count on SB 423"], insights[:improvements_for_next_pass]
    assert_equal "Section 3 relies on one source", insights[:weakest_point]
    assert_equal "thin", insights[:source_density]
  end

  # ─────────────────────────────────────────────────────────
  # Multi-pass improvement: format_prior_insights_for_prompt
  # ─────────────────────────────────────────────────────────

  test "format_prior_insights_for_prompt with full data includes all sections" do
    insights = {
      prior_title: "Old Title",
      confidence: "medium",
      confidence_reason: "decent sources",
      confusion: ["unclear timeline"],
      missing_info: ["no budget data"],
      improvements_for_next_pass: ["Find vote count on SB 423"],
      weakest_point: "Section 2 is thin",
      source_density: "moderate"
    }

    result = @harness.send(:format_prior_insights_for_prompt, insights)

    assert_includes result, "## Prior Generation Insights"
    assert_includes result, "**Prior title:** Old Title"
    assert_includes result, "**Confidence:** medium"
    assert_includes result, "**Confusing points:** unclear timeline"
    assert_includes result, "**Missing information:** no budget data"
    assert_includes result, "**Improvements needed:** Find vote count on SB 423"
    assert_includes result, "**Weakest section:** Section 2 is thin"
    assert_includes result, "**Source density:** moderate"
    assert_includes result, "Address these issues"
  end

  test "format_prior_insights_for_prompt with partial data omits missing fields" do
    insights = {
      confidence: "low",
      confidence_reason: "weak sources",
      confusion: ["unclear if bill passed"]
    }

    result = @harness.send(:format_prior_insights_for_prompt, insights)

    assert_includes result, "**Confidence:** low"
    assert_includes result, "**Confusing points:** unclear if bill passed"
    refute_includes result, "**Prior title:**"
    refute_includes result, "**Missing information:**"
    refute_includes result, "**Improvements needed:**"
    refute_includes result, "**Weakest section:**"
    refute_includes result, "**Source density:**"
  end

  # ─────────────────────────────────────────────────────────
  # Multi-pass improvement: generation_tool schema
  # ─────────────────────────────────────────────────────────

  test "generation_tool schema includes improvements_for_next_pass in meta properties" do
    tool = @harness.send(:generation_tool)
    meta_properties = tool[:input_schema][:properties][:meta][:properties]
    assert meta_properties.key?(:improvements_for_next_pass), "meta should have improvements_for_next_pass"
    assert_equal "array", meta_properties[:improvements_for_next_pass][:type]
  end

  # ─────────────────────────────────────────────────────────
  # Multi-pass improvement: integration test
  # ─────────────────────────────────────────────────────────

  test "run_generation_pipeline appends prior insights to generation prompt when post has prior meta" do
    # Create a post with prior meta from a Sonnet draft
    post = Post.create!(
      content_bundle: @bundle,
      author: users(:admin_user),
      title: "Prior Sonnet Draft",
      status: :draft,
      generation_status: :generated,
      structured_content: {
        "body" => "Old body",
        "meta" => {
          "confidence" => "medium",
          "confidence_reason" => "missing opposition view",
          "suggested_searches" => ["SB 423 opposition arguments"],
          "improvements_for_next_pass" => ["Find actual vote count"]
        }
      },
      outline: { "weakest_point" => "Section 3 is thin" }
    )

    # Build mock LLM: return complete_research, then create_post
    call_count = 0
    mock_llm = Object.new
    captured_generation_prompt = nil

    mock_llm.define_singleton_method(:chat) do |**kwargs|
      call_count += 1
      tools = kwargs[:tools] || []
      tool_names = tools.map { |t| t[:name] }

      if tool_names.include?("complete_research")
        {
          content: "",
          tool_use: [{
            id: "research_1",
            name: "complete_research",
            input: {
              prior_takes: [], related_context: [], key_facts: [],
              evidence_inventory: [], source_density: "moderate", weakest_point: "test",
              outline: { hook: "Hook", sections: [{ header: "S1", theme: "t", key_points: ["p"] }], closing: "Close", cta_recommendation: "read", sounds_like_garry: [] }
            }
          }]
        }
      elsif tool_names.include?("create_post")
        # Capture the prompt for assertion (it's in messages[0][:content])
        captured_generation_prompt = kwargs[:messages]&.first&.dig(:content)
        {
          content: "",
          tool_use: [{
            name: "create_post",
            input: { title: "New Title", subtitle: "Sub", tldr: "Tldr", body: "Body", channels: ["Housing"] }
          }]
        }
      end
    end

    harness = TestHarness.new(bundle: @bundle, post: post, llm: mock_llm)
    harness.instance_variable_set(:@processing_run, nil)
    harness.instance_variable_set(:@thinking_mode, :standard)

    result = harness.send(:run_generation_pipeline)

    # Verify prior insights were injected into Phase 2 prompt
    assert_not_nil captured_generation_prompt
    assert_includes captured_generation_prompt, "Prior Generation Insights"
    assert_includes captured_generation_prompt, "missing opposition view"
    assert_includes captured_generation_prompt, "Address these issues"
  end

  # ─────────────────────────────────────────────────────────
  # extract_fact_check_corrections
  # ─────────────────────────────────────────────────────────

  test "extract_fact_check_corrections returns nil when no post" do
    result = @harness.send(:extract_fact_check_corrections, nil)
    assert_nil result
  end

  test "extract_fact_check_corrections returns nil when no fact_check data" do
    post = stub(structured_content: { "body" => "some content" })
    result = @harness.send(:extract_fact_check_corrections, post)
    assert_nil result
  end

  test "extract_fact_check_corrections returns nil for unreviewed fact_check" do
    post = stub(structured_content: {
      "fact_check" => { "status" => "pending", "items" => [], "decisions" => {} }
    })
    result = @harness.send(:extract_fact_check_corrections, post)
    assert_nil result
  end

  test "extract_fact_check_corrections extracts accepted corrections from fact_check" do
    post = stub(structured_content: {
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "current_text" => "voted 9-2", "proposed_text" => "voted 8-3",
            "source_url" => "sfgov.org", "commentary" => "Wrong vote count" },
          { "id" => "fc_2", "current_text" => "passed in 2024", "proposed_text" => "passed in 2023",
            "commentary" => "Wrong year" },
          { "id" => "fc_3", "current_text" => "ignored item", "proposed_text" => "changed",
            "commentary" => "This was ignored" }
        ],
        "decisions" => { "fc_1" => "accepted", "fc_2" => "accepted", "fc_3" => "ignored" }
      }
    })

    result = @harness.send(:extract_fact_check_corrections, post)

    assert_equal 2, result.length
    assert_equal "voted 9-2", result[0][:current]
    assert_equal "voted 8-3", result[0][:corrected]
    assert_equal "sfgov.org", result[0][:source]
    assert_equal "Wrong vote count", result[0][:commentary]
    assert_equal "passed in 2023", result[1][:corrected]
  end

  test "extract_fact_check_corrections falls back to prior_fact_check" do
    post = stub(structured_content: {
      "prior_fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "current_text" => "old", "proposed_text" => "new",
            "commentary" => "Fix it" }
        ],
        "decisions" => { "fc_1" => "accepted" }
      }
    })

    result = @harness.send(:extract_fact_check_corrections, post)

    assert_equal 1, result.length
    assert_equal "Fix it", result[0][:commentary]
  end

  test "extract_fact_check_corrections prefers fact_check over prior_fact_check" do
    post = stub(structured_content: {
      "fact_check" => {
        "status" => "reviewed",
        "items" => [{ "id" => "fc_1", "current_text" => "a", "proposed_text" => "b", "commentary" => "fresh" }],
        "decisions" => { "fc_1" => "accepted" }
      },
      "prior_fact_check" => {
        "status" => "reviewed",
        "items" => [{ "id" => "fc_2", "current_text" => "c", "proposed_text" => "d", "commentary" => "stale" }],
        "decisions" => { "fc_2" => "accepted" }
      }
    })

    result = @harness.send(:extract_fact_check_corrections, post)

    assert_equal 1, result.length
    assert_equal "fresh", result[0][:commentary]
  end

  test "extract_fact_check_corrections returns nil when no accepted items have proposed_text" do
    post = stub(structured_content: {
      "fact_check" => {
        "status" => "reviewed",
        "items" => [
          { "id" => "fc_1", "current_text" => "text", "proposed_text" => nil, "commentary" => "No fix" }
        ],
        "decisions" => { "fc_1" => "accepted" }
      }
    })

    result = @harness.send(:extract_fact_check_corrections, post)
    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # sanitize_meta
  # ─────────────────────────────────────────────────────────

  test "sanitize_meta passes Hash through unchanged" do
    meta = { "confidence" => 0.85, "tone" => "informative" }
    result = @harness.send(:sanitize_meta, meta)
    assert_equal meta, result
  end

  test "sanitize_meta parses valid JSON String into Hash" do
    meta = '{"confidence": 0.9, "tone": "analytical"}'

    Sentry.expects(:capture_message).with(
      regexp_matches(/coerced meta from String/),
      has_entries(level: :warning)
    ).once

    result = @harness.send(:sanitize_meta, meta)
    assert_instance_of Hash, result
    assert_in_delta 0.9, result["confidence"]
    assert_equal "analytical", result["tone"]
  end

  test "sanitize_meta wraps invalid String as raw with truncation" do
    meta = "This is not JSON at all, just a plain string"

    Sentry.expects(:capture_message).with(
      regexp_matches(/coerced meta from String/),
      has_entries(level: :warning)
    ).once

    result = @harness.send(:sanitize_meta, meta)
    assert_instance_of Hash, result
    assert_equal ["raw"], result.keys
    assert_equal meta, result["raw"]
  end

  # ─────────────────────────────────────────────────────────
  # Phase 1b timeout protection
  # ─────────────────────────────────────────────────────────

  test "parse_outline_string logs parse_error when JSON fails" do
    bad_json = '{"sections": [unclosed'
    result = @harness.send(:parse_outline_string, bad_json)
    assert_nil result
  end

  test "parse_outline_string returns nil for non-JSON prose" do
    prose = "This is a nice outline about housing policy in San Francisco."
    result = @harness.send(:parse_outline_string, prose)
    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # append_source_audit_urls — dedup uses normalized URLs
  # ─────────────────────────────────────────────────────────

  test "append_source_audit_urls deduplicates by normalized URL" do
    # Seed post with a source_index containing a www URL
    @post.update_column(:source_index, [
      { "id" => 1, "url" => "https://www.sfchronicle.com/housing", "label" => "SF Chronicle", "type" => "article" }
    ])

    audit = {
      patches: [
        # Same page without www — should be deduplicated
        { url: "https://sfchronicle.com/housing", source_title: "SF Chronicle Dupe", domain: "sfchronicle.com" },
        # Genuinely new URL — should be added
        { url: "https://sfexaminer.com/politics", source_title: "SF Examiner", domain: "sfexaminer.com" }
      ]
    }

    @harness.send(:append_source_audit_urls, audit)
    @post.reload

    urls = @post.source_index.map { |s| s["url"] }
    assert_equal 2, @post.source_index.size, "Expected 1 original + 1 new, got: #{urls.inspect}"
    assert_includes urls, "https://www.sfchronicle.com/housing"
    assert_includes urls, "https://sfexaminer.com/politics"
    refute_includes urls, "https://sfchronicle.com/housing"
  end

  test "append_source_audit_urls deduplicates across multiple patches in same call" do
    @post.update_column(:source_index, [])

    audit = {
      patches: [
        { url: "https://www.example.com/article", source_title: "Example", domain: "example.com" },
        # Same page without www — should be deduplicated against the first patch
        { url: "https://example.com/article", source_title: "Example Dupe", domain: "example.com" },
        # Genuinely different page
        { url: "https://example.com/other", source_title: "Other", domain: "example.com" }
      ]
    }

    @harness.send(:append_source_audit_urls, audit)
    @post.reload

    urls = @post.source_index.map { |s| s["url"] }
    assert_equal 2, @post.source_index.size, "Expected 2 unique normalized URLs, got: #{urls.inspect}"
    assert_includes urls, "https://www.example.com/article"
    assert_includes urls, "https://example.com/other"
  end

  # ─────────────────────────────────────────────────────────
  # check_deadline!
  # ─────────────────────────────────────────────────────────

  test "check_deadline! no-ops when deadline is nil" do
    @harness.instance_variable_set(:@deadline, nil)
    assert_nothing_raised { @harness.send(:check_deadline!) }
  end

  test "check_deadline! no-ops when before deadline" do
    @harness.instance_variable_set(:@deadline, 10.minutes.from_now)
    assert_nothing_raised { @harness.send(:check_deadline!) }
  end

  test "check_deadline! raises DeadlineExceeded when past deadline" do
    @harness.instance_variable_set(:@deadline, 1.second.ago)
    error = assert_raises(PostGenerationCore::DeadlineExceeded) do
      @harness.send(:check_deadline!)
    end
    assert_match(/exceeded deadline by/, error.message)
  end
end
