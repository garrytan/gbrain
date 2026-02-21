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

    extracted = extract_memories(reply)

    reply.update!(
      extracted_memories: extracted,
      processing_status: "processed"
    )

    # Build set of valid participant emails for hallucination guard
    valid_participants = ((reply.to_addresses || []) + (reply.cc_addresses || []))
      .map { |e| e.strip.downcase }.to_set

    # Create UserMemory records from extracted facts
    extracted.each do |memory_data|
      target_email = memory_data["for_email"]&.strip&.downcase
      target_user = if target_email.present? &&
                       target_email != reply.from_email&.strip&.downcase &&
                       valid_participants.include?(target_email)
        ContactDiscoveryService.find_or_discover(target_email, source: "inbox_cc")
      else
        reply.user
      end
      next unless target_user

      category = memory_data["category"]
      category = "personal" unless UserMemory::CATEGORIES.include?(category)

      target_user.memories.create!(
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

  private

  def extract_memories(reply)
    adapter = AnthropicAdapter.new
    participants = reply.other_recipients
    participant_note = if participants.any?
      "\n\nOther participants in this conversation: #{participants.join(", ")}\n" \
      "If the sender mentions something about a participant, include a \"for_email\" field " \
      "with that participant's email address. Only use emails from the list above."
    else
      ""
    end

    response = adapter.chat(
      model: AnthropicAdapter::MODEL_HAIKU,
      system: <<~SYSTEM,
        Extract facts, preferences, opinions, or personal context from this email reply.
        Return a JSON array of memory objects, each with:
        - "content": the fact or preference (one sentence)
        - "category": one of issue, politician, group, personal, behavior, voting, civic, influence, product
        - "confidence": 40-90 (how confident you are this is a real preference)
        - "for_email": (optional) if the fact is about a specific conversation participant, include their email#{participant_note}

        Only extract clear, specific facts. Skip generic pleasantries.
        If there's nothing substantial to extract, return an empty array [].
      SYSTEM
      messages: [
        { role: "user", content: "Email reply from #{reply.user.first_name || reply.from_email}:\n\n#{reply.extracted_body || reply.raw_body}" }
      ]
    )

    text = response[:content] || ""
    parse_memory_json(text)
  rescue StandardError => e
    Rails.logger.warn("[ProcessUserReplyJob] Memory extraction failed: #{e.message}")
    []
  end
end
