class ProcessUserReplyJob < ApplicationJob
  include MemoryExtractionConcern
  self.priority = Priority::Pipeline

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

    if outreach_reply?(reply)
      # Outreach reply: skip auto-response, queue rescoring instead
      handle_outreach_reply(reply)
    else
      # Standard reply: queue AI response generation (if no draft already exists)
      if reply.response_email.blank?
        GenerateResponseJob.perform_later(reply.id)
      else
        Rails.logger.info "[ProcessUserReplyJob] Draft already exists for reply #{reply.id}, skipping generation"
      end

      # Extract follow-up prompts for re-engagement (idempotent — cron job also catches these)
      begin
        FollowUpExtractionService.new(source: reply).extract!
      rescue => e
        Rails.logger.warn("[ProcessUserReplyJob] Follow-up extraction failed (non-critical): #{e.class} - #{e.message}")
        Sentry.capture_exception(e, level: :warning, extra: { user_reply_id: reply.id })
      end
    end

    Rails.logger.info("[ProcessUserReplyJob] Processed reply ##{user_reply_id}: #{extracted.size} memories extracted")
  rescue => e
    Rails.logger.error("[ProcessUserReplyJob] Failed for reply ##{user_reply_id}: #{e.class} - #{e.message}")
    reply&.update!(processing_status: "failed")
  end

  private

  # Is this reply part of an outreach conversation?
  # Check parent email type OR match conversation_id to membership outreach
  def outreach_reply?(reply)
    return true if reply.user_email&.email_type == "outreach"

    # apply@ cold inbound: no parent email, but conversation matches outreach
    if reply.user && reply.conversation_id.present?
      reply.user.membership&.outreach_conversation_id == reply.conversation_id
    else
      false
    end
  end

  def handle_outreach_reply(reply)
    # Use the original email recipient (applicant) not reply.user (sender),
    # since people may reply from a different email address.
    applicant = reply.user_email&.user || reply.user
    membership = applicant&.membership
    return unless membership
    return if membership.blocked?

    # Queue rescoring (enriches profile_snapshot + rescores + chains ConversationIntelligenceJob → AutoDraftJob)
    OutreachRescorerJob.perform_later(applicant.id) if defined?(OutreachRescorerJob)

    # Belt-and-suspenders: queue AutoDraftJob directly with 60s delay as fallback.
    # If the rescorer chain completes first, AutoDraftJob's duplicate guard skips.
    # If the chain fails silently, this ensures a draft still gets generated.
    AutoDraftJob.set(wait: 60.seconds).perform_later(applicant.id) if defined?(AutoDraftJob)

    # Update conversation state via OutreachStepService
    OutreachStepService.on_reply_received!(membership, reply) if defined?(OutreachStepService)

    Rails.logger.info("[ProcessUserReplyJob] Outreach reply ##{reply.id}: queued rescoring + fallback auto-draft for user #{applicant.id}")
  end
end
