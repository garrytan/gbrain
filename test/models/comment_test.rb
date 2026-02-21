require "test_helper"

class CommentTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper
  setup do
    @admin = users(:admin_user)
    @verified_user = users(:verified_user)
    @post = Post.create!(
      title: "Comment Test Post",
      author: @admin,
      status: "published",
      visibility: "public"
    )
  end

  # ─────────────────────────────────────────────────────────
  # ProcessCommentJob enqueue
  # ─────────────────────────────────────────────────────────

  test "enqueues ProcessCommentJob on create" do
    assert_enqueued_with(job: ProcessCommentJob) do
      Comment.create!(body: "Test enqueue", user: @verified_user, post: @post)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Show Page Cache Invalidation
  # ─────────────────────────────────────────────────────────

  test "comment create invalidates post show cache" do
    with_caching do
      cache_key = Post.show_cache_key(@post.slug)
      Rails.cache.write(cache_key, "cached show page")
      assert_equal "cached show page", Rails.cache.read(cache_key)

      Comment.create!(body: "Test comment", user: @verified_user, post: @post)

      assert_nil Rails.cache.read(cache_key), "Show cache should be invalidated on comment create"
    end
  end

  test "comment update invalidates post show cache" do
    with_caching do
      comment = Comment.create!(body: "Original", user: @verified_user, post: @post)

      cache_key = Post.show_cache_key(@post.slug)
      Rails.cache.write(cache_key, "cached show page")

      comment.update!(body: "Updated comment")

      assert_nil Rails.cache.read(cache_key), "Show cache should be invalidated on comment update"
    end
  end

  test "comment destroy invalidates post show cache" do
    with_caching do
      comment = Comment.create!(body: "To delete", user: @verified_user, post: @post)

      cache_key = Post.show_cache_key(@post.slug)
      Rails.cache.write(cache_key, "cached show page")

      comment.destroy

      assert_nil Rails.cache.read(cache_key), "Show cache should be invalidated on comment destroy"
    end
  end

  test "comment does not invalidate homepage cache" do
    with_caching do
      Rails.cache.write(Post::HOMEPAGE_CACHE_KEY, "cached homepage")

      Comment.create!(body: "Test comment", user: @verified_user, post: @post)

      assert_equal "cached homepage", Rails.cache.read(Post::HOMEPAGE_CACHE_KEY), "Homepage cache should NOT be invalidated by comments"
    end
  end
end
