class ProcessUserReplyJob < ApplicationJob
  include MemoryExtractionConcern
  queue_as :low

  def perform(user_reply_id)
    reply = UserReply.find_by(id: user_reply_id)
    return unless reply
    return unless reply.processing_status == "pending"

    # Cold inbound: discover sender if no user linked
    unless reply.user
      discovered = ContactDiscoveryService.find_or_discover(reply.from_email, source: "inbox_sender")
      if discovered
        reply.update!(user: discovered)
      else
        reply.update!(processing_status: "processed", inbox_status: "needs_review")
        return
      end
    end

    extracted = MemoryExtractionService.extract(
      text: reply.extracted_body || reply.raw_body,
      context: "email reply",
      sender_name: reply.user.first_name || reply.from_email
    )

    reply.update!(
      extracted_memories: extracted,
      processing_status: "processed"
    )

    # Create UserMemory records — all memories attributed to the sender only
    extracted.each do |memory_data|
      category = memory_data["category"]
      category = "personal" unless UserMemory::CATEGORIES.include?(category)

      reply.user.memories.create!(
        memory_type: "fact",
        category: category,
        content: memory_data["content"],
        confidence: (memory_data["confidence"] || 60).to_i.clamp(0, 100),
        source_context: "user_reply:#{reply.id}"
      )
    end

    # Queue AI response generation
    GenerateResponseJob.perform_later(reply.id)

    # Extract follow-up prompts for re-engagement (idempotent — cron job also catches these)
    begin
      FollowUpExtractionService.new(source: reply).extract!
    rescue => e
      Rails.logger.warn("[ProcessUserReplyJob] Follow-up extraction failed (non-critical): #{e.class} - #{e.message}")
      Sentry.capture_exception(e, level: :warning, extra: { user_reply_id: reply.id })
    end

    Rails.logger.info("[ProcessUserReplyJob] Processed reply ##{user_reply_id}: #{extracted.size} memories extracted")
  rescue => e
    Rails.logger.error("[ProcessUserReplyJob] Failed for reply ##{user_reply_id}: #{e.class} - #{e.message}")
    reply&.update!(processing_status: "failed")
  end
end
