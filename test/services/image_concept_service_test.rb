require "test_helper"

class ImageConceptServiceTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    # Ensure post has ActionText content
    @post.content = ActionText::Content.new("San Francisco needs more housing. The YIMBY movement is gaining ground with new policies.")
    @post.save!
  end

  def stub_adapter_response(concepts)
    json_body = { "concepts" => concepts }.to_json
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: json_body,
      stop_reason: "end_turn",
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50 }
    })
  end

  test "happy path returns 3 concepts from JSON response" do
    concepts = [
      "A forest of skyscrapers growing from soil like trees with roots made of transit lines",
      "Keys melting into the sidewalk of a city street while apartment doors glow overhead",
      "A bridge made of open doors spanning a bay with families walking across"
    ]
    stub_adapter_response(concepts)

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
    assert_equal concepts, result
  end

  test "returns 2 concepts when only 2 provided" do
    stub_adapter_response([
      "A concept about housing that is long enough to pass validation",
      "Another concept about urban policy with enough detail"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 2, result.size
  end

  test "works with very short post content" do
    @post.content = ActionText::Content.new("Short.")
    @post.save!
    stub_adapter_response([
      "A detailed concept about the brevity of communication in modern cities",
      "Another detailed visual concept with plenty of specific physical detail",
      "A third concept describing a scene with textures and lighting"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
  end

  test "handles JSON wrapped in markdown code fences with language tag" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "```json\n{\"concepts\": [\"A detailed visual scene of a golden key dissolving into sand on a barren landscape\"]}\n```",
      stop_reason: "end_turn",
      metadata: {}
    })

    result = ImageConceptService.new(@post).generate
    assert_equal 1, result.size
    assert_match(/golden key/, result.first)
  end

  test "handles JSON wrapped in bare markdown code fences" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "```\n{\"concepts\": [\"A detailed visual scene of a golden key dissolving into sand on a barren landscape\"]}\n```",
      stop_reason: "end_turn",
      metadata: {}
    })

    result = ImageConceptService.new(@post).generate
    assert_equal 1, result.size
    assert_match(/golden key/, result.first)
  end

  test "raises on invalid JSON from model" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "not valid json{{{",
      stop_reason: "end_turn",
      metadata: {}
    })

    error = assert_raises(ImageConceptService::ConceptGenerationError) do
      ImageConceptService.new(@post).generate
    end
    assert_match(/Invalid JSON/, error.message)
  end

  test "retries handled by AnthropicAdapter (rate limit)" do
    # AnthropicAdapter handles retries internally, so we just verify
    # it works when the adapter eventually succeeds
    concepts = [
      "A detailed concept about housing policy with specific visual elements",
      "Another concept with enough length and physical detail to pass",
      "A third visual scene describing textures lighting and composition"
    ]
    json_body = { "concepts" => concepts }.to_json
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: json_body,
      stop_reason: "end_turn",
      metadata: {}
    })

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
  end

  test "raises ConceptGenerationError on empty post content" do
    post = Post.new
    post.stubs(:title).returns(nil)
    post.stubs(:body).returns(nil)
    post.stubs(:content).returns(nil)
    post.stubs(:subtitle).returns(nil)
    post.stubs(:tldr).returns(nil)
    post.stubs(:byline_text).returns(nil)

    error = assert_raises(ImageConceptService::ConceptGenerationError) do
      ImageConceptService.new(post).generate
    end
    assert_match(/no content/i, error.message)
  end

  test "filters concepts that are too short" do
    stub_adapter_response([
      "ok",
      "sure",
      "A detailed visual scene of San Francisco housing blocks with cranes idle against a foggy sunset"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 1, result.size
    assert_match(/San Francisco housing/, result.first)
  end

  test "returns empty array when all concepts are too short" do
    stub_adapter_response([
      "no",
      "yes",
      "maybe"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 0, result.size
  end

  test "valid concepts pass through unchanged" do
    concepts = [
      "A cracked golden bear statue on the steps of Sacramento's Capitol, coins spilling from its hollow interior",
      "A split-screen city block: left side thriving with open storefronts and families, right side boarded up with FOR LEASE signs and tumbleweeds",
      "An aerial view of San Francisco where each neighborhood is a different color temperature, warm gold for the Mission, cold blue for the Financial District"
    ]
    stub_adapter_response(concepts)

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
    assert_equal concepts, result
  end

  # ─── Section text support ───

  test "accepts section_text parameter" do
    concepts = [
      "A detailed concept focused on the specific section about transit policy reforms",
      "Another visual scene depicting the section's key argument about bus lanes",
      "A third concept with enough detail to be a valid image description"
    ]
    stub_adapter_response(concepts)

    result = ImageConceptService.new(@post, section_text: "Transit policy needs major reform in the Bay Area").generate
    assert_equal 3, result.size
  end

  # ─── Sonnet 4.6 + extended thinking ───

  test "uses AnthropicAdapter with Sonnet model" do
    captured_model = nil
    AnthropicAdapter.stubs(:new).with { |**kwargs|
      captured_model = kwargs[:model]
      true
    }.returns(stub(chat: {
      content: '{"concepts": ["A valid concept that is long enough to pass"]}',
      stop_reason: "end_turn",
      metadata: {}
    }))

    ImageConceptService.new(@post).generate
    assert_equal AnthropicAdapter::MODEL_SONNET, captured_model
  end

  test "uses adaptive thinking" do
    captured_kwargs = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |**kwargs|
      captured_kwargs = kwargs
      true
    }.returns({
      content: '{"concepts": ["A valid concept that is long enough to pass"]}',
      stop_reason: "end_turn",
      metadata: {}
    })

    ImageConceptService.new(@post).generate
    assert_equal({ type: "adaptive" }, captured_kwargs[:thinking])
    assert_equal 16_000, captured_kwargs[:max_tokens]
  end

  test "passes full article context including title" do
    @post.update!(title: "Housing Crisis Deepens")

    captured_kwargs = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |**kwargs|
      captured_kwargs = kwargs
      true
    }.returns({
      content: '{"concepts": ["A valid concept that is long enough to pass"]}',
      stop_reason: "end_turn",
      metadata: {}
    })

    ImageConceptService.new(@post).generate
    user_msg = captured_kwargs[:messages].first[:content]
    assert_includes user_msg, "TITLE: Housing Crisis Deepens"
    assert_includes user_msg, "ARTICLE:"
  end

  # ─── Per-newsroom style ───

  test "system prompt comes verbatim from the style's concept_system_prompt" do
    captured_kwargs = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |**kwargs|
      captured_kwargs = kwargs
      true
    }.returns({
      content: '{"concepts": ["A valid concept that is long enough to pass"]}',
      stop_reason: "end_turn",
      metadata: {}
    })

    ImageConceptService.new(@post, style: Outlets::RootAccess::ImageStyle, count: 3).generate
    assert_equal Outlets::RootAccess::ImageStyle.concept_system_prompt(count: 3), captured_kwargs[:system]
    refute_includes captured_kwargs[:system], "New Yorker"
  end

  test "default style is GarrysList when none is passed" do
    captured_kwargs = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |**kwargs|
      captured_kwargs = kwargs
      true
    }.returns({
      content: '{"concepts": ["A valid concept that is long enough to pass"]}',
      stop_reason: "end_turn",
      metadata: {}
    })

    ImageConceptService.new(@post, count: 3).generate
    assert_equal Outlets::GarrysList::ImageStyle.concept_system_prompt(count: 3), captured_kwargs[:system]
  end

  test "raises ConceptGenerationError on empty response from adapter" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      stop_reason: "end_turn",
      metadata: {}
    })

    error = assert_raises(ImageConceptService::ConceptGenerationError) do
      ImageConceptService.new(@post).generate
    end
    assert_match(/Empty response/, error.message)
  end
end
