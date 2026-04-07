# Cron batch job that finds idle conversations and processed email replies,
# then fans out to FollowUpExtractionService for follow-up generation.
#
# Batch Flow:
#
#   ProcessFollowUpsJob.perform
#       │
#       ├─→ process_idle_conversations
#       │     Find ChatConversations: updated_at < 1hr ago, message_count >= 3,
#       │     no existing follow-ups (LEFT JOIN check)
#       │       └─→ FollowUpExtractionService.new(source: conv).extract!
#       │
#       └─→ process_email_replies
#             Find UserReplies: processing_status == "processed",
#             created_at < 1hr ago, no existing follow-ups
#               └─→ FollowUpExtractionService.new(source: reply).extract!
#
class ProcessFollowUpsJob < ApplicationJob
  include VerboseLogging
  self.priority = Priority::Pipeline

  def perform
    log "[ProcessFollowUpsJob].perform - starting"
    conv_count = process_idle_conversations
    reply_count = process_email_replies
    log "[ProcessFollowUpsJob].perform - done: #{conv_count} conversations, #{reply_count} replies processed"
  end

  private

  def process_idle_conversations
    conversations = ChatConversation
      .where("chat_conversations.updated_at < ?", 1.hour.ago)
      .where("chat_conversations.message_count >= ?", 3)
      .left_joins(:follow_ups)
      .where(follow_ups: { id: nil })

    count = 0
    conversations.find_each do |conv|
      FollowUpExtractionService.new(source: conv).extract!
      count += 1
    rescue => e
      log "[ProcessFollowUpsJob].process_idle_conversations - error for ChatConversation:#{conv.id}: #{e.message}"
    end
    count
  end

  def process_email_replies
    replies = UserReply
      .where(processing_status: "processed")
      .where("user_replies.created_at < ?", 1.hour.ago)
      .where.not(user_id: nil)
      .left_joins(:follow_ups)
      .where(follow_ups: { id: nil })

    count = 0
    replies.find_each do |reply|
      FollowUpExtractionService.new(source: reply).extract!
      count += 1
    rescue => e
      log "[ProcessFollowUpsJob].process_email_replies - error for UserReply:#{reply.id}: #{e.message}"
    end
    count
  end
end
