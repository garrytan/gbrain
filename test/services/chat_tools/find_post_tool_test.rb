# frozen_string_literal: true

require "test_helper"

class ChatTools::FindPostToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::FindPostTool.new(user: @admin)
    @post = Post.create!(
      title: "Housing Crisis in San Francisco",
      status: "published",
      author: @admin,
      structured_content: { "body" => "The housing crisis continues to affect residents." }
    )
  end

  test "finds post by numeric ID" do
    result = @tool.call("query" => @post.id.to_s)
    assert_includes result, @post.title
    assert_includes result, @post.id.to_s
  end

  test "finds post by permaslug" do
    slug = @post.primary_permaslug&.slug
    skip "Post has no permaslug" unless slug
    result = @tool.call("query" => slug)
    assert_includes result, @post.title
  end

  test "finds post by title keyword" do
    result = @tool.call("query" => "Housing Crisis")
    assert_includes result, @post.title
  end

  test "returns no results message for unmatched query" do
    result = @tool.call("query" => "xyznonexistent999")
    assert_includes result, "No posts found"
  end

  test "filters by status" do
    draft = Post.create!(
      title: "Draft Housing Post",
      status: "draft",
      author: @admin,
      structured_content: { "body" => "Draft content." }
    )

    result = @tool.call("query" => "Housing", "status" => "draft")
    assert_includes result, "Draft Housing Post"
    refute_includes result, "Housing Crisis in San Francisco"
  end

  test "respects limit parameter" do
    5.times { |i| Post.create!(title: "Limit Test #{i}", status: "draft", author: @admin, structured_content: { "body" => "Body." }) }

    result = @tool.call("query" => "Limit Test", "limit" => 2)
    assert_equal 2, result.scan(/Limit Test \d/).length
  end

  test "returns error for blank query" do
    result = @tool.call("query" => "")
    assert_includes result, "Error"
  end
end
