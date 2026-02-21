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

  test "subscriber_notification includes unsubscribe link" do
    recipient = users(:admin_user)
    email = CommentMailer.subscriber_notification(@comment, recipient)
    assert_includes email.html_part.body.to_s, "comments/unsubscribe/"
    assert_includes email.text_part.body.to_s, "comments/unsubscribe/"
  end
end
