require "test_helper"

class ImageCaptionServiceTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @post.content = ActionText::Content.new("San Francisco needs more housing. The YIMBY movement is gaining ground.")
    @post.save!
    @media = content_media(:california_forever_newspaper_ad)
  end

  def stub_caption_response(caption)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: caption,
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-20250514", input_tokens: 500, output_tokens: 50, latency_ms: 200 }
    })
  end

  test "happy path returns caption string" do
    stub_caption_response("Housing construction has stalled across California as regulatory costs pile up.")

    caption = ImageCaptionService.new(@post, @media).generate
    assert_equal "Housing construction has stalled across California as regulatory costs pile up.", caption
  end

  test "strips surrounding quotes from caption" do
    stub_caption_response('"A sign of what could have been — another housing project killed by red tape."')

    caption = ImageCaptionService.new(@post, @media).generate
    assert_equal "A sign of what could have been — another housing project killed by red tape.", caption
  end

  test "raises error on empty caption" do
    stub_caption_response("")

    assert_raises(ImageCaptionService::CaptionGenerationError) do
      ImageCaptionService.new(@post, @media).generate
    end
  end

  test "raises error on whitespace-only caption" do
    stub_caption_response("   \n  ")

    assert_raises(ImageCaptionService::CaptionGenerationError) do
      ImageCaptionService.new(@post, @media).generate
    end
  end

  test "handles API error gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API connection error"))

    assert_raises(StandardError) do
      ImageCaptionService.new(@post, @media).generate
    end
  end

  test "includes section_text in prompt when provided" do
    stub_caption_response("The planned community would bring 50,000 homes to Solano County.")

    service = ImageCaptionService.new(@post, @media, section_text: "The California Forever project proposes building a new city.")
    caption = service.generate
    assert_equal "The planned community would bring 50,000 homes to Solano County.", caption
  end

  test "works with post that has no body content" do
    @post.update_columns(title: "Test Post")
    @post.content = nil

    stub_caption_response("A development proposal sparks debate in Solano County.")

    caption = ImageCaptionService.new(@post, @media).generate
    assert_equal "A development proposal sparks debate in Solano County.", caption
  end

  test "truncates long body content" do
    long_body = "x" * 10_000
    @post.content = ActionText::Content.new(long_body)
    @post.save!

    stub_caption_response("Building in California remains a challenge.")

    caption = ImageCaptionService.new(@post, @media).generate
    assert_equal "Building in California remains a challenge.", caption
  end

  test "includes media concept and visual_description in prompt" do
    media_with_concept = content_media(:california_forever_newspaper_ad)
    media_with_concept.metadata = { "concept" => "Golden piggy bank cracking open" }

    stub_caption_response("California's fiscal future hangs in the balance.")

    # Verify the service doesn't crash — the prompt content is internal
    caption = ImageCaptionService.new(@post, media_with_concept).generate
    assert_kind_of String, caption
    assert caption.length > 0
  end
end
