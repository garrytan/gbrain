# Executes an edit plan created by the Writer Chat agent.
#
# The edit plan is a JSON structure with ordered steps:
#   { strategy:, notes_summary:, edits: [{ type:, section_index:, editorial_notes:, ... }] }
#
# Each step uses Opus with full context (outline, research, voice, entire draft)
# to execute the editorial notes. Steps continue on failure (partial results
# reported rather than aborting).
#
#   ┌────────────────────────────────────────────────────────────────┐
#   │ PLAN (from Writer Chat, Sonnet)                                │
#   │   Edit 1: revise_section(0, "Lead with three bullets...")      │
#   │   Edit 2: revise_section(2, "Shift to institutional...")       │
#   │   Edit 3: source_audit                                        │
#   └────────────────────────┬───────────────────────────────────────┘
#                            │
#                            ▼
#   ┌────────────────────────────────────────────────────────────────┐
#   │ EXECUTE (this job, Opus)                                       │
#   │   Step 1: Opus revise section 0 ✓                              │
#   │   Step 2: Opus revise section 2 ✓                              │
#   │   Step 3: SourceAuditService ✓                                 │
#   │   → Save to post, update status, notify via conversation       │
#   └────────────────────────────────────────────────────────────────┘
#
class PostWriterJob < ApplicationJob
  include AsyncStateSafetyNet
  include ProcessingRunnable
  include VerboseLogging

  self.priority = Priority::Pipeline
  limits_concurrency to: 1, key: ->(post_id, *, **) { "post_generation_#{post_id}" }, group: "PostContentJob"

  WRITER_TIMEOUT = 20.minutes

  class JobTimeout < StandardError; end

  def proctitle_description
    post_id = arguments.first
    "PostWriterJob(Post##{post_id})"
  end

  def perform(post_id, edit_plan_json, conversation_id: nil)
    @post = Post.find(post_id)
    @bundle = @post.content_bundle
    @plan = JSON.parse(edit_plan_json).deep_symbolize_keys
    @conversation_id = conversation_id
    @results = []

    # Stash fact-check decisions at job start — working_draft is cleared after execution,
    # so apply_fact_check needs to read from this local copy, not working_draft.
    if @conversation_id
      convo = ChatConversation.find_by(id: @conversation_id)
      @fact_check_decisions = convo&.working_draft&.dig("fact_check_review", "decisions") || {}
    end

    # Capture pre-edit body for diff view
    @pre_edit_body = @post.structured_content&.dig("body") || ""

    unless @bundle
      log "Post ##{post_id} has no content bundle"
      fail_job!("No content bundle")
      return
    end

    # Validate plan (defense in depth — also validated in create_edit_plan_tool)
    errors = validate_plan
    if errors.any?
      log "Plan validation failed: #{errors.join("; ")}"
      fail_job!("Plan validation failed: #{errors.first}")
      return
    end

    # Seed expected body hash from plan (detect drift between approve and execute, and between steps)
    @expected_body_hash = @plan[:edits].find { |e| e[:body_hash].present? }&.dig(:body_hash)

    start_processing_run!(target: @post, content_bundle: @bundle,
                          metadata: { strategy: @plan[:strategy], edit_count: @plan[:edits].length })

    log "Starting PostWriterJob for Post##{@post.id}: #{@plan[:notes_summary]} (#{@plan[:edits].length} edits)"

    soft_deadline = Time.current + WRITER_TIMEOUT - 30.seconds
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))

    Timeout.timeout(WRITER_TIMEOUT, JobTimeout) do
      @plan[:edits].each_with_index do |edit, idx|
        # Hash drift check — aborts the job entirely on mismatch.
        # Uses fail_job! + return (not raise) to prevent job queue retries on this
        # permanent condition. Hash drift means the plan is stale; retrying won't help.
        begin
          verify_body_hash!(idx + 1)
        rescue => drift_error
          fail_job!(drift_error)
          return
        end

        step_label = "writer_step_#{idx + 1}_of_#{@plan[:edits].length}"
        @post.update_column(:generation_status, step_label)

        log "Step #{idx + 1}/#{@plan[:edits].length}: #{edit[:type]} — #{edit[:editorial_notes]&.truncate(60)}"

        begin
          execute_edit(edit, llm, soft_deadline)
          @results << { step: idx + 1, type: edit[:type], status: "done" }
          log "Step #{idx + 1} complete"
        rescue => e
          @results << { step: idx + 1, type: edit[:type], status: "failed", error: e.message }
          Rails.logger.warn("[PostWriterJob] Step #{idx + 1} failed: #{e.class}: #{e.message}")
          Sentry.capture_exception(e, extra: { post_id: @post.id, step: idx + 1, edit: edit }) if defined?(Sentry)
          # Continue on failure — report partial results
        ensure
          # Always recompute hash after each step (success or failure) to prevent
          # false aborts if a failed step partially wrote to the DB
          recompute_body_hash!
        end
      end
    end

    # Finalize
    @post.reload
    begin
      @post.update!(generation_status: :generated, generated_at: Time.current,
                    async_job_type: nil, async_job_started_at: nil)
    rescue ActiveRecord::StaleObjectError
      @post.reload
      @post.update!(generation_status: :generated, generated_at: Time.current,
                    async_job_type: nil, async_job_started_at: nil)
    end
    @post.broadcast_refresh_later_to(@post, :editor)
    complete_processing_run!(final_step: "complete")
    fire_content_callbacks!

    done_count = @results.count { |r| r[:status] == "done" }
    failed_count = @results.count { |r| r[:status] == "failed" }
    log "PostWriterJob complete: #{done_count}/#{@plan[:edits].length} succeeded, #{failed_count} failed"

    notify_conversation!(done_count, failed_count)

  rescue JobTimeout => e
    log "PostWriterJob timed out after #{WRITER_TIMEOUT.in_minutes.to_i} minutes"
    fail_job!(e)
    raise
  rescue => e
    log "PostWriterJob failed: #{e.class}: #{e.message}"
    fail_job!(e)
    raise
  end

  private

  def execute_edit(edit, llm, deadline)
    case edit[:type].to_s
    when "revise"
      revise_via_agent(edit, llm)
    when "revise_section"
      revise_section(edit, llm, deadline)
    when "revise_full"
      revise_full(edit, llm, deadline)
    when "enhance_outline"
      enhance_outline(edit)
    when "source_audit"
      run_source_audit
    when "revise_research"
      revise_research(edit)
    when "generate_body"
      generate_body(edit, llm)
    when "synthesize_versions"
      synthesize_versions
    when "apply_fact_check"
      apply_fact_check
    when "set_featured_image"
      set_featured_image(edit)
    else
      log "Unknown edit type: #{edit[:type]}, skipping"
    end
  end

  def revise_via_agent(edit, llm)
    PostWriterAgentService.new(@post, llm: llm).execute_edit(
      editorial_notes: edit[:editorial_notes],
      research_context: edit[:research_context]
    )
    @post.reload
  end

  def revise_section(edit, llm, deadline)
    body = @post.structured_content&.dig("body") || ""
    outline = @post.outline&.deep_symbolize_keys
    sections = PostSectionParser.parse(body)
    idx = edit[:section_index].to_i

    unless sections[idx]
      raise "Section #{idx} not found (post has #{sections.length} sections)"
    end

    if edit[:section_header].present? && sections[idx][:header] != edit[:section_header]
      # Try to find the section by header name elsewhere (auto-correct index)
      correct_idx = sections.index { |s| s[:header] == edit[:section_header] }
      if correct_idx
        Rails.logger.warn("[PostWriterJob] Section header mismatch at index #{idx}, auto-corrected to index #{correct_idx} (header: '#{edit[:section_header]}')")
        idx = correct_idx
      else
        raise "Section header '#{edit[:section_header]}' not found in any section (index #{idx} has '#{sections[idx][:header]}')"
      end
    end

    # Build revision prompt for this section
    section_text = sections[idx][:content]
    section_header = sections[idx][:header]
    context_before = idx > 0 ? sections[idx - 1][:content].truncate(500) : ""
    context_after = idx < sections.length - 1 ? sections[idx + 1][:content].truncate(500) : ""

    prompt = <<~PROMPT
      You are rewriting one section of a Garry's List blog post based on editorial direction.

      ## Editorial Notes
      #{edit[:editorial_notes]}

      #{edit[:research_context].present? ? "## New Research to Incorporate\n#{edit[:research_context]}" : ""}

      ## Section to Revise (Section #{idx}: #{section_header})
      #{section_text}

      ## Surrounding Context
      #{context_before.present? ? "BEFORE this section:\n...#{context_before}\n" : ""}
      #{context_after.present? ? "AFTER this section:\n#{context_after}...\n" : ""}

      ## Full Outline
      #{outline ? JSON.pretty_generate(outline) : "Not available"}

      ## Rules
      - Rewrite ONLY this section. Output the complete revised section text.
      - Follow the editorial notes precisely.
      - Preserve the section header (## #{section_header}).
      - Match the voice and rhythm of surrounding sections.
      - Preserve all existing source citations and links.
      - Do NOT add section headers for other sections.
      - Output ONLY the revised section text, nothing else.
    PROMPT

    response = llm.chat(
      messages: [{ role: :user, content: prompt }],
      thinking: { type: "enabled", budget_tokens: 8192 },
      max_tokens: 16_384
    )

    revised_text = response[:content]&.strip
    raise "Empty response from LLM" if revised_text.blank?

    # Replace section in body
    new_body = replace_section(body, idx, sections, revised_text)
    sc = @post.structured_content.dup
    sc["body"] = new_body
    @post.update_column(:structured_content, sc)
    @post.reload
  end

  def revise_full(edit, llm, _deadline)
    # Use the existing PostReviseService for full draft revision
    @post.update_column(:user_prompt, edit[:editorial_notes])
    @post.reload # update_column doesn't refresh in-memory — PostReviseService reads @post.user_prompt
    PostReviseService.new(@post, llm: llm, processing_run: @processing_run).revise!
    @post.reload
  end

  def enhance_outline(edit)
    result = PostOutlineEnhancerService.new(@post).enhance!(
      outline: @post.outline.deep_symbolize_keys,
      feedback: edit[:editorial_notes],
      research_context: @post.research_context || {}
    )
    @post.update_column(:outline, result[:enhanced_outline])
    @post.reload
  end

  def revise_research(edit)
    briefing = @post.research_briefing
    raise "No research briefing to revise" unless briefing.present?

    result = ResearchBriefingReviserService.new(@post).revise!(
      briefing: briefing.deep_symbolize_keys,
      feedback: edit[:editorial_notes],
      outline: @post.outline&.deep_symbolize_keys || {}
    )
    @post.update_column(:research_briefing, result[:revised_briefing])
    @post.reload
  end

  def generate_body(_edit, llm)
    @post.update_column(:user_prompt, _edit[:editorial_notes])
    @post.reload
    PostBodyGenerationService.new(@post, llm: llm, processing_run: @processing_run).generate!
    @post.reload
  end

  def synthesize_versions
    comparison = PostVersionComparator.new(@post).compare!
    PostRegenerationService.new(
      @post,
      thinking_mode: :max_thinking,
      synthesis_context: comparison,
      snapshot_trigger: "writer_synthesis"
    ).regenerate!
    @post.reload
    log "Synthesize versions complete"
  end

  def apply_fact_check
    if @fact_check_decisions.blank?
      log "No fact-check decisions to apply, skipping"
      return
    end

    result = FactCheckApplyService.new(@post, decisions: @fact_check_decisions, user: User.find_by(id: @plan[:user_id]) || @post.author).apply
    log "Applied #{result.applied_count} fact-check corrections (#{result.skipped_count} skipped)"
    @post.reload
  end

  def set_featured_image(edit)
    convo = ChatConversation.find_by(id: @conversation_id) if @conversation_id
    media_id = edit["media_id"] || edit[:media_id] || convo&.working_draft&.dig("image_workshop", "selected_media_id")
    unless media_id
      log "No media_id in edit plan or working_draft — skipping set_featured_image"
      return
    end
    media = ContentMedia.find(media_id)
    @post.update!(featured_content_media_id: media.id)
    begin
      caption = ImageCaptionService.new(@post, media).generate
      @post.update!(image_caption: caption)
      log "Set featured image to media #{media.id}, generated caption"
    rescue => e
      log "Caption generation failed: #{e.message}, image set without caption"
    end
  rescue ActiveRecord::RecordNotFound
    log "Selected image media #{media_id} no longer exists, skipping"
  end

  def run_source_audit
    body = @post.structured_content&.dig("body")
    return unless body.present?

    result = SourceAuditService.new(
      body,
      existing_urls: @bundle.source_urls || [],
      post_id: @post.id
    ).audit

    if result[:patched_body] != body
      sc = @post.structured_content.dup
      sc["body"] = result[:patched_body]
      @post.update_column(:structured_content, sc)
      @post.reload
      log "Source audit: #{result[:audit][:claims_sourced]}/#{result[:audit][:claims_found]} claims sourced"
    else
      log "Source audit: no changes needed"
    end
  end

  # Replace a section by index in the body
  def replace_section(body, idx, sections, new_text)
    result_parts = []
    sections.each_with_index do |section, i|
      result_parts << (i == idx ? new_text : section[:content])
    end
    result_parts.join
  end

  def verify_body_hash!(step_number)
    return unless @expected_body_hash
    current = Digest::SHA256.hexdigest(@post.reload.structured_content&.dig("body") || "")
    return if current == @expected_body_hash
    raise "Body changed externally (hash drift at step #{step_number}). " \
          "#{@results.count { |r| r[:status] == "done" }} steps completed before abort. " \
          "Please re-create the edit plan."
  end

  def recompute_body_hash!
    return unless @expected_body_hash
    @expected_body_hash = Digest::SHA256.hexdigest(@post.reload.structured_content&.dig("body") || "")
  end

  def validate_plan
    errors = []
    errors << "Missing edits" unless @plan[:edits].is_a?(Array) && @plan[:edits].any?

    (@plan[:edits] || []).each_with_index do |edit, i|
      unless PostWriterTools::VALID_EDIT_TYPES.include?(edit[:type].to_s)
        errors << "Edit #{i + 1}: invalid type '#{edit[:type]}'"
      end
      if edit[:type].to_s == "revise_section" && edit[:section_index].nil?
        errors << "Edit #{i + 1}: revise_section requires section_index"
      end
    end

    errors
  end

  def fire_content_callbacks!
    return unless @post.published?
    @post.invalidate_content_caches!
    SyncPostToRagJob.perform_later(@post.id)
    log "Fired content callbacks (cache invalidation + RAG sync)"
  rescue => e
    Rails.logger.warn("[PostWriterJob] fire_content_callbacks! failed: #{e.message}")
  end

  def compute_diff_summary(before, after)
    before_lines = before.lines
    after_lines = after.lines
    (before_lines - after_lines).length + (after_lines - before_lines).length
  end

  def fail_job!(error)
    error = RuntimeError.new(error) if error.is_a?(String)
    Rails.logger.error("[PostWriterJob] Failed: #{error.message}")
    @post.update!(generation_status: :failed,
                  async_job_type: nil, async_job_started_at: nil)
    @post.broadcast_refresh_later_to(@post, :editor)
    fail_processing_run!(error: error) if @processing_run
    fire_content_callbacks! if @results&.any? { |r| r[:status] == "done" }
  end

  def notify_conversation!(done_count, failed_count)
    return unless @conversation_id

    convo = ChatConversation.find_by(id: @conversation_id)
    return unless convo

    summary = if failed_count == 0
      "Writer edits complete. All #{done_count} changes applied successfully. Review the updated post and let me know if you'd like further changes."
    else
      failed_steps = @results.select { |r| r[:status] == "failed" }.map { |r| "Step #{r[:step]} (#{r[:type]}): #{r[:error]}" }.join("\n")
      "Writer edits partially complete. #{done_count}/#{done_count + failed_count} changes applied.\n\nFailed steps:\n#{failed_steps}\n\nReview the post and let me know how to proceed."
    end

    # Append diff view if body changed
    post_edit_body = @post&.structured_content&.dig("body") || ""
    if @pre_edit_body.present? && post_edit_body.present? && post_edit_body != @pre_edit_body
      diff_lines = compute_diff_summary(@pre_edit_body, post_edit_body)
      summary += "\n\n<details><summary>View changes (#{diff_lines} lines changed)</summary>\n\n"
      summary += "Body was #{@pre_edit_body.length} chars → #{post_edit_body.length} chars "
      summary += "(#{post_edit_body.length > @pre_edit_body.length ? "+" : ""}#{post_edit_body.length - @pre_edit_body.length})\n"
      summary += "</details>"
    end

    convo.add_assistant_message(summary, metadata: {
      tool_calls: [{ name: "writer_job_complete", input: { results: @results, plan: @plan[:notes_summary] } }]
    })

    # Clear working_draft — handle both legacy (flat) and namespaced formats
    # Legacy: working_draft has strategy/edits at top level (no "edit_plan" key)
    # Namespaced: working_draft has "edit_plan" key
    draft = convo.working_draft
    if draft.present?
      if draft.key?("edit_plan")
        cleaned = draft.except("edit_plan")
        convo.update!(working_draft: cleaned.presence)
      elsif draft.key?("strategy") || draft.key?("edits")
        convo.update!(working_draft: nil)
      end
    else
      convo.update!(working_draft: nil)
    end
  rescue => e
    Rails.logger.warn("[PostWriterJob] Failed to notify conversation: #{e.message}")
  end
end
