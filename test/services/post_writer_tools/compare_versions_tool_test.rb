require "test_helper"

class PostWriterTools::CompareVersionsToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @post.update!(structured_content: { "body" => "Test body content.", "title" => "Test Title" })
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id
    )
    @tool = PostWriterTools::CompareVersionsTool.new(user: @admin, post: @post, conversation: @conversation)
  end

  test "returns no history message when post has no versions" do
    result = @tool.call({})
    assert_equal "No version history for this post.", result
  end

  test "returns version list with correct fields" do
    create_version!(1, "regeneration", title: "V1 Title", body: "First version body with five words.")

    result = @tool.call({})
    assert_includes result, "Version"
    assert_includes result, "regeneration"
    assert_includes result, "V1 Title"
    assert_includes result, "Words:"
  end

  test "uses snapshot_trigger not trigger" do
    create_version!(1, "manual", title: "Manual Save", body: "Some content here.")

    # This was the bug: v.trigger instead of v.snapshot_trigger caused NoMethodError
    assert_nothing_raised { @tool.call({}) }
    result = @tool.call({})
    assert_includes result, "manual"
  end

  test "uses v.body and v.title accessors correctly" do
    create_version!(1, "regeneration", title: "My Title", body: "one two three four five")

    result = @tool.call({})
    assert_includes result, "My Title"
    assert_includes result, "Words: 5"
  end

  test "handles versions with nil body gracefully" do
    create_version!(1, "regeneration", title: "No Body Version", body: nil)

    result = @tool.call({})
    assert_includes result, "No Body Version"
    assert_includes result, "Words: 0"
  end

  test "respects limit parameter" do
    3.times do |i|
      create_version!(i + 1, "regeneration", title: "Version #{i + 1}", body: "Body #{i + 1}")
    end

    result = @tool.call({ "limit" => 2 })
    assert_equal 2, result.scan(/\*\*Version/).count
  end

  private

  def create_version!(version_number, trigger, title:, body:)
    PostVersion.create!(
      post: @post,
      version_number: version_number,
      snapshot_trigger: trigger,
      content_snapshot: {
        "title" => title,
        "structured_content" => { "body" => body, "title" => title }
      }
    )
  end
end
