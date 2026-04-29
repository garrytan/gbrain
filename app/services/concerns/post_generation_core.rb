# Shared logic for post generation (new posts) and regeneration (existing posts)
# Both PostGenerationService and PostRegenerationService include this module.
module PostGenerationCore
  extend ActiveSupport::Concern
  include LlmResponseParser

  # Cooperative deadline check — raised at safe points between phases so jobs
  # can time out cleanly without relying on Timeout.timeout thread interruption.
  class DeadlineExceeded < StandardError; end

  def check_deadline!
    return unless @deadline
    return if Time.current <= @deadline
    overshoot = (Time.current - @deadline).round(1)
    raise DeadlineExceeded, "exceeded deadline by #{overshoot}s"
  end

  # Save a post robustly under concurrent updates. Generation runs for ~30-90s
  # in LLM phases, during which other paths (StaleRunCleanupService cron,
  # PostReingestJob, admin edits) can update the same row and bump
  # lock_version. Without this, the long-running generator's final
  # `post.update!` raises StaleObjectError and we mark the ingestion failed
  # even though the LLM work succeeded.
  #
  # The block is the source of truth for what to write — on a stale collision
  # we reload the post (picking up whoever-else's columns) and re-yield so
  # the generator's just-computed content wins for the columns it owns.
  # The Phase 1+2 LLM work was expensive; throwing it away on a benign
  # concurrent edit is the wrong tradeoff.
  def save_post_robustly!(post, attempts: 3)
    last_error = nil
    attempts.times do |i|
      yield(post)
      begin
        post.save!
        return post
      rescue ActiveRecord::StaleObjectError => e
        last_error = e
        Rails.logger.warn(
          "[PostGeneration] StaleObjectError on Post##{post.id} (attempt #{i + 1}/#{attempts}) — reloading and reapplying"
        )
        post.reload
      end
    end
    raise last_error
  end

  # Failure-path companion to save_post_robustly!. The exception handler in
  # generation/regeneration runs after Phase 1/2 have potentially yielded the
  # GIL for tens of seconds — by the time we mark generation_status: :failed
  # another path may have bumped lock_version. Skip the lock check on this
  # specific defensive write (it touches only generation-pipeline columns
  # the user UI never edits) so the post lands in a definitely-failed state
  # regardless of concurrent activity.
  #
  # update_columns bypasses callbacks, so we explicitly invalidate the
  # homepage + post-show caches that after_commit would have fired —
  # otherwise a previously-generated Post that fails regeneration retains
  # stale page caches showing the prior content until TTL expires.
  def mark_post_failed_robustly!(post)
    post.update_columns(
      generation_status: "failed",
      async_job_type: nil,
      async_job_started_at: nil,
      updated_at: Time.current
    )
    post.invalidate_content_caches! if post.respond_to?(:invalidate_content_caches!)
  rescue StandardError => e
    # Cache invalidation must never block the failure write.
    Rails.logger.warn "[PostGeneration] cache invalidation after failure mark failed (non-fatal): #{e.class}: #{e.message}"
  end

  # Single source of truth for article type classification.
  # Referenced by PostResearchService (schema enum), PostPromptBuilder (type-specific instructions),
  # ContextClassifierService (reclassification), and eval judges (type-aware scoring).
  #
  #   ┌───────────────────────┬──────────────────────────┬──────────────────────────┐
  #   │  Article Type          │  Engine                  │  Closing                 │
  #   ├───────────────────────┼──────────────────────────┼──────────────────────────┤
  #   │ policy_argument        │ Evidence + structure     │ Specific CTA + mechanism │
  #   │ community_defense      │ Personal voice           │ Crescendo manifesto      │
  #   │ tech_vision            │ Wonder + implications    │ Vision/wonder            │
  #   │ profile_piece          │ Subject's humanity       │ Human moment detail      │
  #   │ expose_accountability  │ Follow the money         │ Accountability + action  │
  #   │ character_study        │ One revealing detail     │ Pattern → prediction     │
  #   │ data_demolition        │ THE number               │ Data-demanded conclusion │
  #   │ satire_creative        │ Humor as weapon          │ Punchline = thesis       │
  #   └───────────────────────┴──────────────────────────┴──────────────────────────┘
  #
  ARTICLE_TYPES = %w[
    policy_argument community_defense tech_vision profile_piece
    expose_accountability character_study data_demolition satire_creative
  ].freeze
  DEFAULT_ARTICLE_TYPE = "policy_argument"

  private

  # Run the 3-phase generation pipeline: Research → Write → Source Audit
  # Returns: { research:, outline:, structured:, raw_response:, generation_prompt: }
  #
  # When called from PostRegenerationJob with chain_next: :mega, Phase 3 runs
  # in Part A (LFG), then Part B (MEGA) runs Compare → Research → Write → Audit.
  def run_generation_pipeline
    bundle_id = @bundle.id
    post_id = @post&.id

    # Get revision instructions, associated bundles, and fact-check corrections from post (for regeneration)
    user_prompt = @post&.user_prompt.presence
    associated_bundles = @post&.associated_bundles.to_a || []
    fact_check_corrections = extract_fact_check_corrections(@post)

    if user_prompt.present?
      log_info "Found revision instructions (#{user_prompt.length} chars)"
    end
    if associated_bundles.any?
      log_info "Found #{associated_bundles.length} associated bundles"
    end
    if fact_check_corrections.present?
      log_info "Found #{fact_check_corrections.length} verified fact-check corrections to carry forward"
    end

    # ─────────────────────────────────────────────────────────────
    # PHASE 1: RESEARCH + PLANNING (Agentic, includes optional outline)
    # ─────────────────────────────────────────────────────────────
    log_info "Phase 1: Research + Planning for bundle #{bundle_id}" + (post_id ? " (post #{post_id})" : "")
    @post&.update_column(:generation_status, "phase_1_research") # Don't trigger callbacks
    @processing_run&.start_phase_1!

    # Multi-pass improvement: extract prior generation's self-critique for next pass
    prior_insights = prior_generation_insights
    if prior_insights
      log_info "Multi-pass: injecting #{prior_insights.keys.length} insight categories from prior generation"
    end

    # Synthesis context: explicit param (MEGA run) OR persisted column (prior MEGA's residual).
    synth_ctx = @synthesis_context || @post&.synthesis_context
    if synth_ctx.present?
      log_info "Synthesis: injecting context (compared_at: #{synth_ctx['compared_at']}, " \
               "versions: #{synth_ctx['version_ids_compared']&.length || 0})"
    end

    research_service = PostResearchService.new(
      @bundle,
      llm: @llm,
      post: @post,
      processing_run: @processing_run,
      associated_bundles: associated_bundles,
      thinking_mode: @thinking_mode,
      prior_insights: prior_insights,
      synthesis_context: synth_ctx,
      skip_discovery: @skip_discovery || false,
      deadline: @deadline,
      newsroom: @newsroom
    )
    research = research_service.research!

    # Defensive: research must be a Hash (protects against malformed LLM tool output)
    unless research.is_a?(Hash)
      raise PostResearchService::ResearchFailedError,
        "Research returned #{research.class} instead of Hash: #{research.to_s.truncate(200)}"
    end

    # Normalize outline: LLM sometimes returns it as a JSON string instead of a Hash
    research[:outline] = normalize_outline(research[:outline])

    # Log research results
    prior_takes_count = research[:prior_takes]&.length || 0
    context_count = research[:related_context]&.length || 0
    facts_count = research[:key_facts]&.length || 0
    tool_calls = research[:tool_log]&.length || 0
    log_info "Research complete: #{prior_takes_count} prior takes, #{context_count} context items, #{facts_count} key facts (#{tool_calls} tool calls)"

    # Observability: warn if outline has more sections than evidence items
    evidence_count = research[:evidence_inventory]&.length || 0
    outline_data = research[:outline]
    section_count = outline_data.is_a?(Hash) ? (outline_data[:sections]&.length || 0) : 0
    if section_count > evidence_count && evidence_count > 0
      log_info "WARNING: Outline has #{section_count} sections but only #{evidence_count} evidence items. " \
               "Source density: #{research[:source_density]}. Sections may be padded."
    end

    # Complete Phase 1 with telemetry
    @processing_run&.complete_phase_1!(
      research_prompt: research[:research_prompt],
      research_response: research[:research_response]
    )

    check_deadline!  # Safe point: after Phase 1 research

    # Outline comes from research phase (REQUIRED - all posts need planning)
    outline = research[:outline]
    # Ensure outline has symbol keys (may have string keys if from JSON parsing)
    outline = outline.deep_symbolize_keys if outline.is_a?(Hash)
    if outline
      sections = outline[:sections]&.map { |s| s.is_a?(Hash) ? (s[:header] || s["header"]) : nil }&.compact&.join(", ") || "none"
      featured = outline[:featured_media_id] ? "media ID #{outline[:featured_media_id]}" : "none"
      tweet_embeds = outline[:tweet_embeds]&.length || 0
      log_info "Outline: #{outline[:sections]&.length || 0} sections (#{sections}), featured: #{featured}, #{tweet_embeds} tweet embeds planned"
    else
      log_warn "No outline returned from research phase - this should not happen"
    end

    # Auto-detect thinking depth from research output (unless already set by service constructor)
    unless @thinking_strategy
      @thinking_strategy = ThinkingStrategy.from_research(
        research: research, outline: outline, synthesis_context: synth_ctx
      )
      log_info "ThinkingStrategy: #{@thinking_strategy.label} (deep: #{@thinking_strategy.deep?}#{@thinking_strategy.reason ? ", reason: #{@thinking_strategy.reason}" : ""})"
    end

    # Save default voice/context on post if not already set by admin.
    # Uses the discovered article_type to resolve the matching WritingContext.
    save_voice_and_context_defaults!(outline) if @post

    # ─────────────────────────────────────────────────────────────
    # PARALLEL: RAG MATERIALIZATION + PHASE 1b RESEARCH BRIEFING
    #
    # These are independent operations that can run concurrently:
    # - RAG: creates ContentBundleItems, rechunks/summarizes sources
    # - Briefing: reads Phase 1 research, makes a Sonnet call for admin UI
    #
    # Each future gets a fresh bundle query to avoid AR object sharing.
    # Timing data is collected from each future and merged in one write
    # to avoid JSONB read-modify-write race conditions.
    # ─────────────────────────────────────────────────────────────
    has_rag = research[:discovered_source_ids].present? && !@skip_discovery
    parallel_timings = {}
    research_briefing = nil

    if has_rag
      rag_future = Concurrent::Promises.future do
        ActiveRecord::Base.connection_pool.with_connection do
          rag_start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
          bundle_for_rag = ContentBundle.find(@bundle.id)
          materialize_rag_discoveries_on(bundle_for_rag, research[:discovered_source_ids])
          rag_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - rag_start) * 1000).round
          { "rag_materialization" => { "duration_ms" => rag_ms, "sources" => research[:discovered_source_ids].length } }
        end
      end
    end

    briefing_future = Concurrent::Promises.future do
      ActiveRecord::Base.connection_pool.with_connection do
        briefing_start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        briefing_result = nil
        begin
          Timeout.timeout(300) do
            briefing_service = ResearchBriefingService.new(
              ContentBundle.find(@bundle.id),
              research: research,
              outline: outline,
              associated_bundles: associated_bundles
            )
            briefing_result = briefing_service.generate!
          end
        rescue Timeout::Error => e
          log_warn "Phase 1b: Research briefing timed out after 300s (non-fatal)"
          Sentry.capture_exception(e, extra: { bundle_id: bundle_id, post_id: post_id }) if defined?(Sentry)
        rescue => e
          log_warn "Phase 1b: Research briefing failed (non-fatal): #{e.class}: #{e.message}"
          Sentry.capture_exception(e, extra: { bundle_id: bundle_id, post_id: post_id, phase: "research_briefing" }) if defined?(Sentry)
        end
        briefing_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - briefing_start) * 1000).round
        section_count = briefing_result&.dig("sections")&.length || 0
        log_info "Phase 1b: Research briefing generated (#{section_count} sections)" if briefing_result
        { result: briefing_result, timing: { "phase_1b_briefing" => { "duration_ms" => briefing_ms, "sections" => section_count } } }
      end
    end

    # Wait for both futures. RAG errors propagate; briefing errors are already rescued inside.
    if has_rag
      rag_timing = rag_future.value!(120)
      parallel_timings.merge!(rag_timing) if rag_timing
      @bundle.reload  # Refresh after RAG materialization in another thread
    end

    briefing_output = briefing_future.value!(320)
    research_briefing = briefing_output[:result]
    parallel_timings.merge!(briefing_output[:timing]) if briefing_output[:timing]

    # Write all parallel timings in one batch to avoid JSONB race
    store_timing_batch(parallel_timings) if parallel_timings.any?

    check_deadline!  # Safe point: after Phase 1b research briefing

    # ─────────────────────────────────────────────────────────────
    # OUTLINE-ONLY MODE: Skip Phase 2 (Write) and Phase 3 (Audit)
    # ─────────────────────────────────────────────────────────────
    if @post&.outline_only?
      if outline.nil?
        raise PostResearchService::ResearchFailedError,
          "Outline-only mode requires an outline but Phase 1 did not produce one"
      end

      log_info "Outline-only mode: skipping Phase 2 and Phase 3"

      stub_title = outline.dig(:hook).to_s.truncate(80, omission: "...").presence || "Outline Draft"
      structured = {
        title: stub_title, subtitle: nil, tldr: nil, body: nil,
        channels: [], related_links: [],
        meta: { confidence: "n/a", confidence_reason: "outline_only mode" }
      }

      return {
        research: research, outline: outline, structured: structured,
        raw_response: nil, generation_prompt: nil,
        research_briefing: research_briefing
      }
    end

    # ─────────────────────────────────────────────────────────────
    # PHASE 2: WRITE (Single call with structured tool)
    # ─────────────────────────────────────────────────────────────
    log_info "Phase 2: Write for bundle #{bundle_id}"
    @post&.update_column(:generation_status, "phase_2_write") # Don't trigger callbacks
    @processing_run&.start_phase_2!

    prompt_builder = nil
    generation_prompt = record_timing("phase_2_prompt_build") do
      prompt_builder = PostPromptBuilder.new(
        @bundle,
        research: research,
        outline: outline,
        user_prompt: user_prompt,
        associated_bundles: associated_bundles,
        fact_check_corrections: fact_check_corrections,
        processing_run: @processing_run,
        research_briefing: research_briefing,
        newsroom: @newsroom
      )
      prompt_builder.build
    end

    # Persist source index for citation resolution (non-fatal if save fails)
    if prompt_builder&.source_index.present? && @post
      begin
        @post.update_column(:source_index, prompt_builder.source_index)
        log_info "[PostGenerationCore] Source index: #{prompt_builder.source_index.length} sources saved"
      rescue StandardError => e
        log_info "[PostGenerationCore] Source index save failed (non-fatal): #{e.message}"
      end
    end

    # Multi-pass: append prior generation insights to Phase 2 prompt
    if prior_insights
      insights_text = format_prior_insights_for_prompt(prior_insights)
      generation_prompt = "#{generation_prompt}\n\n#{insights_text}"
      log_info "Multi-pass: appended #{insights_text.length} chars of prior insights to Phase 2 prompt"
    end

    # Synthesis: append synthesis instructions + best excerpts to Phase 2 prompt
    if synth_ctx.present?
      synthesis_text = format_synthesis_for_prompt(synth_ctx)
      generation_prompt = "#{generation_prompt}\n\n#{synthesis_text}"
      log_info "Synthesis: appended #{synthesis_text.length} chars of synthesis instructions to Phase 2 prompt"
    end

    log_info "Prompt built (#{generation_prompt.length} chars)"

    structured, raw_response = record_timing("phase_2_llm_call") do
      generate_with_tool_use(generation_prompt)
    end

    # Complete Phase 2 with telemetry
    @processing_run&.complete_phase_2!(
      generation_prompt: generation_prompt,
      generation_response: raw_response
    )

    check_deadline!  # Safe point: after Phase 2 write

    # Post-process body: clean up LLM output artifacts
    record_timing("post_process_body") do
      post_process_body!(structured, outline)
    end

    # PHASE 3: FACT-CHECK (MEGA) or SOURCE AUDIT (quick/LFG)
    run_phase_3!(structured, synthesis_context: synth_ctx)

    # Post-process: safety net — strip raw markdown links not in source index
    # Runs AFTER Phase 3 so source audit URLs (verified by Exa) are in the allowlist
    if structured[:body].present?
      structured[:body] = strip_unknown_urls(structured[:body])
    end

    # Log generation results
    log_info "Generated: \"#{structured[:title]}\" (#{structured[:body]&.length || 0} chars body)"
    if structured[:meta].is_a?(Hash) && structured[:meta][:confidence]
      log_info "Confidence: #{structured[:meta][:confidence]} - #{structured[:meta][:confidence_reason]}"
    end

    {
      research: research,
      outline: outline,
      structured: structured,
      raw_response: raw_response,
      generation_prompt: generation_prompt,
      research_briefing: research_briefing
    }
  end

  # Post-process body: clean up LLM output artifacts.
  # Shared by run_generation_pipeline and PostReviseService so post-processing
  # steps stay DRY. Add new steps here — both paths pick them up automatically.
  #
  #   structured[:body]
  #     ├─ apply_tweet_embed_modes    (expand/compact from outline plan)
  #     ├─ strip_duplicate_media_embeds
  #     ├─ strip_broken_media_embeds
  #     ├─ strip_self_quotes
  #     ├─ strip_em_dashes            (AI tell removal)
  #     └─ resolve_citations          ({{cite:N|text}} → [text](url))
  #
  def post_process_body!(structured, outline)
    return unless structured[:body].present?

    if outline&.dig(:tweet_embeds).present?
      structured[:body] = apply_tweet_embed_modes(structured[:body], outline[:tweet_embeds])
    end
    structured[:body] = strip_duplicate_media_embeds(structured[:body])
    structured[:body] = strip_broken_media_embeds(structured[:body])
    structured[:body] = strip_self_quotes(structured[:body])
    structured[:body] = strip_em_dashes(structured[:body])
    structured[:body] = resolve_citations(structured[:body])
  end

  # Run Phase 3: source audit (quick/LFG/revise) or fact-check (MEGA).
  # Shared by run_generation_pipeline and PostReviseService.
  #
  #   ┌─ synthesis_context present? ──► MEGA fact-check (proposals for review)
  #   └─ otherwise ──────────────────► Source audit (auto-apply links)
  #
  def run_phase_3!(structured, synthesis_context: nil)
    return unless structured[:body].present?

    begin
      existing_urls = UrlExtractor.extract(structured[:body], structured[:related_links])

      if synthesis_context.present? && AppConstants.fact_check&.dig(:enabled)
        # MEGA: full fact-check, store proposals for review (NOT auto-applied)
        @post&.update_column(:generation_status, "phase_3_fact_check")
        @processing_run&.start_phase_3!
        fc_result = FactCheckService.new(
          body: structured[:body], mode: :editor, existing_urls: existing_urls, post: @post
        ).check
        structured[:fact_check] = fc_result.merge("status" => "pending_review")
        @processing_run&.complete_phase_3!
      elsif AppConstants.source_audit&.dig(:enabled)
        # Quick/LFG/Revise: source audit (auto-apply links)
        @post&.update_column(:generation_status, "phase_3_source_audit")
        @processing_run&.start_phase_3!
        audit_result = run_source_audit(structured[:body], existing_urls)
        if audit_result&.dig(:audit, :claims_sourced).to_i > 0
          structured[:body] = audit_result[:patched_body]
          # Append source audit URLs to source index so strip_unknown_urls allows them
          append_source_audit_urls(audit_result[:audit])
        end
        structured[:source_audit] = audit_result&.dig(:audit) || {}
        # Merge source audit sub-step timing into ProcessingRun metadata
        if audit_result&.dig(:audit, :timing)
          store_timing("phase_3_source_audit", audit_result[:audit][:timing])
        end
        @processing_run&.complete_phase_3!
      end
    rescue DeadlineExceeded
      raise  # Don't swallow deadline checks
    rescue => e
      log_info "[PostGenerationCore] Phase 3 failed (non-fatal): #{e.class}: #{e.message}"
      Sentry.capture_exception(e) if defined?(Sentry)
      structured[:source_audit] = { error: e.message } unless structured[:fact_check]
      @processing_run&.complete_phase_3!
    end
  end

  # Materialize RAG-discovered sources as ContentBundleItems.
  # Delegates to materialize_rag_discoveries_on with @bundle.
  def materialize_rag_discoveries(discovered_source_ids)
    materialize_rag_discoveries_on(@bundle, discovered_source_ids)
  end

  # Materialize RAG-discovered sources on a given bundle.
  # Extracted so parallel futures can pass a fresh bundle reference.
  # discovered_source_ids: pre-ranked array (frequency descending, first-seen tiebreak)
  def materialize_rag_discoveries_on(bundle, discovered_source_ids)
    max_items = AppConstants.max_rag_sources_per_bundle
    existing_ids = bundle.content_bundle_items.pluck(:content_source_id).to_set
    max_pos = bundle.content_bundle_items.maximum(:position) || 0

    # Filter out sources already in bundle and the current post's own blog_post source
    own_blog_post_source_ids = if @post
      ContentSource.where(source_type: :blog_post)
                   .where("metadata->>'post_id' = ?", @post.id.to_s)
                   .pluck(:id).to_set
    else
      Set.new
    end

    # Exclude sources already in bundle and self-references
    candidates = discovered_source_ids.reject do |source_id|
      next true if existing_ids.include?(source_id) || own_blog_post_source_ids.include?(source_id)
      next true unless ContentSource.exists?(source_id)
      false
    end

    # Always invalidate formatted_context cache when rag discoveries exist —
    # even if no NEW items are created (retry scenario), formatting rules may have changed
    bundle.update!(context_generated_at: nil)

    return if candidates.empty?

    # Create new rag_discovered items
    created_count = 0
    candidates.each do |source_id|
      max_pos += 1
      ContentBundleItem.find_or_create_by!(
        content_bundle: bundle,
        content_source_id: source_id
      ) do |item|
        item.role = :rag_discovered
        item.position = max_pos
      end
      created_count += 1
    rescue ActiveRecord::RecordNotUnique
      # Race safety — item already exists, continue
    end

    # Trim to max if needed (existing rag_discovered + newly created)
    rag_items = bundle.content_bundle_items.where(role: :rag_discovered).to_a
    if rag_items.length > max_items
      # Keep items from current run (higher priority), trim stale items first
      current_run_ids = discovered_source_ids.to_set
      # Sort: current-run items first (keep), then by frequency rank; stale items last (cut)
      items_by_priority = rag_items.sort_by do |item|
        in_current = current_run_ids.include?(item.content_source_id) ? 0 : 1
        rank = discovered_source_ids.index(item.content_source_id) || 999
        [in_current, rank]
      end
      items_to_delete = items_by_priority[max_items..]
      items_to_delete.each(&:destroy!)
      log_info "Trimmed #{items_to_delete.length} rag_discovered items (kept #{max_items})"
    end

    # Re-chunk and summarize long sources (articles, YouTube transcripts, PDFs — not tweets)
    # Lazy rechunking: skip sources whose chunks were created in the last 24 hours.
    rag_items = bundle.content_bundle_items.where(role: :rag_discovered).includes(:content_source)
    rag_source_ids = rag_items.map(&:content_source_id)
    fresh_source_ids = if rag_source_ids.any?
      ContentChunk.where(content_source_id: rag_source_ids)
                  .group(:content_source_id)
                  .having("MAX(created_at) > ?", 24.hours.ago)
                  .pluck(:content_source_id).to_set
    else
      Set.new
    end

    # Parallelize rechunking across sources — each rechunk! is independent
    # (sequential within a source due to window-sliding algorithm, but sources don't share state)
    rechunk_candidates = rag_items.reject do |item|
      source = item.content_source
      source.source_type == "tweet" || fresh_source_ids.include?(source.id)
    end

    fresh_skipped = rag_items.count - rechunk_candidates.count
    log_info "RAG rechunk: #{rechunk_candidates.count} sources to rechunk, #{fresh_skipped} skipped (fresh/tweet)" if fresh_skipped > 0

    if rechunk_candidates.length > 1
      # Parallel rechunking — each source in its own future
      futures = rechunk_candidates.map do |item|
        source = item.content_source
        Concurrent::Promises.future do
          ActiveRecord::Base.connection_pool.with_connection do
            LlmTextChunker.rechunk!(source)
            source.summarize_if_needed!
          rescue => e
            Rails.logger.warn "[PostGenerationCore] Failed to rechunk rag source #{source.id}: #{e.message}"
          end
        end
      end
      futures.each { |f| f.value!(120) }  # 2 min timeout per source
    else
      # Single source or empty — no parallelization overhead
      rechunk_candidates.each do |item|
        source = item.content_source
        LlmTextChunker.rechunk!(source)
        source.summarize_if_needed!
      rescue => e
        log_warn "Failed to summarize rag_discovered source #{source.id}: #{e.message}"
      end
    end

    log_info "Materialized #{created_count} rag_discovered items (#{rag_items.count} total)"
  end

  # Normalize outline from research: parse JSON strings, pass through Hashes, nil otherwise.
  # The LLM sometimes stringifies the outline instead of returning a nested object.
  # Worse, it occasionally includes an extra trailing } from the parent complete_research
  # input — e.g. the outline string ends with "]}}}" instead of "]}}" because the LLM
  # leaked the enclosing brace. We retry by trimming trailing } until it parses.
  def normalize_outline(outline)
    case outline
    when Hash
      outline
    when String
      parse_outline_string(outline)
    else
      outline
    end
  end

  def parse_outline_string(str)
    result = extract_json_object(str, default: nil)
    unless result
      parse_error = begin
        parsed = JSON.parse(str)
        "parsed OK but not a Hash (got #{parsed.class})"
      rescue JSON::ParserError => e
        e.message
      end
      log_warn "Outline parse failed (#{str.length} chars): #{parse_error}. Preview: #{str[0..200]}"
      Sentry.capture_message(
        "Outline discarded: unparseable string",
        level: :warning,
        extra: { length: str.length, preview: str[0..200], parse_error: parse_error }
      ) if defined?(Sentry)
    end
    result
  end

  def log_info(message)
    Rails.logger.info "[#{self.class.name}] #{message}"
  end

  def log_warn(message)
    Rails.logger.warn "[#{self.class.name}] #{message}"
  end

  def log_error(message)
    Rails.logger.error "[#{self.class.name}] #{message}"
  end

  # ─────────────────────────────────────────────────────────────
  # TIMING INSTRUMENTATION
  #
  # Wraps a block with monotonic clock timing and stores the result
  # in ProcessingRun.metadata["timings"]. No-op when @processing_run
  # is nil. Uses update_column per step for crash safety — if the job
  # dies mid-pipeline, completed step timings are already persisted.
  # ─────────────────────────────────────────────────────────────
  def record_timing(step_name, extra: {})
    return yield unless @processing_run
    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    result = yield
    elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start) * 1000).round
    store_timing(step_name, { duration_ms: elapsed_ms }.merge(extra))
    result
  end

  def store_timing(step_name, data)
    return unless @processing_run
    current = @processing_run.reload.metadata || {}
    timings = current["timings"] || {}
    timings[step_name.to_s] = data
    current["timings"] = timings
    @processing_run.update_column(:metadata, current)
  rescue ActiveRecord::ActiveRecordError => e
    log_warn "Timing write failed for #{step_name} (non-fatal): #{e.message}"
  end

  # Batch-write multiple timing entries in one DB write.
  # Used after parallel futures complete to avoid JSONB race conditions.
  def store_timing_batch(entries)
    return unless @processing_run
    return if entries.blank?
    current = @processing_run.reload.metadata || {}
    timings = current["timings"] || {}
    entries.each { |key, data| timings[key.to_s] = data }
    current["timings"] = timings
    @processing_run.update_column(:metadata, current)
  rescue ActiveRecord::ActiveRecordError => e
    log_warn "Timing batch write failed (non-fatal): #{e.message}"
  end

  # Multi-pass improvement: extract prior generation's self-critique for injection
  # into the next regeneration's research and writing phases.
  #
  #   @post.structured_content["meta"]     @post.outline
  #     ├── confusion                        ├── weakest_point
  #     ├── missing_info                     └── source_density
  #     ├── suggested_searches
  #     ├── confidence/confidence_reason
  #     └── improvements_for_next_pass
  #               │                                │
  #               ▼                                ▼
  #   ┌─────────────────────────────────────────────────┐
  #   │           prior_generation_insights              │
  #   └──────────┬────────────────────────┬──────────────┘
  #              │                        │
  #              ▼                        ▼
  #   Phase 1 (Research)         Phase 2 (Write)
  #   suggested_searches →       full insights →
  #   priority queries           prompt appendix
  #
  def prior_generation_insights
    return nil unless @post&.structured_content.is_a?(Hash)

    meta = @post.structured_content["meta"]
    meta = JSON.parse(meta) rescue nil if meta.is_a?(String)
    return nil unless meta.is_a?(Hash)
    outline = @post.outline || {}
    {
      prior_title: @post.title,
      confusion: meta["confusion"],
      missing_info: meta["missing_info"],
      suggested_searches: meta["suggested_searches"],
      confidence: meta["confidence"],
      confidence_reason: meta["confidence_reason"],
      improvements_for_next_pass: meta["improvements_for_next_pass"],
      weakest_point: outline["weakest_point"],
      source_density: outline["source_density"]
    }.compact
  end

  # Extract accepted fact-check corrections to carry into the next regeneration.
  # Reads fact_check first (most recent), falls back to prior_fact_check (survived prior regen).
  # Returns nil if no reviewed corrections exist, or an array of correction hashes.
  def extract_fact_check_corrections(post)
    return nil unless post

    sc = post.structured_content
    return nil unless sc.is_a?(Hash)

    # Most recent wins: fact_check (current cycle) takes priority over prior_fact_check (prior regen)
    fc = if sc.dig("fact_check", "status") == "reviewed"
      sc["fact_check"]
    elsif sc.dig("prior_fact_check", "status") == "reviewed"
      sc["prior_fact_check"]
    end
    return nil unless fc

    decisions = fc["decisions"] || {}
    items = fc["items"] || []

    accepted = items.select { |i| decisions[i["id"]] == "accepted" && i["proposed_text"].present? }
    return nil if accepted.empty?

    accepted.map do |i|
      { current: i["current_text"], corrected: i["proposed_text"],
        source: i["source_url"], commentary: i["commentary"] }.compact
    end
  end

  def format_prior_insights_for_prompt(insights)
    return nil if insights.blank?

    parts = ["## Prior Generation Insights",
             "A previous pass generated this post. The model identified these issues:"]
    parts << "**Prior title:** #{insights[:prior_title]}" if insights[:prior_title]
    parts << "**Confidence:** #{insights[:confidence]} — #{insights[:confidence_reason]}" if insights[:confidence]
    parts << "**Confusing points:** #{insights[:confusion].join('; ')}" if insights[:confusion]&.any?
    parts << "**Missing information:** #{insights[:missing_info].join('; ')}" if insights[:missing_info]&.any?
    parts << "**Improvements needed:** #{insights[:improvements_for_next_pass].join('; ')}" if insights[:improvements_for_next_pass]&.any?
    parts << "**Weakest section:** #{insights[:weakest_point]}" if insights[:weakest_point]
    parts << "**Source density:** #{insights[:source_density]}" if insights[:source_density]
    parts << "\nAddress these issues in this pass. Fill gaps with research, strengthen weak sections."
    parts.join("\n")
  end

  # Format synthesis context for Phase 2 (writing prompt appendix).
  # Includes synthesis_instructions (directive prose) + best_excerpts from each version.
  #
  #   synthesis_context (JSONB)
  #     ├── overall_assessment        → concise summary for writer
  #     ├── per_version[]             → strengths/weaknesses/best_excerpts per version
  #     │   └── best_excerpts[]       → { section, excerpt, why } — quoted text to preserve
  #     ├── synthesis_instructions    → directive prose for the final writer
  #     └── gaps_all_versions_missed  → research gaps to fill
  #
  def format_synthesis_for_prompt(ctx)
    return nil if ctx.blank?

    parts = ["## Version Synthesis Instructions",
             "Multiple prior versions of this post were compared by a senior editor. " \
             "Follow these instructions to produce the best possible version."]

    if ctx["overall_assessment"].present?
      parts << ""
      parts << "### Overall Assessment"
      parts << ctx["overall_assessment"]
    end

    if ctx["synthesis_instructions"].present?
      parts << ""
      parts << "### What to Do (FOLLOW THESE DIRECTIVES)"
      parts << ctx["synthesis_instructions"]
    end

    # Include best excerpts from each version — these are quoted text to preserve
    if ctx["per_version"].is_a?(Array)
      excerpts = ctx["per_version"].flat_map do |v|
        (v["best_excerpts"] || []).map do |e|
          "- **#{e['section']}** from #{v['version_label']}: \"#{e['excerpt']}\" — #{e['why']}"
        end
      end
      if excerpts.any?
        parts << ""
        parts << "### Best Excerpts to Preserve (quoted from prior versions)"
        parts += excerpts
        parts << ""
        parts << "Preserve these excerpts nearly verbatim where the synthesis instructions direct."
      end
    end

    if ctx["gaps_all_versions_missed"].is_a?(Array) && ctx["gaps_all_versions_missed"].any?
      parts << ""
      parts << "### Gaps All Prior Versions Missed"
      ctx["gaps_all_versions_missed"].each { |gap| parts << "- #{gap}" }
      parts << "Address these gaps if your research uncovered relevant information."
    end

    parts.join("\n")
  end

  # Format synthesis context for Phase 1 (research prompt).
  # Lighter than Phase 2 — structural recommendations to guide the outline, not full excerpts.
  def format_synthesis_for_research(ctx)
    return nil if ctx.blank?

    parts = ["## Prior Version Comparison (Synthesis Context)",
             "A senior editor compared prior versions of this post. Key findings:"]

    if ctx["overall_assessment"].present?
      parts << ""
      parts << ctx["overall_assessment"].truncate(800)
    end

    if ctx["synthesis_instructions"].present?
      parts << ""
      parts << "**Structural guidance for your outline:**"
      parts << ctx["synthesis_instructions"].truncate(600)
    end

    if ctx["gaps_all_versions_missed"].is_a?(Array) && ctx["gaps_all_versions_missed"].any?
      parts << ""
      parts << "**Research gaps to fill (prioritize these searches):**"
      ctx["gaps_all_versions_missed"].each { |gap| parts << "- #{gap}" }
    end

    parts << ""
    parts << "Use this analysis to guide your research focus and outline structure."
    parts.join("\n")
  end

  # Build the research_context hash for storage
  def build_research_context(research)
    {
      "prior_takes" => research[:prior_takes],
      "related_context" => research[:related_context],
      "key_facts" => research[:key_facts],
      "discovered_source_ids" => research[:discovered_source_ids],
      "tool_log" => research[:tool_log],
      "research_prompt" => research[:research_prompt],
      "research_response" => research[:research_response]
    }
  end

  # Build the outline hash for storage (or nil if no outline)
  # research: optional research hash to merge source_density/weakest_point/evidence_inventory
  def build_outline_data(outline, research: nil)
    return nil unless outline

    data = {
      "article_type" => outline[:article_type] || DEFAULT_ARTICLE_TYPE,
      "screenshottable_lines" => outline[:screenshottable_lines],
      "hook" => outline[:hook],
      "featured_media_id" => outline[:featured_media_id],
      "featured_media_rationale" => outline[:featured_media_rationale],
      "featured_media_caption" => outline[:featured_media_caption],
      "tweet_embeds" => outline[:tweet_embeds],
      "sections" => outline[:sections],
      "closing" => outline[:closing],
      "cta_recommendation" => outline[:cta_recommendation],
      "notable_figures" => outline[:notable_figures],
      "experimental_ideas" => outline[:experimental_ideas],
      "sounds_like_garry" => outline[:sounds_like_garry]
    }

    # Merge evidence-gate fields from research (persisted for eval visibility)
    if research
      data["source_density"] = research[:source_density] if research[:source_density].present?
      data["weakest_point"] = research[:weakest_point] if research[:weakest_point].present?
      data["evidence_inventory"] = research[:evidence_inventory] if research[:evidence_inventory].present?
    end

    data
  end

  # Build the structured_content hash for storage
  # Note: featured_media_id is now in the outline (Phase 1 decision), not Phase 2 output
  def build_structured_content(structured, outline: nil)
    body = structured[:body]
    # Strip horizontal rules — LLM sometimes generates them despite instructions
    body = body.gsub(/\n---\n|\n___\n|\n\*\*\*\n/, "\n\n") if body
    content = {
      "tldr" => structured[:tldr],
      "body" => body,
      "call_to_action" => structured[:call_to_action],
      "related_links" => structured[:related_links],
      "channels" => structured[:channels],
      "read_time_minutes" => structured[:read_time_minutes],
      "meta" => sanitize_meta(structured[:meta])
    }
    # Include outline's featured_media_id for backward compatibility
    content["featured_media_id"] = outline[:featured_media_id] if outline&.dig(:featured_media_id)
    # Include Phase 3 source audit results if present
    content["source_audit"] = structured[:source_audit] if structured[:source_audit].present?
    # Preserve reviewed fact-check decisions so they survive regeneration cycles.
    # Stored as "prior_fact_check" to avoid conflicting with a fresh fact-check run.
    if @post&.structured_content&.dig("fact_check", "status") == "reviewed"
      content["prior_fact_check"] = @post.structured_content["fact_check"]
    end
    content
  end

  def generate_with_tool_use(generation_prompt)
    strategy = @thinking_strategy || ThinkingStrategy.standard
    llm_params = {
      messages: [{ role: :user, content: generation_prompt }],
      tools: [generation_tool],
      tool_choice: strategy.tool_choice,
      effort: strategy.effort,
      max_tokens: strategy.max_tokens_write
    }
    llm_params[:thinking] = strategy.thinking if strategy.thinking

    response = @llm.chat(**llm_params)
    tool_use = response[:tool_use]&.find { |t| t[:name] == "create_post" }

    # Retry once without thinking if model didn't use the tool
    # (thinking + auto tool_choice sometimes skips the tool).
    # Skip retry for forced tool_choice (quick preset — tool is always called).
    if !tool_use && strategy.tool_choice_mode == :auto
      log_warn "Model did not call create_post tool, retrying with forced tool_choice (no thinking)"
      Sentry.add_breadcrumb(Sentry::Breadcrumb.new(category: "post_generation", message: "create_post tool not called, retrying without thinking")) if defined?(Sentry)
      response = @llm.chat(
        messages: [{ role: :user, content: generation_prompt }],
        tools: [generation_tool],
        tool_choice: { type: "tool", name: "create_post" },
        effort: "max",
        max_tokens: 16384
      )
      tool_use = response[:tool_use]&.first
    end

    raise "No tool response from LLM" unless tool_use

    input = tool_use[:input]
    structured = input.is_a?(Hash) ? input.deep_symbolize_keys : input.to_h.deep_symbolize_keys

    # Normalize nested object fields that LLMs sometimes return as JSON strings
    %i[meta call_to_action].each do |key|
      next unless structured[key].is_a?(String)
      structured[key] = begin
        JSON.parse(structured[key]).deep_symbolize_keys
      rescue JSON::ParserError
        nil
      end
    end

    # Format the raw response as JSON for storage
    raw_response = JSON.pretty_generate(tool_use[:input])

    [structured, raw_response]
  end

  def generation_tool
    {
      name: "create_post",
      description: "Create a blog post from political content",
      input_schema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Incendiary, punchy headline, 5-10 words. Make it provocative and attention-grabbing. HARD LIMIT: 12 words max, aim for 5-10." },
          subtitle: { type: "string", description: "Provocative deck/subtitle, 100-150 characters. Should hook readers and add urgency." },
          tldr: { type: "string", description: "1-2 sentence summary that captures the key point, max 300 characters. Be direct and specific.", maxLength: 300 },
          body: { type: "string", description: "Full markdown body. Citations MUST use {{cite:N|text}} format from the Source Index — NEVER write raw markdown links [text](url). Tweet embeds use {{tweet:URL}} or {{tweet:URL|compact}}. Inline media uses {{media:ID}}. NEVER embed the featured_media_id from the outline — it already appears as the hero image. Use the tweet_embeds plan from the outline for embed modes." },
          call_to_action: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["read", "apply", "sign", "attend", "email", "call", "share"],
                description: "read=link to prominent source article (Pirate Wires, Chronicle, etc.), apply=applications/programs, sign=petitions, attend=events, email=contact officials, call=phone campaigns, share=spread the word"
              },
              text: { type: "string", description: "Action in imperative form (e.g., 'Read the full investigation', 'Apply to the Leadership Program')" },
              url: { type: "string", description: "Link - REQUIRED for 'read' type, should link to the main source article" },
              deadline: { type: "string", description: "Date if mentioned" }
            },
            required: ["type", "text"]
          },
          related_links: {
            type: "array",
            description: "Links referenced or relevant to this post",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "Display title for the link" },
                url: { type: "string", description: "The URL" },
                source: { type: "string", description: "Source name (e.g., 'SF Chronicle', '@garrytan')" }
              },
              required: ["title", "url"]
            }
          },
          channels: {
            type: "array",
            description: "1-3 topic channel names plus 0-2 region channel names. Use exact names from the provided list.",
            items: { type: "string" },
            maxItems: 5
          },
          read_time_minutes: {
            type: "integer",
            description: "Estimated reading time in minutes. Calculate based on ~200 words per minute. Round up to nearest minute. Minimum 1 minute."
          },
          meta: {
            type: "object",
            description: "Optional feedback on this generation - report struggles, missing context, or suggestions",
            properties: {
              confusion: {
                type: "array",
                items: { type: "string" },
                description: "Things that were unclear or ambiguous in the source content"
              },
              missing_info: {
                type: "array",
                items: { type: "string" },
                description: "Information you wished you had access to (prior coverage, background, etc.)"
              },
              prompt_suggestions: {
                type: "array",
                items: { type: "string" },
                description: "Ways the prompt could be improved for better results"
              },
              confidence: {
                type: "string",
                enum: ["high", "medium", "low"],
                description: "Your confidence in this post's quality"
              },
              confidence_reason: {
                type: "string",
                description: "Why you rated confidence this way"
              },
              suggested_searches: {
                type: "array",
                items: { type: "string" },
                description: "2-3 specific search queries to find additional sources that would strengthen this post. Be concrete — e.g., 'SF building permits 2024 vs 2023', 'Scott Wiener SB 423 opposition arguments'. These feed into both a news search API and the next regeneration's research phase as priority queries."
              },
              improvements_for_next_pass: {
                type: "array",
                items: { type: "string" },
                description: "2-4 specific research tasks for a future pass's Phase 1. Frame as search actions: 'Search for the actual vote count on SB 423', 'Find what happened to [person] after [event]'. These feed directly into the next regeneration's research agent as priority queries."
              }
            }
          }
        },
        required: ["title", "subtitle", "tldr", "body", "channels"]
      }
    }
  end

  # Apply tweet embed modes from outline to the body
  # Converts {{tweet:URL}} to {{tweet:URL|compact}} based on outline's tweet_embeds plan
  def apply_tweet_embed_modes(body, tweet_embeds)
    return body if tweet_embeds.blank?

    # Build a map of tweet URL to mode
    # Normalize URLs (x.com vs twitter.com)
    mode_map = {}
    tweet_embeds.each do |embed|
      url = embed[:tweet_url] || embed["tweet_url"]
      mode = embed[:mode] || embed["mode"]
      next unless url && mode

      # Normalize both x.com and twitter.com versions
      normalized = url.gsub("twitter.com", "x.com")
      mode_map[normalized] = mode
      mode_map[url] = mode
    end

    # Find all tweet embeds in the body and apply modes
    # Match {{tweet:URL}} or {{tweet:URL|mode}} - we'll override existing modes if needed
    processed = body.gsub(/\{\{tweet:(https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/\d+)(?:\|(\w+))?\}\}/) do |match|
      url = $1
      existing_mode = $2

      # Normalize URL for lookup
      normalized_url = url.gsub("twitter.com", "x.com")

      # Check if we have a planned mode for this tweet
      planned_mode = mode_map[url] || mode_map[normalized_url]

      if planned_mode == "compact"
        "{{tweet:#{url}|compact}}"
      else
        # Keep expanded (no suffix) - this is the default
        "{{tweet:#{url}}}"
      end
    end

    if processed != body
      compact_count = processed.scan(/\|compact\}\}/).length
      log_info "Applied tweet embed modes: #{compact_count} compact embeds"
    end

    processed
  end

  # Remove {{media:ID}} embeds for media that failed to download (processing_status: :error).
  # Prevents broken images from appearing in generated posts.
  def strip_broken_media_embeds(body)
    media_ids = body.scan(/\{\{media:(\d+)/).flatten.map(&:to_i)
    return body if media_ids.empty?

    broken_ids = ContentMedia.where(id: media_ids, processing_status: :error).pluck(:id).to_set
    return body if broken_ids.empty?

    cleaned = body.gsub(/\{\{media:(#{broken_ids.to_a.join('|')})(?:\|[^}]*)?\}\}\n?/) { "" }
    if cleaned != body
      log_info "Stripped #{broken_ids.size} broken media embed(s) with error status"
    end
    cleaned
  end

  # Remove {{media:ID}} embeds when the same media is already visible in an expanded tweet embed.
  # LLMs sometimes violate the "NO DOUBLE MEDIA" prompt instruction — this catches it mechanically.
  def strip_duplicate_media_embeds(body)
    # Find all expanded tweet embeds (no |compact suffix)
    expanded_urls = body.scan(/\{\{tweet:(https?:\/\/[^\}|]+)\}\}/).flatten
    return body if expanded_urls.empty?

    # Collect media IDs belonging to expanded tweets
    duplicate_media_ids = Set.new
    expanded_urls.each do |url|
      source = @bundle.content_sources.find { |s| s.source_url == url }
      next unless source
      source.content_media.pluck(:id).each { |id| duplicate_media_ids << id }
    end
    return body if duplicate_media_ids.empty?

    # Strip {{media:ID}} or {{media:ID|caption}} for duplicate IDs
    cleaned = body.gsub(/\{\{media:(#{duplicate_media_ids.to_a.join('|')})(?:\|[^}]*)?\}\}\n?/) { "" }
    if cleaned != body
      removed = duplicate_media_ids.count { |id| body.include?("{{media:#{id}") }
      log_info "Stripped #{removed} duplicate media embed(s) already visible in expanded tweets"
    end
    cleaned
  end

  # Remove blockquotes and excerpt cutouts that quote the author (Garry Tan / @garrytan).
  # The byline is "Garry Tan" — quoting yourself in your own blog post looks wrong.
  # This is a mechanical safety net; the prompt also instructs the LLM not to do this.
  def strip_self_quotes(body)
    original = body.dup
    stripped_count = 0

    # 1. Strip {{excerpt:ID|text|Garry Tan}} — explicit Garry speaker attribution
    body = body.gsub(/\{\{excerpt:\d+\|[^}]+\|Garry\s*Tan\}\}\s*\n?/i) do
      stripped_count += 1
      ""
    end

    # 2. Strip markdown blockquotes (consecutive > lines) that mention @garrytan or Garry Tan
    body = body.gsub(/(^>[^\n]*\n?)+/) do |blockquote|
      text = blockquote.gsub(/^>\s?/, "").strip
      if text.match?(/@garrytan/i) || text.match?(/\bGarry Tan\b/i)
        stripped_count += 1
        ""
      else
        blockquote
      end
    end

    # 3. Strip attribution lines that got orphaned (e.g., "— Garry Tan" on its own line)
    body = body.gsub(/^\s*[—–-]{1,2}\s*Garry\s*Tan.*$\n?/i) do
      stripped_count += 1
      ""
    end

    # 4. Strip {{blockquote:URL|text}} for @garrytan tweets
    body = body.gsub(/\{\{blockquote:https?:\/\/(?:twitter|x)\.com\/garrytan\/status\/\d+\|[^}]+\}\}\s*\n?/i) do
      stripped_count += 1
      ""
    end

    if stripped_count > 0
      log_info "Stripped #{stripped_count} self-quote(s) (author quoting themselves)"
    end

    # Clean up triple+ blank lines left behind
    body.gsub(/\n{3,}/, "\n\n")
  end

  # Replace em dashes (—) with commas. Em dashes are an instant AI tell.
  # Handles both spaced (" — ") and unspaced ("word—word") forms.
  # Capitalizes the word after the replacement period.
  def strip_em_dashes(body)
    count = body.count("—")
    return body if count == 0

    # Pattern 1: " — " (spaced em dash) → ", " (comma sticky to preceding text)
    result = body.gsub(/ — /) { ", " }

    # Pattern 2: "—" (unspaced, remaining) → ", "
    result = result.gsub(/—(\w)/) { ", #{$1}" }

    # Pattern 3: trailing em dash (end of line or before punctuation) → just remove
    result = result.gsub(/—/, "")

    # Clean up double commas that might result
    result = result.gsub(/,,/, ",")

    log_info "Replaced #{count} em dash(es) with commas"
    result
  end

  # Resolve {{cite:N|text}} tags to [text](url) using source index stored on @post.
  # Handles lenient variants: extra spaces, missing link text, wrong syntax.
  # Unknown IDs are stripped to plain text (no link). Non-fatal — returns unmodified body on error.
  def resolve_citations(body)
    source_index = @post&.source_index
    return body if source_index.blank?

    # Build lookup: ID (integer) → source entry
    lookup = {}
    source_index.each { |s| lookup[s["id"] || s[:id]] = s }

    resolved_count = 0
    unknown_ids = []

    result = body.dup

    # Primary: {{cite:N|link text}}
    result.gsub!(/\{\{cite:\s*(\d+)\|([^}]+)\}\}/) do
      id = $1.to_i
      text = $2.strip
      src = lookup[id]
      if src
        resolved_count += 1
        "[#{text}](#{src['url'] || src[:url]})"
      else
        unknown_ids << id
        text
      end
    end

    # Lenient: {{cite:N}} (no link text — use source label)
    result.gsub!(/\{\{cite:\s*(\d+)\}\}/) do
      id = $1.to_i
      src = lookup[id]
      if src
        resolved_count += 1
        label = src["label"] || src[:label] || "source"
        "[#{label}](#{src['url'] || src[:url]})"
      else
        unknown_ids << id
        ""
      end
    end

    # Lenient: [text](cite:N) (wrong syntax — LLM mixed up formats)
    result.gsub!(/\[([^\]]+)\]\(cite:\s*(\d+)\)/) do
      text = $1
      id = $2.to_i
      src = lookup[id]
      if src
        resolved_count += 1
        "[#{text}](#{src['url'] || src[:url]})"
      else
        unknown_ids << id
        text
      end
    end

    total = resolved_count + unknown_ids.length
    if total > 0
      log_info "[PostGenerationCore] Citations resolved: #{resolved_count}/#{total}" +
               (unknown_ids.any? ? ", unknown IDs: #{unknown_ids.uniq}" : "")
    end

    result
  rescue StandardError => e
    log_info "[PostGenerationCore] Citation resolution failed (non-fatal): #{e.class}: #{e.message}"
    Sentry.capture_exception(e) if defined?(Sentry)
    body
  end

  # Safety net: strip raw markdown links whose URLs are not in the source index.
  # Allows: tweet/x.com URLs, garryslist.org internal URLs, and source index URLs.
  # CRITICAL: if source_index is empty, skip entirely (no allowlist = don't strip anything).
  def strip_unknown_urls(body)
    source_index = @post&.source_index
    return body if source_index.blank?

    normalize = ->(u) { PostSourceFinderService.normalize_url(u) }
    allowed_urls = Set.new(source_index.map { |s| normalize.call(s["url"] || s[:url]) }.compact)
    stripped = []

    result = body.gsub(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/) do
      text = $1
      url = $2

      # Always allow tweet/x.com URLs (used in {{tweet:URL}} embeds)
      if url.match?(%r{(?:twitter\.com|x\.com)/\w+/status/})
        $& # Keep original
      # Always allow internal garryslist URLs
      elsif url.match?(%r{garryslist\.org})
        $&
      # Allow URLs in source index (normalized comparison: www. stripped, host lowercased)
      elsif allowed_urls.include?(normalize.call(url))
        $&
      else
        stripped << url
        text # Strip to plain text
      end
    end

    if stripped.any?
      log_info "[PostGenerationCore] URLs stripped (not in source index): #{stripped}"
    end

    result
  rescue StandardError => e
    log_info "[PostGenerationCore] URL stripping failed (non-fatal): #{e.class}: #{e.message}"
    Sentry.capture_exception(e) if defined?(Sentry)
    body
  end

  # Append Phase 3 source audit URLs to the source index so strip_unknown_urls allows them.
  # These URLs are verified by Exa search — not hallucinated.
  def append_source_audit_urls(audit)
    return unless @post && audit.is_a?(Hash)

    patches = audit[:patches] || audit["patches"] || []
    return if patches.empty?

    source_index = @post.source_index || []
    normalize = ->(u) { PostSourceFinderService.normalize_url(u) }
    existing_urls = Set.new(source_index.map { |s| normalize.call(s["url"] || s[:url]) }.compact)
    max_id = source_index.map { |s| s["id"] || s[:id] || 0 }.max || 0

    added = 0
    patches.each do |patch|
      url = patch[:url] || patch["url"]
      next if url.blank? || existing_urls.include?(normalize.call(url))

      max_id += 1
      label = patch[:source_title] || patch["source_title"] || patch[:domain] || patch["domain"] || "Source audit"
      source_index << { "id" => max_id, "url" => url, "label" => label, "type" => "source_audit" }
      existing_urls.add(normalize.call(url))
      added += 1
    end

    if added > 0
      @post.update_column(:source_index, source_index)
      log_info "[PostGenerationCore] Source audit: #{added} URL(s) added to source index"
    end
  rescue StandardError => e
    log_info "[PostGenerationCore] Source audit URL append failed (non-fatal): #{e.class}: #{e.message}"
  end

  # Phase 3: Run source audit to find and patch unsourced claims
  def run_source_audit(body, existing_urls)
    SourceAuditService.new(body, existing_urls: existing_urls, post_id: @post&.id).audit
  end

  def attach_featured_image(post, media_id)
    return unless media_id.present? && media_id.is_a?(Integer)

    # Look up ContentMedia by ID
    source_media = ContentMedia.find_by(id: media_id)

    unless source_media
      log_warn "Featured media ID #{media_id} not found"
      return
    end

    unless source_media.displayable_as_image?
      log_warn "Media ID #{media_id} is not displayable as image (#{source_media.media_type})"
      return
    end

    # Validate media belongs to this post's bundle (prevents LLM-hallucinated IDs from other bundles)
    if post.content_bundle_id.present? && source_media.content_source_id.present?
      in_bundle = ContentBundleItem.exists?(
        content_bundle_id: post.content_bundle_id,
        content_source_id: source_media.content_source_id
      )
      unless in_bundle
        log_warn "Featured media ID #{media_id} (source ##{source_media.content_source_id}) not in bundle ##{post.content_bundle_id} — skipping hallucinated ID"
        return
      end
    end

    # Set the FK directly - no longer copying blobs
    post.featured_content_media = source_media
    log_info "Set featured_content_media to ContentMedia##{media_id}"
  rescue => e
    log_warn "Failed to set featured image: #{e.message}"
  end

  def save_channel_classifications(post, channel_names, replace: false)
    return if channel_names.blank?

    # Remove old classifications if replacing (regeneration)
    if replace
      old_count = post.post_classifications.count
      post.post_classifications.destroy_all
      log_info "Removed #{old_count} old channel classifications" if old_count > 0
    end

    added = []
    channel_names.each do |name|
      channel = Channel.find_by(name: name)
      unless channel
        log_warn "Channel not found: #{name}"
        next
      end

      post.post_classifications.find_or_create_by!(channel: channel) do |pc|
        pc.confidence = 1.0
        pc.inherited = false
      end
      added << name
    end

    log_info "Added channel classifications: #{added.join(', ')}" if added.any?
  end

  # Auto-regenerate X thread after post content changes. Non-fatal.
  # Supersedes existing non-failed threads before creating a new one.
  # Shared by PostRegenerationService and PostReviseService.
  def auto_regenerate_x_thread!(post, reason: "Superseded by post regeneration")
    return if post.outline_only?

    post.x_threads.where.not(generation_status: "failed").update_all(
      generation_status: "failed",
      last_error: reason
    )

    creator = post.approved_by || post.author || User.admins.first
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
    log_info "Auto-regenerated XThread##{x_thread.id} for Post##{post.id}"
  rescue StandardError => e
    log_error "Auto X thread regen failed for Post##{post.id}: #{e.class}: #{e.message}"
    Sentry.capture_exception(e, extra: { post_id: post.id }) if defined?(Sentry)
  end

  # Sanitize LLM-returned meta field before storing in structured_content JSONB.
  # The LLM occasionally returns meta as a raw JSON string instead of a Hash object.
  def sanitize_meta(meta)
    return meta if meta.is_a?(Hash)
    return nil if meta.nil?

    coerced = if meta.is_a?(String)
      begin
        parsed = JSON.parse(meta)
        parsed.is_a?(Hash) ? parsed : { "raw" => meta.truncate(1000) }
      rescue JSON::ParserError
        { "raw" => meta.truncate(1000) }
      end
    else
      { "raw" => meta.inspect.truncate(1000) }
    end

    Sentry.capture_message(
      "PostGenerationCore: coerced meta from #{meta.class} to Hash",
      level: :warning,
      extra: { original_class: meta.class.name, coerced_keys: coerced.keys }
    ) if defined?(Sentry)

    coerced
  end

  # Save default voice and context on the post if not already set by admin override.
  # Called after Phase 1 research discovers article_type.
  # Non-fatal: rescue and log on failure, never interrupt the pipeline.
  def save_voice_and_context_defaults!(outline)
    updates = {}

    # Default voice: author's primary voice
    if @post.writing_voice_id.nil?
      voice = WritingVoice.primary_for(@post.author)
      updates[:writing_voice_id] = voice.id if voice
    end

    # Default context: match discovered article_type to a WritingContext
    if @post.writing_context_id.nil? && outline.is_a?(Hash)
      article_type = outline[:article_type]
      if article_type.present?
        # User-scoped first, then global
        ctx = WritingContext.find_by(user: @post.author, slug: article_type) ||
              WritingContext.find_by(is_global: true, slug: article_type)
        updates[:writing_context_id] = ctx.id if ctx
      end
    end

    if updates.any?
      @post.update_columns(updates)
      log_info "Saved voice/context defaults: #{updates.inspect}"
    end
  rescue => e
    log_warn "Failed to save voice/context defaults (non-fatal): #{e.class}: #{e.message}"
  end
end
