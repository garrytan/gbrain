require "test_helper"

class StoryRegenerationServiceTest < ActiveSupport::TestCase
  setup do
    @story = stories(:wealth_tax)
    @service = StoryRegenerationService.new(@story)
    @post1 = posts(:published_post)
    @post2 = posts(:rag_test_housing_post)
  end

  test "regenerates title, tldr, and representative_post_id" do
    stub_llm_response(title: "SF Housing Crisis Deepens", tldr: "The housing crisis intensifies.", representative_post_id: @post1.id)

    @service.regenerate!
    @story.reload

    assert_equal "SF Housing Crisis Deepens", @story.title
    assert_equal "The housing crisis intensifies.", @story.tldr
    assert_equal @post1.id, @story.representative_post_id
    assert @story.generated_at.present?
  end

  test "sets generation_status to generated on success" do
    stub_llm_response(title: "Title", tldr: "TLDR", representative_post_id: @post1.id)

    @service.regenerate!
    @story.reload

    assert_equal "generated", @story.generation_status
  end

  test "saves per-post commentary to story_posts" do
    commentaries = [
      { post_id: @post1.id, commentary: "This is where it all started." },
      { post_id: @post2.id, commentary: "The housing angle makes it worse." }
    ]
    stub_llm_response(
      title: "Tax Crisis",
      tldr: "It's bad.",
      representative_post_id: @post1.id,
      post_commentaries: commentaries
    )

    @service.regenerate!

    sp1 = StoryPost.find_by(story: @story, post: @post1)
    sp2 = StoryPost.find_by(story: @story, post: @post2)
    assert_equal "This is where it all started.", sp1.commentary
    assert_equal "The housing angle makes it worse.", sp2.commentary
  end

  test "ignores commentary for posts not in the story" do
    commentaries = [
      { post_id: 999_999, commentary: "Should be ignored." },
      { post_id: @post1.id, commentary: "Valid commentary." }
    ]
    stub_llm_response(
      title: "Title",
      tldr: "TLDR",
      representative_post_id: @post1.id,
      post_commentaries: commentaries
    )

    @service.regenerate!

    sp1 = StoryPost.find_by(story: @story, post: @post1)
    assert_equal "Valid commentary.", sp1.commentary
  end

  test "skips regeneration with fewer than 2 posts" do
    # Remove one post to get below threshold
    @story.story_posts.last.destroy!
    original_title = @story.title

    @service.regenerate!
    @story.reload

    assert_equal original_title, @story.title
  end

  test "passes revision_instructions to prompt" do
    captured_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |messages:, **|
      captured_messages = messages
      true
    end.returns({
      tool_use: [{ name: "regenerate_story", input: { title: "New Title", tldr: "New TLDR", representative_post_id: @post1.id, post_commentaries: [] } }]
    })

    @service.regenerate!(revision_instructions: "Focus on the housing angle")

    assert captured_messages
    prompt_text = captured_messages.first[:content]
    assert_includes prompt_text, "FINAL INSTRUCTIONS FROM EDITOR"
    assert_includes prompt_text, "Focus on the housing angle"
  end

  test "handles missing tool response gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ tool_use: nil })

    original_title = @story.title
    @service.regenerate!
    @story.reload

    assert_equal original_title, @story.title
  end

  test "handles invalid tool response gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{ name: "regenerate_story", input: { title: "", tldr: nil } }]
    })

    original_title = @story.title
    @service.regenerate!
    @story.reload

    assert_equal original_title, @story.title
  end

  test "ignores invalid representative_post_id" do
    stub_llm_response(title: "New Title", tldr: "New TLDR", representative_post_id: 999_999)

    @service.regenerate!
    @story.reload

    assert_equal "New Title", @story.title
    assert_nil @story.representative_post_id
  end

  test "prompt includes full post body content" do
    # Give post1 a body via structured_content
    @post1.update!(structured_content: { "body" => "This is the full article body about the wealth tax proposal in California." })

    captured_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |messages:, **|
      captured_messages = messages
      true
    end.returns({
      tool_use: [{ name: "regenerate_story", input: { title: "T", tldr: "T", representative_post_id: @post1.id, post_commentaries: [] } }]
    })

    @service.regenerate!

    prompt_text = captured_messages.first[:content]
    assert_includes prompt_text, "Post ##{@post1.id}"
    assert_includes prompt_text, "Post ##{@post2.id}"
    assert_includes prompt_text, @post1.title
    assert_includes prompt_text, "wealth tax proposal in California"
    assert_includes prompt_text, "Article:"
  end

  private

  def stub_llm_response(title:, tldr:, representative_post_id:, post_commentaries: [])
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{
        name: "regenerate_story",
        input: { title: title, tldr: tldr, representative_post_id: representative_post_id, post_commentaries: post_commentaries }
      }]
    })
  end
end
