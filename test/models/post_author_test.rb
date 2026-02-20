require "test_helper"

class PostAuthorTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @admin = users(:admin_user)
    @garry = users(:garry_tan)
  end

  test "belongs to post and user" do
    pa = post_authors(:published_post_author)
    assert_equal @post, pa.post
    assert_equal @admin, pa.user
  end

  test "validates uniqueness of user per post" do
    duplicate = PostAuthor.new(post: @post, user: @admin, position: 1)
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:post_id], "has already been taken"
  end

  test "validates position is non-negative" do
    pa = PostAuthor.new(post: @post, user: @garry, position: -1)
    assert_not pa.valid?
  end

  test "ordered scope sorts by position" do
    # Add a second author
    PostAuthor.create!(post: @post, user: @garry, position: 1)

    ordered = @post.post_authors.ordered
    assert_equal 0, ordered.first.position
    assert_equal 1, ordered.last.position
  end

  test "destroying post destroys post_authors" do
    post = posts(:draft_post)
    assert post.post_authors.any?
    post.destroy
    assert_equal 0, PostAuthor.where(post_id: post.id).count
  end
end
