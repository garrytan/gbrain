require "test_helper"

class CommentSubscriptionTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @other_user = users(:admin_user)
    @post = posts(:published_post)
  end

  # ─────────────────────────────────────────────────────────
  # Associations
  # ─────────────────────────────────────────────────────────

  test "belongs to user and post" do
    sub = CommentSubscription.create!(user: @user, post: @post)
    assert_equal @user, sub.user
    assert_equal @post, sub.post
  end

  # ─────────────────────────────────────────────────────────
  # Uniqueness
  # ─────────────────────────────────────────────────────────

  test "enforces uniqueness of user + post" do
    CommentSubscription.create!(user: @user, post: @post)
    duplicate = CommentSubscription.new(user: @user, post: @post)
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:user_id], "already subscribed to this post"
  end

  test "same user can subscribe to different posts" do
    other_post = posts(:secondary_post)
    CommentSubscription.create!(user: @user, post: @post)
    sub2 = CommentSubscription.new(user: @user, post: other_post)
    assert sub2.valid?
  end

  test "different users can subscribe to same post" do
    CommentSubscription.create!(user: @user, post: @post)
    sub2 = CommentSubscription.new(user: @other_user, post: @post)
    assert sub2.valid?
  end

  # ─────────────────────────────────────────────────────────
  # Scopes
  # ─────────────────────────────────────────────────────────

  test "for_post returns subscriptions for a specific post" do
    other_post = posts(:secondary_post)
    sub1 = CommentSubscription.create!(user: @user, post: @post)
    CommentSubscription.create!(user: @user, post: other_post)

    results = CommentSubscription.for_post(@post)
    assert_includes results, sub1
    assert_equal 1, results.count
  end

  test "excluding_user excludes specified user" do
    sub1 = CommentSubscription.create!(user: @user, post: @post)
    sub2 = CommentSubscription.create!(user: @other_user, post: @post)

    results = CommentSubscription.excluding_user(@user)
    assert_not_includes results, sub1
    assert_includes results, sub2
  end

  test "scopes compose: for_post + excluding_user" do
    other_post = posts(:secondary_post)
    CommentSubscription.create!(user: @user, post: @post)
    sub2 = CommentSubscription.create!(user: @other_user, post: @post)
    CommentSubscription.create!(user: @other_user, post: other_post)

    results = CommentSubscription.for_post(@post).excluding_user(@user)
    assert_equal [sub2], results.to_a
  end

  # ─────────────────────────────────────────────────────────
  # Dependent destroy
  # ─────────────────────────────────────────────────────────

  test "user has_many comment_subscriptions with dependent destroy" do
    assert_includes User.reflect_on_all_associations(:has_many).map(&:name), :comment_subscriptions
    assoc = User.reflect_on_association(:comment_subscriptions)
    assert_equal :destroy, assoc.options[:dependent]
  end

  test "post has_many comment_subscriptions with dependent destroy" do
    assert_includes Post.reflect_on_all_associations(:has_many).map(&:name), :comment_subscriptions
    assoc = Post.reflect_on_association(:comment_subscriptions)
    assert_equal :destroy, assoc.options[:dependent]
  end
end
