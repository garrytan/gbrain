require "test_helper"

class HeroImageSelectorTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @bundle = @post.content_bundle
  end

  # ─── Helpers ───

  def create_photo_media(visual_desc: "A striking photo of people marching", width: 1200, height: 800, text: nil, source_type: :tweet)
    source = ContentSource.create!(
      source_type: source_type,
      source_url: "https://example.com/#{SecureRandom.hex(4)}",
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      visual_description: visual_desc,
      extracted_text: text,
      metadata: { "width" => width, "height" => height }
    )
    media
  end

  def create_ai_media(concept: "A golden key melting into sand on a courthouse floor")
    source = ContentSource.create!(
      source_type: :ai_generated_image,
      source_url: "ai-image://#{SecureRandom.uuid}",
      metadata: { "concept" => concept, "auto_generated" => true }
    )
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      metadata: { "width" => 1536, "height" => 1024 }
    )
    media
  end

  def create_chart_media
    source = ContentSource.create!(
      source_type: :article,
      source_url: "https://example.com/#{SecureRandom.hex(4)}",
    )
    media = source.content_media.create!(
      media_type: :pdf_chart,
      processing_status: :complete,
      extracted_text: "Q1 Revenue: $4.2M, Q2 Revenue: $5.1M, Q3 Revenue: $6.8M, Q4 Forecast..." * 10,
      metadata: { "width" => 800, "height" => 600 }
    )
    media
  end

  def stub_selector_response(media_id:, rationale: "Best candidate", score: 0.9)
    json = { media_id: media_id, rationale: rationale, score: score }.to_json
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: json,
      stop_reason: "end_turn",
      metadata: {}
    })
  end

  # ─── Tests ───

  test "single candidate returns it directly without LLM call" do
    photo = create_photo_media
    AnthropicAdapter.any_instance.expects(:chat).never

    result = HeroImageSelector.new(@post).select([photo])

    assert_equal photo.id, result[:media_id]
    assert_equal "Only candidate", result[:rationale]
    assert_equal 1.0, result[:score]
  end

  test "empty candidates returns nil" do
    result = HeroImageSelector.new(@post).select([])
    assert_nil result
  end

  test "picks evocative photo over chart" do
    photo = create_photo_media(visual_desc: "People marching with signs through downtown SF")
    chart = create_chart_media

    stub_selector_response(media_id: photo.id, rationale: "Evocative photo of people", score: 0.9)

    result = HeroImageSelector.new(@post).select([photo, chart])
    assert_equal photo.id, result[:media_id]
  end

  test "picks AI concept over text-heavy screenshot" do
    ai = create_ai_media(concept: "A massive brass school bell abandoned in a field")
    screenshot = create_photo_media(
      visual_desc: "Screenshot of a webpage with dense text",
      text: "Lorem ipsum " * 100,
      width: 1920, height: 1080
    )

    stub_selector_response(media_id: ai.id, rationale: "Clean conceptual art", score: 0.85)

    result = HeroImageSelector.new(@post).select([ai, screenshot])
    assert_equal ai.id, result[:media_id]
  end

  test "malformed JSON falls back to first candidate" do
    photo = create_photo_media
    ai = create_ai_media

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "I think the photo is better but here's no valid json",
      stop_reason: "end_turn",
      metadata: {}
    })

    result = HeroImageSelector.new(@post).select([photo, ai])
    assert_equal photo.id, result[:media_id]
    assert_match(/Fallback/, result[:rationale])
  end

  test "selected ID not in candidates falls back to first" do
    photo = create_photo_media
    ai = create_ai_media

    stub_selector_response(media_id: 999999, rationale: "Ghost candidate")

    result = HeroImageSelector.new(@post).select([photo, ai])
    assert_equal photo.id, result[:media_id]
    assert_match(/Fallback/, result[:rationale])
  end

  test "API error falls back to first candidate" do
    photo = create_photo_media
    ai = create_ai_media

    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API down")

    result = HeroImageSelector.new(@post).select([photo, ai])
    assert_equal photo.id, result[:media_id]
    assert_match(/Fallback/, result[:rationale])
  end

  test "filters out non-displayable media" do
    photo = create_photo_media
    # Create a video without thumbnail (not displayable_as_image?)
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://example.com/video-#{SecureRandom.hex(4)}",
    )
    video = source.content_media.create!(
      media_type: :video,
      processing_status: :complete
    )

    AnthropicAdapter.any_instance.expects(:chat).never

    result = HeroImageSelector.new(@post).select([photo, video])
    # Video filtered out, only photo left → single candidate path
    assert_equal photo.id, result[:media_id]
    assert_equal "Only candidate", result[:rationale]
  end

  test "builds correct candidate descriptions for AI media" do
    ai = create_ai_media(concept: "A house of cards built from utility bills")
    photo = create_photo_media(visual_desc: "Sunset over Oakland hills")

    # Capture the prompt sent to the adapter
    captured_prompt = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |**kwargs|
      captured_prompt = kwargs[:messages].first[:content]
      true
    end.returns({
      content: { media_id: ai.id, rationale: "Good", score: 0.8 }.to_json,
      stop_reason: "end_turn",
      metadata: {}
    })

    HeroImageSelector.new(@post).select([ai, photo])

    assert_includes captured_prompt, "ai_generated"
    assert_includes captured_prompt, "utility bills"
    assert_includes captured_prompt, "Sunset over Oakland"
  end
end
