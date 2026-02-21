class ProcessCommentJob < ApplicationJob
  queue_as :low

  def perform(comment_id)
    comment = Comment.find_by(id: comment_id)
    return unless comment

    post = comment.post
    commenter = comment.user

    # Always notify admins
    CommentMailer.admin_notification(comment).deliver_later

    # Notify subscribers (excluding commenter, skipping bounced)
    CommentSubscription
      .for_post(post)
      .excluding_user(commenter)
      .includes(:user)
      .find_each do |subscription|
        next if EmailEvent.bounced?(subscription.user.email_address)
        CommentMailer.subscriber_notification(comment, subscription.user).deliver_later
      end

    # Extract memories from comment text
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

    Rails.logger.info("[ProcessCommentJob] Processed comment ##{comment_id}: #{memories.size} memories extracted")
  rescue => e
    Rails.logger.error("[ProcessCommentJob] Failed for comment ##{comment_id}: #{e.class} - #{e.message}")
  end
end
