class PostGenerationService
  include PostGenerationCore

  def initialize(content_bundle, llm: nil, processing_run: nil, thinking_mode: :standard, newsroom: nil)
    @bundle = content_bundle
    @newsroom = newsroom || derive_newsroom_from_bundle(content_bundle)
    @thinking_mode = thinking_mode
    model = thinking_mode == :max_thinking ? AnthropicAdapter::MODEL_OPUS : AnthropicAdapter::MODEL_SONNET
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: model))
    @processing_run = processing_run
  end

  def generate!
    # Enforce minimum date - don't generate posts for old content
    min_date = AppConstants.min_publish_date
    root_date = @bundle.root_content_source&.published_at&.to_date
    if root_date && root_date < min_date
      Rails.logger.info "[PostGenerationService] Skipping bundle #{@bundle.id}: published #{root_date} is before #{min_date}"
      return nil
    end

    # Create or reuse draft post (race safety: another job may have created one)
    draft_title = "Draft: #{@bundle.display_headline || @bundle.root_content_source.raw_content.to_s.truncate(50)}"
    post = nil
    author = derive_author
    byline = derive_byline_override
    begin
      Post.transaction(requires_new: true) do
        post = Post.create!(
          content_bundle: @bundle,
          author: author,
          newsroom: @newsroom,
          title: draft_title,
          status: :draft,
          generation_status: :generating,
          visibility: :public,
          display_date: @bundle.root_content_source&.published_at,
          byline_override: byline
        )
        post.post_authors.create!(user_id: author.id, position: 0)
      end
    rescue ActiveRecord::RecordNotUnique
      # Another job already created a post for this bundle — reuse it
      # Reload bundle to clear stale association cache (the failed create! may have dirtied it)
      @bundle.reload
      post = Post.find_by!(content_bundle_id: @bundle.id)
      post.update!(generation_status: :generating) unless post.generation_status_generated? || post.generation_status_edited?
    end
    @post = post

    # Link ProcessingRun → Post so post.processing_runs returns correct runs.
    # Without this, StaleRunCleanupService#retry_failed_posts! can't deduplicate errors.
    @processing_run&.update_column(:post_id, post.id) if @processing_run&.post_id.nil?

    begin
      # Run the 2-phase pipeline
      result = run_generation_pipeline

      # Persist generated content + featured image + caption in one save under
      # stale-tolerant retry. Concurrent paths (StaleRunCleanupService,
      # PostReingestJob, admin edits) can bump lock_version while we're in
      # the LLM phases above, so split-update! sequences race; one save with
      # reload-on-stale is robust.
      save_post_robustly!(post) do |p|
        p.assign_attributes(
          title: result[:structured][:title],
          subtitle: result[:structured][:subtitle],
          structured_content: build_structured_content(result[:structured], outline: result[:outline]),
          research_context: build_research_context(result[:research]),
          outline: build_outline_data(result[:outline], research: result[:research]),
          research_briefing: result[:research_briefing],
          generation_prompt: result[:generation_prompt],
          generation_response: result[:raw_response],
          generation_status: :generated,
          generated_at: Time.current,
          async_job_type: nil,
          async_job_started_at: nil
        )

        featured_media_id = result[:outline]&.dig(:featured_media_id)
        attach_featured_image(p, featured_media_id)

        caption = result[:outline]&.dig(:featured_media_caption)
        p.image_caption = caption if caption.present?
      end

      # Save channel classifications
      save_channel_classifications(post, result[:structured][:channels])

      # Phase 4: Auto-generate X thread (non-fatal)
      auto_generate_x_thread!(post, author)

      # Notify author that their draft is ready for review
      AdminMailer.post_draft_ready(post).deliver_later

    rescue PostResearchService::ResearchFailedError => e
      # Research phase incomplete — robustly mark the post failed even if
      # another path bumped lock_version while we were in research.
      mark_post_failed_robustly!(post)
      Rails.logger.error("[PostGeneration] Research failed for bundle #{@bundle.id}: #{e.message}")
      Sentry.capture_exception(e, extra: { bundle_id: @bundle.id, post_id: post.id, phase: "research", outline_only: post.outline_only? }) if defined?(Sentry)
      raise
    rescue => e
      # Classify error type for logging
      error_type = case e
      when ->(err) { err.class.name.start_with?("Anthropic::") && err.class.name.include?("RateLimit") }
        "transient"
      when ->(err) { err.class.name.start_with?("Anthropic::") }
        "api_error"
      else
        "unknown"
      end

      mark_post_failed_robustly!(post)
      Rails.logger.error("[PostGeneration] #{error_type.capitalize} error for bundle #{@bundle.id}: #{e.class} - #{e.message}")

      # Report non-transient errors to Sentry
      if error_type != "transient" && defined?(Sentry)
        Sentry.capture_exception(e, extra: { bundle_id: @bundle.id, post_id: post.id, phase: "generation", error_type: error_type, outline_only: post.outline_only? })
      end

      raise
    end

    post
  end

  private

  # Phase 4: Auto-generate X thread after post generation.
  # Non-fatal — post generation succeeds regardless of X thread outcome.
  def auto_generate_x_thread!(post, creator)
    return if post.outline_only?
    return if post.x_threads.where(target_account: "personal", posting_mode: "auto").where.not(generation_status: "failed").exists?

    x_thread = XThread.create!(
      post: post,
      created_by: creator,
      tweets: [],
      posting_mode: "auto",
      generation_status: "generating",
      generation_started_at: Time.current,
      source_content_hash: Digest::SHA256.hexdigest(post.structured_content.to_json)
    )
    XThreadAutoDesignJob.perform_later(x_thread.id)
    Rails.logger.info("[PostGeneration] Auto-generated XThread##{x_thread.id} for Post##{post.id}")
  rescue StandardError => e
    Rails.logger.error("[PostGeneration] Auto X thread failed for Post##{post.id}: #{e.class}: #{e.message}")
    Sentry.capture_exception(e, extra: { post_id: post.id }) if defined?(Sentry)
  end

  # Derive author from the bundle's X pipeline chain.
  # Falls back to Garry with Sentry alert if chain is broken.
  def derive_author
    author = @bundle.root_content_source&.x_post&.x_account&.writer
    unless author
      Rails.logger.warn "[PostGeneration] Bundle #{@bundle.id}: no x_account writer, falling back to Garry"
      Sentry.capture_message("PostGeneration author fallback", extra: { bundle_id: @bundle.id }) if defined?(Sentry)
      author = User.garry_tan
    end
    raise "Cannot determine post author for bundle #{@bundle.id}" unless author
    author
  end

  # For external X accounts without a linked User, use the account's display_name
  # as the byline so the post shows "By Kane Sutter" instead of "By Garry Tan".
  #
  # Checks the root content source's x_account first. If nil (e.g., Kane retweeted
  # @pmarca whose tweet is the root but pmarca isn't tracked), falls back to the
  # ingesting_x_account stored on the bundle (the account whose sync created it).
  def derive_byline_override
    x_account = @bundle.root_content_source&.x_post&.x_account
    x_account ||= @bundle.ingesting_x_account
    return nil unless x_account
    return nil if x_account.writer.present? # has a linked User — use normal byline

    x_account.display_name.presence || "@#{x_account.username}"
  end

  def derive_newsroom_from_bundle(bundle)
    # Per-newsroom independence (Schema C): bundle.newsroom is the canonical
    # source. Regeneration callers can pass newsroom: explicitly; otherwise we
    # require the bundle to know which newsroom owns it. The legacy
    # Newsroom.default fallback was removed because it silently misrouted
    # RA Posts into GL — now we fail loudly so the misroute can be caught
    # at the call site (see CONTENT_PIPELINE.md "per-newsroom routing").
    bundle.post&.newsroom || bundle.newsroom || raise(
      ArgumentError,
      "PostGenerationService cannot infer newsroom for ContentBundle##{bundle.id} " \
      "— bundle.newsroom is nil and there's no existing post. Pass newsroom: explicitly."
    )
  end
end
