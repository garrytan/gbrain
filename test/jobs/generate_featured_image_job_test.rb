require "test_helper"

class GenerateFeaturedImageJobTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  setup do
    @post = posts(:published_post)
    @post.update_columns(
      generation_status: "generated",
      featured_content_media_id: nil
    )
    @bundle = @post.content_bundle || create_bundle_for_post(@post)

    # Catch-all default for any AnthropicAdapter chat call not covered by a
    # more-specific .with(...) matcher below. Required because this class
    # uses uses_factory_llm_stubs! to opt out of the global setup-block stub.
    stub_anthropic_adapter

    # Stub all external services by default
    stub_concept_generation(["A golden key melting into sand", "A house of cards built from bills", "A cracked foundation with a flower"])
    stub_concept_selection(1)
    stub_image_generation
    stub_caption_generation("A conceptual illustration")
    # HeroImageSelector: when only 1 candidate (just the AI image), it returns
    # it directly with no LLM call. Most tests hit this path naturally.
  end

  # ─── Happy Path ───

  test "full pipeline: concept → generate → caption → attach" do
    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert @post.featured_content_media_id.present?, "Should have featured image"
    assert_equal "A conceptual illustration", @post.image_caption
  end

  test "creates ContentSource and ContentMedia with auto_generated metadata" do
    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    media = @post.featured_content_media
    assert media.present?, "Should have featured media"

    source = media.content_source
    assert_equal "ai_generated_image", source.source_type
    assert source.metadata["auto_generated"]
    assert source.metadata["concept"].present?

    assert media.metadata["auto_generated"]
    assert_equal "ai_generated", media.metadata["source"]
  end

  # ─── Guards ───

  test "runs with outline-set featured image and hero selector can replace it" do
    existing_media = create_media_for_bundle(@bundle)
    @post.update_columns(featured_content_media_id: existing_media.id)

    # Hero selector prefers AI image over the existing outline-set photo
    HeroImageSelector.any_instance.stubs(:select).returns(nil) # nil → falls back to AI image

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert @post.featured_content_media_id.present?, "Should have featured image"
    assert_not_equal existing_media.id, @post.featured_content_media_id, "Should replace outline image with AI image"
    media = ContentMedia.find(@post.featured_content_media_id)
    assert_equal "ai_generated", media.metadata["source"]
  end

  test "skips when post generation_status is not generated or edited" do
    @post.update_columns(generation_status: "generating")

    ImageConceptService.any_instance.expects(:generate).never

    GenerateFeaturedImageJob.perform_now(@post.id)
  end

  test "skips when post has no bundle" do
    @post.update_columns(content_bundle_id: nil)

    ImageConceptService.any_instance.expects(:generate).never

    GenerateFeaturedImageJob.perform_now(@post.id)
  end

  test "handles post not found gracefully" do
    assert_nothing_raised do
      GenerateFeaturedImageJob.perform_now(-1)
    end
  end

  # ─── Concept Generation Failures ───

  test "returns cleanly when concept generation raises" do
    ImageConceptService.any_instance.stubs(:generate).raises(StandardError, "API down")

    assert_nothing_raised do
      GenerateFeaturedImageJob.perform_now(@post.id)
    end

    @post.reload
    assert_nil @post.featured_content_media_id
  end

  test "returns cleanly when concepts are empty" do
    stub_concept_generation([])

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert_nil @post.featured_content_media_id
  end

  # ─── Content Policy Fallback ───

  test "content policy on concept #1 falls through to concept #2" do
    # Use sequence: first call raises, subsequent calls succeed
    seq = sequence("generation")
    ImageGenerationService.any_instance.expects(:generate!).in_sequence(seq)
      .raises(ImageGenerationService::ContentPolicyError, "Content policy violation")
    ImageGenerationService.any_instance.expects(:generate!).in_sequence(seq)

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert @post.featured_content_media_id.present?, "Should succeed on concept #2"

    # First media should be marked error
    error_media = ContentMedia.where(processing_status: :error).order(:id).last
    assert error_media.present?
    assert_match(/Content policy/, error_media.last_error)
  end

  test "all 3 concepts fail content policy: no featured image set" do
    ImageGenerationService.any_instance.stubs(:generate!).raises(
      ImageGenerationService::ContentPolicyError, "Content policy violation"
    )

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert_nil @post.featured_content_media_id
  end

  test "non-policy generation error stops trying more concepts" do
    ImageGenerationService.any_instance.stubs(:generate!).raises(
      StandardError, "Network timeout"
    )

    initial_count = ContentMedia.count

    GenerateFeaturedImageJob.perform_now(@post.id)

    # Should only create 1 media record (doesn't try concepts 2 and 3)
    assert_equal initial_count + 1, ContentMedia.count, "Should only try one concept for non-policy errors"
  end

  # ─── Caption Failure ───

  test "caption failure still attaches image without caption" do
    ImageCaptionService.any_instance.stubs(:generate).raises(StandardError, "Caption API down")

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert @post.featured_content_media_id.present?, "Image should be attached despite caption failure"
  end

  # ─── Hero Selection ───

  test "hero selector picks existing photo over AI when better" do
    existing_photo = create_media_for_bundle(@bundle, visual_desc: "Beautiful sunset over Oakland hills")

    # With multiple candidates, hero selector makes an LLM call.
    # Stub it to return the existing photo as winner.
    HeroImageSelector.any_instance.stubs(:select).returns({
      winner: { media_id: existing_photo.id, rationale: "Evocative photo", score: 0.95 },
      rankings: [
        { media_id: existing_photo.id, score: 0.95 }
      ]
    })

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert_equal existing_photo.id, @post.featured_content_media_id
  end

  test "falls back to AI image when hero selector returns nil" do
    HeroImageSelector.any_instance.stubs(:select).returns(nil)

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert @post.featured_content_media_id.present?, "Should fall back to AI image when selector returns nil"
    media = ContentMedia.find(@post.featured_content_media_id)
    assert_equal "ai_generated", media.metadata["source"]
  end

  test "falls back to AI image when hero selector crashes" do
    # HeroImageSelector#select has its own rescue, so this scenario (select raising
    # past its rescue) is effectively impossible in production. But verify the job's
    # rescue wrapper still attaches the AI image as fallback.
    HeroImageSelector.any_instance.stubs(:select).raises(StandardError, "LLM call failed")

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert @post.featured_content_media_id.present?, "Should fall back to AI image when selector raises"
    media = ContentMedia.find(@post.featured_content_media_id)
    assert_equal "ai_generated", media.metadata["source"]
  end

  # ─── Race Condition Guard ───

  test "does not overwrite admin-set featured image during job" do
    admin_media = create_media_for_bundle(@bundle)

    # Simulate: admin changes the featured image DURING the job
    # (between job start and hero selection). The reload guard should
    # detect that featured_content_media_id changed from its initial value.
    original_gather = GenerateFeaturedImageJob.instance_method(:gather_candidates)
    GenerateFeaturedImageJob.any_instance.stubs(:gather_candidates).with do |ai_media|
      # Admin sets a different image during the job
      @post.update_columns(featured_content_media_id: admin_media.id)
      true
    end.returns([admin_media])

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    # Admin's choice should be preserved
    assert_equal admin_media.id, @post.featured_content_media_id
  end

  test "hero selector keeps outline image when it scores better than AI" do
    existing_photo = create_media_for_bundle(@bundle, visual_desc: "Beautiful sunset over Oakland hills")
    @post.update_columns(featured_content_media_id: existing_photo.id)

    # Hero selector prefers the existing photo
    HeroImageSelector.any_instance.stubs(:select).returns({
      winner: { media_id: existing_photo.id, rationale: "Evocative photo", score: 0.95 },
      rankings: [{ media_id: existing_photo.id, score: 0.95 }]
    })

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert_equal existing_photo.id, @post.featured_content_media_id
  end

  # ─── Timeout ───

  test "timeout rescue exits cleanly" do
    ImageConceptService.any_instance.stubs(:generate).raises(Timeout::Error, "execution expired")

    assert_nothing_raised do
      GenerateFeaturedImageJob.perform_now(@post.id)
    end

    @post.reload
    assert_nil @post.featured_content_media_id
  end

  # ─── Post with edited status ───

  test "works for posts with edited generation_status" do
    @post.update_columns(generation_status: "edited")

    GenerateFeaturedImageJob.perform_now(@post.id)

    @post.reload
    assert @post.featured_content_media_id.present?
  end

  # ─── Pre-filter: text_heavy_screenshot? ───

  test "text_heavy_screenshot filters candidates with long extracted_text" do
    job = GenerateFeaturedImageJob.new
    media = ContentMedia.new(
      media_type: :photo,
      extracted_text: "A" * 501,
      metadata: {}
    )
    media.stubs(:content_source).returns(ContentSource.new(source_type: :tweet))

    assert job.send(:text_heavy_screenshot?, media)
  end

  test "text_heavy_screenshot does not filter AI-generated media" do
    job = GenerateFeaturedImageJob.new
    media = ContentMedia.new(
      media_type: :photo,
      extracted_text: "A" * 501,
      metadata: { "source" => "ai_generated" }
    )

    assert_not job.send(:text_heavy_screenshot?, media)
  end

  test "text_heavy_screenshot does not filter short text" do
    job = GenerateFeaturedImageJob.new
    media = ContentMedia.new(
      media_type: :photo,
      extracted_text: "Short caption",
      metadata: {}
    )
    media.stubs(:content_source).returns(ContentSource.new(source_type: :tweet))

    assert_not job.send(:text_heavy_screenshot?, media)
  end

  # ─── parse_ranked_concepts (1-indexed) ───

  test "parse_ranked_concepts with best_index 1 puts first concept in front" do
    job = GenerateFeaturedImageJob.new
    concepts = ["Concept A", "Concept B", "Concept C"]

    result = job.send(:parse_ranked_concepts, '{"best_index": 1}', concepts)

    assert_equal "Concept A", result.first
    assert_equal 3, result.size
  end

  test "parse_ranked_concepts with best_index 3 puts third concept in front" do
    job = GenerateFeaturedImageJob.new
    concepts = ["Concept A", "Concept B", "Concept C"]

    result = job.send(:parse_ranked_concepts, '{"best_index": 3}', concepts)

    assert_equal "Concept C", result.first
    assert_equal ["Concept C", "Concept A", "Concept B"], result
  end

  test "parse_ranked_concepts with best_index 0 (invalid 1-indexed) returns original order" do
    job = GenerateFeaturedImageJob.new
    concepts = ["Concept A", "Concept B", "Concept C"]

    result = job.send(:parse_ranked_concepts, '{"best_index": 0}', concepts)

    assert_equal concepts, result
  end

  test "parse_ranked_concepts with out-of-bounds index returns original order" do
    job = GenerateFeaturedImageJob.new
    concepts = ["Concept A", "Concept B", "Concept C"]

    result = job.send(:parse_ranked_concepts, '{"best_index": 4}', concepts)

    assert_equal concepts, result
  end

  # ─── save_rankings ───

  test "save_rankings writes hero_score to ContentMedia metadata" do
    media1 = create_media_for_bundle(@bundle)
    media2 = create_media_for_bundle(@bundle)

    job = GenerateFeaturedImageJob.new
    job.send(:save_rankings, [
      { media_id: media1.id, score: 0.9 },
      { media_id: media2.id, score: 0.3 }
    ])

    media1.reload
    media2.reload
    assert_equal 0.9, media1.metadata["hero_score"]
    assert_equal 0.3, media2.metadata["hero_score"]
  end

  test "save_rankings failure is non-fatal" do
    job = GenerateFeaturedImageJob.new

    # Pass invalid data — should rescue and not raise
    assert_nothing_raised do
      job.send(:save_rankings, [{ media_id: -999, score: 0.5 }])
    end
  end

  test "save_rankings with empty input is a no-op" do
    job = GenerateFeaturedImageJob.new

    assert_nothing_raised do
      job.send(:save_rankings, [])
      job.send(:save_rankings, nil)
    end
  end

  private

  def create_bundle_for_post(post)
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/test/#{SecureRandom.hex(4)}"
    )
    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single,
      completeness_status: :bundle_complete
    )
    post.update_columns(content_bundle_id: bundle.id)
    bundle
  end

  def create_media_for_bundle(bundle, visual_desc: "A test image")
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://example.com/#{SecureRandom.hex(4)}"
    )
    bundle.content_bundle_items.create!(
      content_source: source,
      role: :linked_article,
      position: bundle.content_bundle_items.maximum(:position).to_i + 1
    )
    source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      visual_description: visual_desc,
      metadata: { "width" => 1200, "height" => 800 }
    )
  end

  # ─── Stubs ───

  def stub_concept_generation(concepts)
    ImageConceptService.any_instance.stubs(:generate).returns(concepts)
  end

  def stub_concept_selection(best_index)
    # Scoped to concept-ranking prompt only — won't intercept HeroImageSelector's
    # Sonnet call (which uses "selecting the best FEATURED HERO IMAGE").
    # best_index is 1-indexed (matching the prompt's expected response format).
    AnthropicAdapter.any_instance.stubs(:chat).with { |opts|
      opts[:system].to_s.include?("selecting the best image concept")
    }.returns({
      content: { best_index: best_index }.to_json,
      stop_reason: "end_turn",
      metadata: {}
    })
  end

  def stub_image_generation
    ImageGenerationService.any_instance.stubs(:generate!)
  end

  def stub_caption_generation(caption)
    ImageCaptionService.any_instance.stubs(:generate).returns(caption)
  end
end
