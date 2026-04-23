# Async fact-check job — triggered by "Generate Factcheck" button on any tier.
# Same concurrency/timeout pattern as PostRegenerationJob.
#
#   Admin clicks [Generate Factcheck]
#     → POST /admin/posts/:id/generate_fact_check
#     → Sets async_job_type: "fact_checking", generation_status: "fact_checking"
#     → FactCheckJob.perform_later(post.id)
#     → AdminBar polls generation_status every 2s (existing pattern)
#     → Job completes → clears async fields → AdminBar shows "Apply Factcheck (N)"
#
class FactCheckJob < ApplicationJob
  include AsyncStateSafetyNet
  include ProcessingRunnable
  include VerboseLogging

  self.priority = Priority::Admin::Waiting
  limits_concurrency to: 1, key: ->(post_id, **) { "post_generation_#{post_id}" }, group: "PostContentJob"

  TIMEOUT = 15.minutes

  def proctitle_description
    post_id = arguments.first
    "FactCheckJob(Post##{post_id})"
  end

  def perform(post_id, previous_status: "generated", notify: false, conversation_id: nil, chat_message_id: nil)
    @previous_status = previous_status
    @notify = notify
    @conversation_id = conversation_id
    @chat_message_id = chat_message_id
    @post = Post.find(post_id)
    body = @post.structured_content&.dig("body")

    unless body.present?
      log "Post ##{post_id} has no body - cannot fact-check"
      @post.update!(generation_status: @previous_status, async_job_type: nil, async_job_started_at: nil)
      return
    end

    start_processing_run!(target: @post, metadata: { type: "fact_check" })
    setup_file_logging(Rails.root.join("log/fact_check/post_#{post_id}.log"))

    log "Starting FactCheckJob for Post##{@post.id}: #{@post.title.truncate(50)}"

    Timeout.timeout(TIMEOUT) do
      existing_urls = UrlExtractor.extract(body, @post.structured_content&.dig("related_links"))
      fc_result = FactCheckService.new(
        body: body, mode: :editor, existing_urls: existing_urls, post: @post
      ).check

      # Sentry context for prod debugging (persists beyond ephemeral log files)
      Sentry.set_context("fact_check", {
        post_id: @post.id,
        claims_extracted: fc_result.dig("tool_log", "claims_extracted"),
        judgment_empty: fc_result.dig("tool_log", "judgment_empty"),
        items_count: fc_result.dig("items")&.size || 0,
        duration_seconds: fc_result["duration_seconds"]
      })

      if fc_result.dig("tool_log", "judgment_empty")
        Sentry.capture_message("FactCheckJob: judge returned 0 items",
          level: :warning,
          extra: {
            post_id: @post.id,
            claims_extracted: fc_result.dig("tool_log", "claims_extracted"),
            judgment_debug: fc_result.dig("tool_log", "judgment_debug")
          })
      end

      @post.structured_content["fact_check"] = fc_result.merge("status" => "pending_review")
      @post.generation_status = @previous_status
      @post.async_job_type = nil
      @post.async_job_started_at = nil
      begin
        @post.save!
      rescue ActiveRecord::StaleObjectError
        # Concurrent edit (e.g., admin editing while fact-check runs).
        # Reload to get fresh lock_version, re-apply our fact-check results,
        # and retry the save. The admin's content edits are preserved because
        # we only touch fact_check, generation_status, and async fields.
        @post.reload
        @post.structured_content["fact_check"] = fc_result.merge("status" => "pending_review")
        @post.generation_status = @previous_status
        @post.async_job_type = nil
        @post.async_job_started_at = nil
        @post.save!
      end

      # Bridge state to conversation for MCP review flow
      write_to_conversation!(fc_result) if @conversation_id
      update_chat_tool_call!(status: "complete", output: chat_output(fc_result))
    end

    AdminMailer.post_draft_ready(@post).deliver_later if @notify

    log "FactCheckJob complete for Post##{@post.id}"
    teardown_file_logging
    complete_processing_run!(final_step: "complete")
    @post.broadcast_refresh_later_to(@post, :editor)

  rescue Timeout::Error => e
    teardown_file_logging
    log "FactCheckJob timed out for Post##{@post&.id}"
    Sentry.capture_message("FactCheckJob hit timeout", level: :warning, extra: { post_id: @post&.id })
    timeout_processing_run!(final_step: "timeout")
    update_chat_tool_call!(status: "failed", output: { "summary" => "Fact check timed out" })
    @post&.broadcast_refresh_later_to(@post, :editor)

  rescue => e
    teardown_file_logging
    log "FactCheckJob failed: #{e.class}: #{e.message}"
    log e.backtrace.first(5).join("\n") if e.backtrace

    Sentry.capture_exception(e, extra: {
      post_id: @post&.id,
      job_id: job_id
    })

    fail_processing_run!(error: e, final_step: "failed")
    update_chat_tool_call!(status: "failed", output: { "summary" => "Fact check failed" })
    @post&.broadcast_refresh_later_to(@post, :editor)
    raise  # Re-raise for SolidQueue retry
  end

  private

  def async_fallback_status
    @previous_status || "edited"
  end

  # Write fact-check results to conversation.working_draft so ReviewFactCheckItemTool
  # can read them. This bridges the async gap for MCP: the job runs in the background,
  # and when it completes, the conversation has the items ready for review.
  def write_to_conversation!(fc_result)
    conversation = ChatConversation.find_by(id: @conversation_id)
    return unless conversation

    draft = conversation.working_draft || {}
    draft["fact_check_items"] = fc_result["items"] || []
    draft["fact_check_review"] = { "current_index" => 0, "decisions" => {}, "notes" => {} }
    conversation.update!(working_draft: draft)
  end

  def update_chat_tool_call!(status:, output: nil)
    return unless @chat_message_id
    message = ChatMessage.find_by(id: @chat_message_id)
    return unless message

    metadata = message.metadata.deep_dup || {}
    tool_calls = Array(metadata["tool_calls"])
    tc = tool_calls.first || { "name" => "run_fact_check" }
    tc["status"] = status
    tc["output"] = output if output
    metadata["tool_calls"] = [tc] + tool_calls.drop(1)

    content = case status
              when "complete" then "Fact check complete."
              when "failed"   then "Fact check failed."
              else message.content
    end

    message.update!(content: content, metadata: metadata)
  end

  def chat_output(fc_result)
    items = Array(fc_result["items"])
    summary_counts = fc_result["summary"] || {}
    actionable = summary_counts["actionable"].to_i
    advisory = summary_counts["advisory"].to_i
    verified = summary_counts["verified"].to_i

    summary_text = if items.empty?
      "No issues found."
    else
      parts = []
      parts << "#{actionable} actionable" if actionable > 0
      parts << "#{advisory} advisory" if advisory > 0
      parts << "#{verified} verified" if verified > 0
      parts.any? ? parts.join(" · ") : "#{items.size} item(s) reviewed"
    end

    { "issue_count" => actionable + advisory, "summary" => summary_text }
  end
end
