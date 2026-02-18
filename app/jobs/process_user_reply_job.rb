class ProcessUserReplyJob < ApplicationJob
  queue_as :low

  def perform(user_reply_id)
    reply = UserReply.find_by(id: user_reply_id)
    return unless reply
    return unless reply.processing_status == "pending"
    unless reply.user
      reply.update!(processing_status: "processed", inbox_status: "needs_review")
      return
    end

    extracted = extract_memories(reply)

    reply.update!(
      extracted_memories: extracted,
      processing_status: "processed"
    )

    # Create UserMemory records from extracted facts
    extracted.each do |memory_data|
      reply.user.memories.create!(
        memory_type: "fact",
        category: memory_data["category"] || "personal",
        content: memory_data["content"],
        confidence: memory_data["confidence"] || 60,
        source_context: "user_reply:#{reply.id}"
      )
    end

    # Queue AI response generation
    GenerateResponseJob.perform_later(reply.id)

    Rails.logger.info("[ProcessUserReplyJob] Processed reply ##{user_reply_id}: #{extracted.size} memories extracted")
  rescue => e
    Rails.logger.error("[ProcessUserReplyJob] Failed for reply ##{user_reply_id}: #{e.class} - #{e.message}")
    reply&.update!(processing_status: "failed")
  end

  private

  def extract_memories(reply)
    adapter = AnthropicAdapter.new
    response = adapter.chat(
      model: AnthropicAdapter::MODEL_HAIKU,
      system: <<~SYSTEM,
        Extract facts, preferences, opinions, or personal context from this email reply.
        Return a JSON array of memory objects, each with:
        - "content": the fact or preference (one sentence)
        - "category": one of issue, politician, group, personal, behavior, voting, civic, influence, product
        - "confidence": 40-90 (how confident you are this is a real preference)

        Only extract clear, specific facts. Skip generic pleasantries.
        If there's nothing substantial to extract, return an empty array [].
      SYSTEM
      messages: [
        { role: "user", content: "Email reply from #{reply.user.first_name}:\n\n#{reply.extracted_body || reply.raw_body}" }
      ]
    )

    text = response[:content] || ""
    # Extract JSON array from response
    match = text.match(/\[.*\]/m)
    return [] unless match

    JSON.parse(match[0])
  rescue JSON::ParserError, StandardError => e
    Rails.logger.warn("[ProcessUserReplyJob] Memory extraction failed: #{e.message}")
    []
  end
end
