# Re-extracts memories for outreach replies that may have missed behavioral signals.
#
# Before the MemoryExtractionService prompt update, hostile/abusive text was treated
# as "generic pleasantries" and returned []. This service finds those replies and
# re-runs extraction with the updated prompt.
#
# Usage:
#   BackfillHostileReplyMemoriesService.run                    # all outreach replies
#   BackfillHostileReplyMemoriesService.run(dry_run: true)     # preview only
#
class BackfillHostileReplyMemoriesService
  def self.run(dry_run: false)
    new(dry_run: dry_run).run
  end

  def initialize(dry_run: false)
    @dry_run = dry_run
    @stats = { checked: 0, re_extracted: 0, memories_created: 0, skipped: 0 }
  end

  def run
    replies = outreach_replies_without_behavioral_memories
    puts "[Backfill] Found #{replies.count} outreach replies to check"

    replies.find_each do |reply|
      @stats[:checked] += 1
      process_reply(reply)
    end

    puts "[Backfill] Done. #{@stats}"
    @stats
  end

  private

  def outreach_replies_without_behavioral_memories
    # Find all outreach conversation replies
    outreach_conversation_ids = Membership
      .where.not(outreach_conversation_id: nil)
      .pluck(:outreach_conversation_id)

    return UserReply.none if outreach_conversation_ids.empty?

    # Get replies in outreach conversations that don't already have behavioral memories
    replies_with_behavior = UserMemory
      .where(category: "behavior")
      .where("source_context LIKE 'user_reply:%'")
      .pluck(:source_context)
      .map { |sc| sc.delete_prefix("user_reply:").to_i }

    scope = UserReply.where(conversation_id: outreach_conversation_ids)
    scope = scope.where.not(id: replies_with_behavior) if replies_with_behavior.any?
    scope
  end

  def process_reply(reply)
    text = reply.extracted_body || reply.raw_body
    return if text.blank?

    if @dry_run
      puts "[Backfill] DRY RUN: Would re-extract reply ##{reply.id} from #{reply.user&.name}: #{text.truncate(60)}"
      return
    end

    extracted = MemoryExtractionService.extract(
      text: text,
      context: "outreach reply (backfill)",
      sender_name: reply.user&.first_name || reply.from_email
    )

    behavioral = extracted.select { |m| m["category"] == "behavior" }

    if behavioral.empty?
      @stats[:skipped] += 1
      return
    end

    @stats[:re_extracted] += 1

    behavioral.each do |memory_data|
      reply.user.memories.create!(
        memory_type: "fact",
        category: "behavior",
        content: memory_data["content"],
        confidence: (memory_data["confidence"] || 60).to_i.clamp(0, 100),
        source_context: "user_reply:#{reply.id}"
      )
      @stats[:memories_created] += 1
    end

    puts "[Backfill] Reply ##{reply.id}: extracted #{behavioral.size} behavioral memories"
  rescue => e
    puts "[Backfill] ERROR on reply ##{reply.id}: #{e.class} - #{e.message}"
  end
end
