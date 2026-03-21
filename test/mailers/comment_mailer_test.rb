require "test_helper"

class CommentMailerTest < ActionMailer::TestCase
  setup do
    @admin = users(:admin_user)
    @commenter = users(:verified_user)
    @post = posts(:published_post)
    @comment = Comment.create!(body: "Housing policy needs reform", user: @commenter, post: @post)
  end

  # ─────────────────────────────────────────────────────────
  # Admin notification
  # ─────────────────────────────────────────────────────────

  test "sends from notifications subdomain" do
    email = CommentMailer.admin_notification(@comment)
    assert_includes email.from.first, "@#{AppConstants.email_domain(:notifications)}"
  end

  test "admin_notification sends to hello@ and garry@" do
    email = CommentMailer.admin_notification(@comment)
    assert_equal ["hello@garryslist.org", "garry@garryslist.org"], email.to
  end

  test "admin_notification has post title in subject" do
    email = CommentMailer.admin_notification(@comment)
    assert_includes email.subject, @post.title
    assert_includes email.subject, @commenter.display_name
  end

  test "admin_notification body includes comment text" do
    email = CommentMailer.admin_notification(@comment)
    assert_includes email.html_part.body.to_s, "Housing policy needs reform"
    assert_includes email.text_part.body.to_s, "Housing policy needs reform"
  end

  test "admin_notification body includes commenter info" do
    email = CommentMailer.admin_notification(@comment)
    assert_includes email.html_part.body.to_s, @commenter.display_name
    assert_includes email.html_part.body.to_s, @commenter.email_address
  end

  # ─────────────────────────────────────────────────────────
  # Moderation info in admin notification
  # ─────────────────────────────────────────────────────────

  test "admin_notification shows moderation score when present" do
    @comment.update!(moderation_score: 85, moderation_reasoning: "Constructive comment")
    email = CommentMailer.admin_notification(@comment)

    assert_includes email.html_part.body.to_s, "85/100"
    assert_includes email.html_part.body.to_s, "Constructive comment"
    assert_includes email.text_part.body.to_s, "85/100"
  end

  test "admin_notification shows N/A when moderation score is nil" do
    email = CommentMailer.admin_notification(@comment)

    assert_includes email.html_part.body.to_s, "N/A"
    assert_includes email.text_part.body.to_s, "N/A"
  end

  test "admin_notification shows NEEDS APPROVAL banner for pending comment" do
    @commenter.update!(comments_require_approval: true)
    pending_comment = Comment.create!(body: "Pending comment", user: @commenter, post: @post)
    email = CommentMailer.admin_notification(pending_comment)

    assert_includes email.subject, "[NEEDS APPROVAL]"
    assert_includes email.html_part.body.to_s, "NEEDS APPROVAL"
    assert_includes email.html_part.body.to_s, "this user requires comment moderation"
    assert_includes email.text_part.body.to_s, "[NEEDS APPROVAL]"
  end

  test "admin_notification does not show NEEDS APPROVAL for approved comment" do
    email = CommentMailer.admin_notification(@comment)

    assert_not_includes email.subject, "[NEEDS APPROVAL]"
    assert_not_includes email.html_part.body.to_s, "NEEDS APPROVAL"
  end

  test "admin_notification shows status badge" do
    email = CommentMailer.admin_notification(@comment)
    assert_includes email.html_part.body.to_s, "Visible"

    @commenter.update!(comments_require_approval: true)
    pending_comment = Comment.create!(body: "Pending", user: @commenter, post: @post)
    email = CommentMailer.admin_notification(pending_comment)
    assert_includes email.html_part.body.to_s, "Pending"
  end

  test "admin_notification links to admin comments page" do
    email = CommentMailer.admin_notification(@comment)
    assert_includes email.html_part.body.to_s, "View in Admin"
    assert_includes email.html_part.body.to_s, "/admin/comments"
  end

  # ─────────────────────────────────────────────────────────
  # Subscriber notification
  # ─────────────────────────────────────────────────────────

  test "subscriber_notification sends to recipient" do
    recipient = users(:admin_user)
    email = CommentMailer.subscriber_notification(@comment, recipient)
    assert_equal [recipient.email_address], email.to
  end

  test "subscriber_notification has post title and commenter in subject" do
    recipient = users(:admin_user)
    email = CommentMailer.subscriber_notification(@comment, recipient)
    assert_includes email.subject, @post.title
    assert_includes email.subject, @commenter.display_name
  end

  test "subscriber_notification body includes comment text" do
    recipient = users(:admin_user)
    email = CommentMailer.subscriber_notification(@comment, recipient)
    assert_includes email.html_part.body.to_s, "Housing policy needs reform"
  end

  test "subscriber_notification includes List-Unsubscribe header" do
    recipient = users(:admin_user)
    email = CommentMailer.subscriber_notification(@comment, recipient)
    assert email["List-Unsubscribe"].present?, "Missing List-Unsubscribe header"
    assert_includes email["List-Unsubscribe"].value, "/unsubscribe/one_click/"
    assert_equal "List-Unsubscribe=One-Click", email["List-Unsubscribe-Post"].value
  end

  test "admin_notification does NOT include List-Unsubscribe header" do
    email = CommentMailer.admin_notification(@comment)
    assert_nil email["List-Unsubscribe"], "admin_notification should not have List-Unsubscribe"
  end

  test "subscriber_notification includes unsubscribe link" do
    recipient = users(:admin_user)
    email = CommentMailer.subscriber_notification(@comment, recipient)
    assert_includes email.html_part.body.to_s, "comments/unsubscribe/"
    assert_includes email.text_part.body.to_s, "comments/unsubscribe/"
  end
end
