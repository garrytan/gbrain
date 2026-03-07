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
      metadata: { "width" => 1536, "height" => 1024, "source" => "ai_generated" }
    )
    media
  end

  def create_chart_media
    source = ContentSource.create!(
      source_type: :article,
      source_url: "https://example.com/#{SecureRandom.hex(4)}",
    )
    # Use photo type (displayable_as_image?) with chart-like characteristics
    media = source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      visual_description: "A bar chart showing quarterly revenue figures",
      extracted_text: "Q1 Revenue: $4.2M, Q2 Revenue: $5.1M, Q3 Revenue: $6.8M, Q4 Forecast..." * 10,
      metadata: { "width" => 800, "height" => 600 }
    )
    media
  end

  def stub_rankings_response(rankings:, rationale: "Best candidate")
    json = { rankings: rankings, rationale: rationale }.to_json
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

    assert_equal photo.id, result[:winner][:media_id]
    assert_equal "Only candidate", result[:winner][:rationale]
    assert_equal 1.0, result[:winner][:score]
    assert_equal [{ media_id: photo.id, score: 1.0 }], result[:rankings]
  end

  test "empty candidates returns nil" do
    result = HeroImageSelector.new(@post).select([])
    assert_nil result
  end

  test "picks evocative photo over chart" do
    photo = create_photo_media(visual_desc: "People marching with signs through downtown SF")
    chart = create_chart_media

    stub_rankings_response(
      rankings: [{ id: photo.id, score: 0.9 }, { id: chart.id, score: 0.2 }],
      rationale: "Evocative photo of people"
    )

    result = HeroImageSelector.new(@post).select([photo, chart])
    assert_equal photo.id, result[:winner][:media_id]
    assert_equal 0.9, result[:winner][:score]
  end

  test "picks AI concept over text-heavy screenshot" do
    ai = create_ai_media(concept: "A massive brass school bell abandoned in a field")
    screenshot = create_photo_media(
      visual_desc: "Screenshot of a webpage with dense text",
      text: "Lorem ipsum " * 100,
      width: 1920, height: 1080
    )

    stub_rankings_response(
      rankings: [{ id: ai.id, score: 0.85 }, { id: screenshot.id, score: 0.15 }],
      rationale: "Clean conceptual art"
    )

    result = HeroImageSelector.new(@post).select([ai, screenshot])
    assert_equal ai.id, result[:winner][:media_id]
  end

  test "malformed JSON falls back to first candidate with uniform scores" do
    photo = create_photo_media
    ai = create_ai_media

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "I think the photo is better but here's no valid json",
      stop_reason: "end_turn",
      metadata: {}
    })

    result = HeroImageSelector.new(@post).select([photo, ai])
    assert_equal photo.id, result[:winner][:media_id]
    assert_match(/Fallback/, result[:winner][:rationale])
    assert_equal 2, result[:rankings].size
    assert result[:rankings].all? { |r| r[:score] == 0.5 }
  end

  test "selected ID not in candidates fills missing with 0.4" do
    photo = create_photo_media
    ai = create_ai_media

    # Return rankings with a ghost ID that's not a candidate
    stub_rankings_response(
      rankings: [{ id: 999999, score: 0.95 }, { id: photo.id, score: 0.6 }],
      rationale: "Ghost candidate"
    )

    result = HeroImageSelector.new(@post).select([photo, ai])
    # Ghost ID filtered out, photo is ranked, ai gets 0.4 fill
    assert_equal photo.id, result[:winner][:media_id]
    ai_ranking = result[:rankings].find { |r| r[:media_id] == ai.id }
    assert_equal 0.4, ai_ranking[:score]
  end

  test "API error falls back to first candidate with uniform scores" do
    photo = create_photo_media
    ai = create_ai_media

    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API down")

    result = HeroImageSelector.new(@post).select([photo, ai])
    assert_equal photo.id, result[:winner][:media_id]
    assert_match(/Fallback/, result[:winner][:rationale])
    assert_equal 2, result[:rankings].size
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
    assert_equal photo.id, result[:winner][:media_id]
    assert_equal "Only candidate", result[:winner][:rationale]
    assert_equal [{ media_id: photo.id, score: 1.0 }], result[:rankings]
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
      content: { rankings: [{ id: ai.id, score: 0.8 }, { id: photo.id, score: 0.7 }], rationale: "Good" }.to_json,
      stop_reason: "end_turn",
      metadata: {}
    })

    HeroImageSelector.new(@post).select([ai, photo])

    assert_includes captured_prompt, "ai_generated"
    assert_includes captured_prompt, "utility bills"
    assert_includes captured_prompt, "Sunset over Oakland"
  end

  # ─── New: Rankings-specific tests ───

  test "rankings include all candidates with scores" do
    photo1 = create_photo_media(visual_desc: "Golden Gate Bridge at sunset")
    photo2 = create_photo_media(visual_desc: "City Hall protest")
    ai = create_ai_media

    stub_rankings_response(
      rankings: [
        { id: ai.id, score: 0.9 },
        { id: photo1.id, score: 0.7 },
        { id: photo2.id, score: 0.5 }
      ]
    )

    result = HeroImageSelector.new(@post).select([photo1, photo2, ai])

    assert_equal 3, result[:rankings].size
    candidate_ids = [photo1.id, photo2.id, ai.id].sort
    ranked_ids = result[:rankings].map { |r| r[:media_id] }.sort
    assert_equal candidate_ids, ranked_ids
  end

  test "partial rankings fill missing candidates with 0.4" do
    photo = create_photo_media
    ai = create_ai_media
    chart = create_chart_media

    # Only rank 2 of 3 candidates
    stub_rankings_response(
      rankings: [{ id: ai.id, score: 0.9 }, { id: photo.id, score: 0.7 }]
    )

    result = HeroImageSelector.new(@post).select([photo, ai, chart])

    assert_equal 3, result[:rankings].size
    chart_ranking = result[:rankings].find { |r| r[:media_id] == chart.id }
    assert_equal 0.4, chart_ranking[:score]
  end

  test "score clamping keeps values in 0.0-1.0 range" do
    photo = create_photo_media
    ai = create_ai_media

    stub_rankings_response(
      rankings: [{ id: ai.id, score: 1.5 }, { id: photo.id, score: -0.3 }]
    )

    result = HeroImageSelector.new(@post).select([photo, ai])

    ai_ranking = result[:rankings].find { |r| r[:media_id] == ai.id }
    photo_ranking = result[:rankings].find { |r| r[:media_id] == photo.id }
    assert_equal 1.0, ai_ranking[:score]
    assert_equal 0.0, photo_ranking[:score]
  end

  test "winner is the highest-scored candidate" do
    photo = create_photo_media(visual_desc: "Stunning landscape")
    ai = create_ai_media

    stub_rankings_response(
      rankings: [{ id: photo.id, score: 0.95 }, { id: ai.id, score: 0.6 }]
    )

    result = HeroImageSelector.new(@post).select([photo, ai])
    assert_equal photo.id, result[:winner][:media_id]
    assert_equal 0.95, result[:winner][:score]
  end
end
