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

  test "ARTICLE_TYPES contains all four article types" do
    assert_equal %w[policy_argument tech_showcase community_defense profile_piece], PostGenerationCore::ARTICLE_TYPES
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
end
