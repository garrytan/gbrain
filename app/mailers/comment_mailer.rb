class CommentMailer < ApplicationMailer
  ADMIN_RECIPIENTS = ["hello@garryslist.org", "garry@garryslist.org"].freeze

  def admin_notification(comment)
    @comment = comment
    @commenter = comment.user
    @post = comment.post
    @post_url = post_url(@post)
    @admin_comments_url = admin_comments_url(comment_id: comment.id)
    @needs_approval = comment.pending_approval?

    subject_prefix = @needs_approval ? "[NEEDS APPROVAL] " : ""
    mail(
      to: ADMIN_RECIPIENTS,
      subject: "#{subject_prefix}New comment on \"#{@post.title}\" by #{@commenter.display_name}"
    )
  end

  def subscriber_notification(comment, recipient)
    @comment = comment
    @commenter = comment.user
    @post = comment.post
    @recipient = recipient
    @post_url = post_url(@post)

    token = Rails.application.message_verifier("comment_unsubscribe").generate(
      { user_id: recipient.id, post_id: @post.id },
      expires_in: 30.days
    )
    @unsubscribe_url = comment_unsubscribe_url(token: token)
    @unsubscribe_token = generate_unsubscribe_token(recipient, "comment")

    mail(
      to: recipient.email_address,
      subject: "#{@commenter.display_name} commented on \"#{@post.title}\""
    )
  end
end
