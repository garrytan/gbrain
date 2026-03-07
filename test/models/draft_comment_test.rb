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

  test "valid without highlighted_text (overall comment)" do
    comment = DraftComment.new(
      post: posts(:draft_post),
      user: users(:verified_user),
      body: "Overall, this draft needs more sources."
    )
    assert comment.valid?
    assert comment.overall?
  end

  test "valid with blank highlighted_text (overall comment)" do
    comment = DraftComment.new(
      post: posts(:draft_post),
      user: users(:verified_user),
      body: "The thesis is weak.",
      highlighted_text: ""
    )
    assert comment.valid?
    assert comment.overall?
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

  test "overall scope returns comments with nil highlighted_text" do
    post = posts(:draft_post)
    overall = DraftComment.create!(post: post, user: users(:verified_user), body: "Overall note")
    assert_includes DraftComment.overall, overall
    assert_not_includes DraftComment.inline, overall
  end

  test "overall scope returns comments with blank highlighted_text" do
    post = posts(:draft_post)
    overall = DraftComment.create!(post: post, user: users(:verified_user), body: "Overall note", highlighted_text: "")
    assert_includes DraftComment.overall, overall
    assert_not_includes DraftComment.inline, overall
  end

  test "inline scope returns comments with highlighted_text" do
    inline = draft_comments(:test_draft_comment)
    assert_includes DraftComment.inline, inline
    assert_not_includes DraftComment.overall, inline
    assert_not inline.overall?
  end

  test "overall? returns true for nil highlighted_text" do
    comment = DraftComment.new(highlighted_text: nil)
    assert comment.overall?
  end

  test "overall? returns false for present highlighted_text" do
    comment = DraftComment.new(highlighted_text: "some text")
    assert_not comment.overall?
  end
end
