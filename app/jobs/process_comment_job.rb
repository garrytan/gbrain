class ProcessCommentJob < ApplicationJob
  self.priority = Priority::User::Waiting

  def perform(comment_id)
    comment = Comment.find_by(id: comment_id)
    return unless comment

    post = comment.post
    commenter = comment.user

    # 1. AI moderation scoring
    moderation = CommentModerationService.new(comment).score
    comment.update!(
      moderation_score: moderation[:score],
      moderation_reasoning: moderation[:reasoning]
    )

    # 2. Auto-hold: if score is dangerously low and comment was auto-approved
    if moderation[:score] < Comment::AUTO_HOLD_THRESHOLD && comment.visible?
      comment.update!(moderation_status: "pending_approval")
      Rails.logger.info("[ProcessCommentJob] Auto-held comment ##{comment_id} (score: #{moderation[:score]})")
    end

    # 3. Always notify admins (email includes score + status)
    CommentMailer.admin_notification(comment).deliver_later

    # 4. Notify subscribers only if comment is approved
    Comment.notify_subscribers(comment)

    # 5. Extract memories from comment text (always)
    memories = MemoryExtractionService.extract(
      text: comment.body,
      context: "Comment on: #{post.title}",
      sender_name: commenter.display_name
    )

    memories.each do |memory_data|
      commenter.memories.create!(
        memory_type: "fact",
        category: memory_data["category"] || "personal",
        content: memory_data["content"],
        confidence: memory_data["confidence"] || 60,
        source_context: "comment:#{comment.id}"
      )
    end

    Rails.logger.info("[ProcessCommentJob] Processed comment ##{comment_id}: score=#{moderation[:score]}, status=#{comment.moderation_status}, #{memories.size} memories")
  rescue => e
    Rails.logger.error("[ProcessCommentJob] Failed for comment ##{comment_id}: #{e.class} - #{e.message}")
  end
end
