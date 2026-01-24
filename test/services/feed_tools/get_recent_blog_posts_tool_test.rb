require "test_helper"

class FeedTools::GetRecentBlogPostsToolTest < ActiveSupport::TestCase
  test "returns published public posts" do
    user = users(:admin_user)
    post = Post.create!(
      title: "Test Post",
      slug: "test-post",
      author: user,
      status: "published",
      visibility: "public",
      published_at: 1.day.ago
    )
    post.content = "This is test content"
    post.save!

    tool = FeedTools::GetRecentBlogPostsTool.new(user: nil)
    results = tool.call({})

    assert results.any?
    result = results.find { |r| r[:post_id] == post.id }
    assert result.present?
    assert_equal "Test Post", result[:title]
    assert_equal "blog_post", result[:type]
  end

  test "does not return draft posts" do
    user = users(:admin_user)
    Post.create!(
      title: "Draft Post",
      slug: "draft-post",
      author: user,
      status: "draft",
      visibility: "public"
    )

    tool = FeedTools::GetRecentBlogPostsTool.new(user: nil)
    results = tool.call({})

    refute results.any? { |r| r[:title] == "Draft Post" }
  end

  test "respects limit parameter" do
    tool = FeedTools::GetRecentBlogPostsTool.new(user: nil)
    results = tool.call({ "limit" => 2 })

    assert results.length <= 2
  end
end
