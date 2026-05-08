# Auto-generates a featured hero image for posts via AI, then uses
# HeroImageSelector to rank ALL candidates and pick the best image.
#
# Pipeline:
#   ┌─────────────────────────────────────────────────────────────┐
#   │  GUARD: skip if not generated/edited, or has no bundle     │
#   │  Record @initial_featured_id for admin intervention check  │
#   ├─────────────────────────────────────────────────────────────┤
#   │  STAGE A: GENERATE AI IMAGE                                │
#   │  1. ImageConceptService → 3 concepts                      │
#   │  2. select_best_concept (Sonnet) → pick #1                │
#   │  3. generate_with_fallback:                                │
#   │     try concept #1 → ContentPolicyError? → try #2 → #3   │
#   │     Each attempt: new ContentMedia, mark_error! on fail   │
#   │  4. ImageCaptionService → caption (failure = no caption)   │
#   ├─────────────────────────────────────────────────────────────┤
#   │  STAGE B: SELECT & RANK ALL CANDIDATES                     │
#   │  5. Gather candidates (pre-filter text_heavy_screenshot?)  │
#   │  6. HeroImageSelector → rank ALL → {winner:, rankings:}   │
#   │  7. save_rankings → batch SQL update hero_score metadata   │
#   │  8. Admin intervention check → attach winner               │
#   └─────────────────────────────────────────────────────────────┘
#
# Cost: ~$0.12-0.17/post (Sonnet concepts + GPT Image 1.5 + Sonnet caption + Sonnet selector)
# Timeout: 5 minutes hard limit
#
class GenerateFeaturedImageJob < HighMemoryJob
  self.priority = Priority::Pipeline
  limits_concurrency to: 1, key: ->(post_id) { "featured_image_#{post_id}" }

  def perform(post_id)
    Timeout.timeout(5.minutes) do
      @post = Post.find(post_id)
      @initial_featured_id = @post.featured_content_media_id
      return unless should_generate?

      @bundle = @post.content_bundle
      return log_skip("no bundle") unless @bundle

      # Stage A: Generate AI image
      ai_media = generate_ai_image
      return unless ai_media # All concepts failed content policy or generation errored

      # Stage B: Rank all candidates and select best
      select_and_attach_hero(ai_media)
    end
  rescue ActiveRecord::RecordNotFound
    Rails.logger.error("[GenerateFeaturedImageJob] Post #{post_id} not found")
  rescue Timeout::Error
    Rails.logger.error("[GenerateFeaturedImageJob] Timeout for Post##{post_id} (5 min limit)")
  rescue => e
    Rails.logger.error("[GenerateFeaturedImageJob] Post##{post_id}: #{e.class} - #{e.message}")
    Rails.logger.error(e.backtrace.first(5).join("\n"))
  end

  private

  def should_generate?
    unless %w[generated edited].include?(@post.generation_status)
      log_skip("generation_status=#{@post.generation_status}")
      return false
    end

    true
  end

  # ─── Stage A: Generate AI Image ───

  def generate_ai_image
    concepts = generate_concepts
    return nil if concepts.empty?

    ranked = rank_concepts(concepts)
    generate_with_fallback(ranked)
  end

  def generate_concepts
    service = ImageConceptService.new(@post, style: image_style)
    concepts = service.generate
    Rails.logger.info("[GenerateFeaturedImageJob] Post##{@post.id}: #{concepts.size} concepts generated")
    concepts
  rescue => e
    Rails.logger.error("[GenerateFeaturedImageJob] Concept generation failed: #{e.class} - #{e.message}")
    []
  end

  def image_style
    @image_style ||= ImageStyles.for_post(@post)
  end

  def rank_concepts(concepts)
    return concepts if concepts.size <= 1

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      system: concept_selection_prompt,
      messages: [{ role: :user, content: format_concepts_for_selection(concepts) }],
      max_tokens: 200
    )

    parse_ranked_concepts(response[:content], concepts)
  rescue => e
    Rails.logger.warn("[GenerateFeaturedImageJob] Concept ranking failed: #{e.message}, using original order")
    concepts
  end

  def generate_with_fallback(concepts)
    concepts.each_with_index do |concept, i|
      media = create_ai_media_record(concept)

      begin
        ImageGenerationService.new(media: media, concept: concept, style: image_style).generate!

        # Caption (best effort — attach image even if caption fails)
        begin
          caption = ImageCaptionService.new(@post, media).generate
          @post.update(image_caption: caption) if caption.present?
        rescue => e
          Rails.logger.warn("[GenerateFeaturedImageJob] Caption failed for Post##{@post.id}: #{e.message}")
        end

        Rails.logger.info("[GenerateFeaturedImageJob] Post##{@post.id}: image generated (concept ##{i + 1})")
        return media
      rescue ImageGenerationService::ContentPolicyError => e
        Rails.logger.warn("[GenerateFeaturedImageJob] Content policy (concept ##{i + 1}): #{e.message}")
        media.mark_error!("Content policy: #{e.message}")
      rescue => e
        Rails.logger.error("[GenerateFeaturedImageJob] Generation failed (concept ##{i + 1}): #{e.class} - #{e.message}")
        media.mark_error!(e.message)
        return nil # Non-policy errors: don't try more concepts
      end
    end

    Rails.logger.warn("[GenerateFeaturedImageJob] Post##{@post.id}: all #{concepts.size} concepts failed content policy")
    nil
  end

  def create_ai_media_record(concept)
    source = ContentSource.create!(
      newsroom: @bundle.newsroom,
      source_type: :ai_generated_image,
      source_url: "ai-image://#{SecureRandom.uuid}",
      title: "AI generated: #{@post.title.to_s.truncate(80)}",
      crawl_status: :crawl_complete,
      metadata: {
        "concept" => concept,
        "model" => "gpt-image-1.5",
        "post_id" => @post.id,
        "auto_generated" => true
      }
    )

    @bundle.content_bundle_items.create!(
      content_source: source,
      role: :ai_generated_image,
      position: @bundle.content_bundle_items.maximum(:position).to_i + 1
    )

    source.content_media.create!(
      media_type: :photo,
      processing_status: :downloading,
      metadata: { "source" => "ai_generated", "concept" => concept.truncate(500), "auto_generated" => true }
    )
  end

  # ─── Stage B: Select & Rank All Candidates ───

  def select_and_attach_hero(ai_media)
    candidates = gather_candidates(ai_media)
    result = begin
      HeroImageSelector.new(@post).select(candidates)
    rescue => e
      Rails.logger.warn("[GenerateFeaturedImageJob] HeroImageSelector crashed: #{e.message} — falling back to AI image")
      nil
    end

    # Save rankings regardless of which image wins (for admin gallery sort order)
    save_rankings(result&.dig(:rankings))

    selected_id = result&.dig(:winner, :media_id) || ai_media.id
    rationale = result&.dig(:winner, :rationale) || "fallback to AI-generated image"

    # Re-check guard: admin may have changed image during job
    @post.reload
    if @post.featured_content_media_id != @initial_featured_id
      log_skip("featured image changed during job (admin intervention)")
      return
    end

    @post.update!(featured_content_media_id: selected_id)
    Rails.logger.info("[GenerateFeaturedImageJob] Post##{@post.id}: featured image set to ContentMedia##{selected_id} (#{rationale})")
  end

  def gather_candidates(ai_media)
    formatter = ContentBundleFormatter.new(@bundle)
    existing = formatter.all_bundle_media.select(&:displayable_as_image?)

    # Pre-filter text-heavy screenshots (>500 chars of extracted text)
    filtered = existing.reject { |m| text_heavy_screenshot?(m) }
    filtered = existing if filtered.empty?

    # Include AI media if not already in the list
    unless filtered.any? { |m| m.id == ai_media.id }
      filtered << ai_media
    end

    filtered
  end

  def text_heavy_screenshot?(media)
    return false if media.ai_generated?
    media.extracted_text.to_s.length > 500
  end

  def save_rankings(rankings)
    return if rankings.blank?

    ids = rankings.map { |r| r[:media_id] }
    cases = rankings.map { |r|
      ContentMedia.sanitize_sql_array(
        ["WHEN id = ? THEN jsonb_set(COALESCE(metadata, '{}'), '{hero_score}', ?)",
         r[:media_id].to_i,
         r[:score].to_f.round(2).to_s]
      )
    }.join(" ")

    ContentMedia.where(id: ids).update_all("metadata = CASE #{cases} END")
    Rails.logger.info("[GenerateFeaturedImageJob] Saved hero_score for #{rankings.size} candidates")
  rescue => e
    Rails.logger.error("[GenerateFeaturedImageJob] save_rankings failed (non-fatal): #{e.message}")
  end

  # ─── Concept Selection Helpers ───

  def concept_selection_prompt
    <<~SYS
      You are selecting the best image concept for a blog post's featured hero image.
      Pick the ONE concept that will be most visually striking at both card size (400px)
      and hero size (1536px). Prefer single-metaphor compositions with emotional immediacy.

      Return ONLY a JSON object: {"best_index": 1}
      (1-indexed, referring to the concept number)
    SYS
  end

  def format_concepts_for_selection(concepts)
    parts = ["ARTICLE: #{@post.title}\n"]
    concepts.each_with_index do |c, i|
      parts << "Concept #{i + 1}: #{c}"
    end
    parts.join("\n\n")
  end

  def parse_ranked_concepts(raw, concepts)
    return concepts if raw.blank?

    json_match = raw.match(/\{[^}]+\}/)
    return concepts unless json_match

    parsed = JSON.parse(json_match[0])
    best = parsed["best_index"].to_i - 1  # Convert 1-indexed response to 0-based array index

    if best >= 0 && best < concepts.size
      # Put best first, keep others in original order
      ranked = [concepts[best]]
      concepts.each_with_index { |c, i| ranked << c unless i == best }
      ranked
    else
      concepts
    end
  rescue JSON::ParserError
    concepts
  end

  def log_skip(reason)
    Rails.logger.info("[GenerateFeaturedImageJob] Skip Post##{@post&.id}: #{reason}")
  end
end
