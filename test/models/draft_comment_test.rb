require "test_helper"

class DraftCommentTest < ActiveSupport::TestCase
  test "valid with required fields" do
    comment = DraftComment.new(
      post: posts(:draft_post),
      user: users(:verified_user),
      body: "This needs a source.",
      highlighted_text: "civic engagement"
    )
    assert comment.valid?
  end

  test "invalid without body" do
    comment = DraftComment.new(
      post: posts(:draft_post),
      user: users(:verified_user),
      highlighted_text: "some text"
    )
    assert_not comment.valid?
    assert_includes comment.errors[:body], "can't be blank"
  end

  test "invalid without highlighted_text" do
    comment = DraftComment.new(
      post: posts(:draft_post),
      user: users(:verified_user),
      body: "This needs work."
    )
    assert_not comment.valid?
    assert_includes comment.errors[:highlighted_text], "can't be blank"
  end

  test "enforces max length on body" do
    comment = DraftComment.new(
      post: posts(:draft_post),
      user: users(:verified_user),
      body: "x" * 2001,
      highlighted_text: "some text"
    )
    assert_not comment.valid?
    assert comment.errors[:body].any? { |e| e.include?("too long") }
  end

  test "enforces max length on highlighted_text" do
    comment = DraftComment.new(
      post: posts(:draft_post),
      user: users(:verified_user),
      body: "Good point.",
      highlighted_text: "x" * 1001
    )
    assert_not comment.valid?
    assert comment.errors[:highlighted_text].any? { |e| e.include?("too long") }
  end

  test "non-member user can create draft comment" do
    comment = DraftComment.new(
      post: posts(:draft_post),
      user: users(:regular_user),
      body: "I have thoughts on this.",
      highlighted_text: "democracy"
    )
    assert comment.valid?, "Non-member should be able to create draft comments"
  end

  test "belongs to post" do
    comment = draft_comments(:test_draft_comment)
    assert_equal posts(:draft_post), comment.post
  end

  test "belongs to user" do
    comment = draft_comments(:test_draft_comment)
    assert_equal users(:verified_user), comment.user
  end

  test "destroying post destroys draft comments" do
    post = posts(:draft_post)
    assert_difference "DraftComment.count", -1 do
      post.destroy
    end
  end
end
