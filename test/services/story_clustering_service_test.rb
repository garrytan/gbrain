require "test_helper"

class StoryClusteringServiceTest < ActiveSupport::TestCase
  setup do
    @service = StoryClusteringService.new
  end

  test "returns zero counts with fewer than 2 published posts" do
    # Delete all published posts except one
    Post.published.offset(1).destroy_all
    result = @service.compute!
    assert_equal 0, result[:created]
    assert_equal 0, result[:updated]
    assert_equal 0, result[:archived]
  end

  test "creates new stories from LLM response" do
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)

    # Stub LLM to return a clustering
    stub_llm_response([
      {
        story_id: nil,
        title: "Housing Crisis in SF",
        tldr: "SF's housing policies are failing. The crisis deepens while politicians dither.",
        post_ids: [post1.id, post2.id]
      }
    ])

    result = @service.compute!

    assert_equal 1, result[:created]
    assert_equal 0, result[:updated]

    story = Story.find_by(title: "Housing Crisis in SF")
    assert story
    assert_equal "published", story.status
    assert_equal 2, story.post_count
    assert_includes story.posts, post1
    assert_includes story.posts, post2
    assert story.generated_at.present?
    assert story.latest_post_at.present?
  end

  test "updates existing stories" do
    story = stories(:wealth_tax)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)

    stub_llm_response([
      {
        story_id: story.id,
        title: "Updated Wealth Tax Title",
        tldr: "Updated TLDR about wealth tax.",
        post_ids: [post1.id, post2.id]
      }
    ])

    result = @service.compute!

    assert_equal 0, result[:created]
    assert_equal 1, result[:updated]

    story.reload
    assert_equal "Updated Wealth Tax Title", story.title
    assert_equal "Updated TLDR about wealth tax.", story.tldr
    assert_equal 2, story.post_count
  end

  test "archives stories not in LLM output" do
    story = stories(:wealth_tax)
    mahan = stories(:mahan_governor)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)

    # Only return one story — the other should get archived
    stub_llm_response([
      {
        story_id: story.id,
        title: story.title,
        tldr: story.tldr,
        post_ids: [post1.id, post2.id]
      }
    ])

    result = @service.compute!

    assert_equal 1, result[:archived]
    mahan.reload
    assert_equal "archived", mahan.status
  end

  test "recomputes channels from constituent posts" do
    post1 = posts(:published_post)
    # Ensure post1 has a channel
    PostClassification.find_or_create_by!(post: post1, channel: channels(:housing))

    stub_llm_response([
      {
        story_id: nil,
        title: "Test Story",
        tldr: "Test TLDR.",
        post_ids: [post1.id, posts(:rag_test_housing_post).id]
      }
    ])

    @service.compute!

    story = Story.find_by(title: "Test Story")
    assert_includes story.channels, channels(:housing)
  end

  test "handles posts in multiple stories" do
    # Clear existing stories so we only count new ones
    Story.destroy_all

    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    stub_llm_response([
      {
        story_id: nil,
        title: "Story A",
        tldr: "TLDR A.",
        post_ids: [post1.id, post2.id]
      },
      {
        story_id: nil,
        title: "Story B",
        tldr: "TLDR B.",
        post_ids: [post1.id, post3.id]  # post1 in both stories
      }
    ])

    result = @service.compute!
    assert_equal 2, result[:created]

    post1.reload
    assert_equal 2, post1.stories.count
  end

  test "skips stories with no valid post IDs" do
    stub_llm_response([
      {
        story_id: nil,
        title: "Ghost Story",
        tldr: "Points to nonexistent posts.",
        post_ids: [999999, 999998]
      }
    ])

    result = @service.compute!
    assert_equal 0, result[:created]
  end

  test "passes revision_instructions to LLM prompt" do
    captured_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |messages:, **|
      captured_messages = messages
      true
    end.returns({
      tool_use: [{
        name: "cluster_stories",
        input: { "stories" => [{ "story_id" => nil, "title" => "T", "tldr" => "T", "post_ids" => [posts(:published_post).id, posts(:rag_test_housing_post).id] }] }
      }]
    })

    @service.compute!(revision_instructions: "Focus on housing policy")

    assert captured_messages
    prompt_text = captured_messages.first[:content]
    assert_includes prompt_text, "FINAL INSTRUCTIONS FROM EDITOR"
    assert_includes prompt_text, "Focus on housing policy"
  end

  # ─────────────────────────────────────────────────────────
  # Admin Edit Protections
  # ─────────────────────────────────────────────────────────

  test "does not overwrite admin-edited story title or tldr" do
    story = stories(:wealth_tax)
    story.update!(admin_edited_at: 1.day.ago, title: "Admin's Custom Title", tldr: "Admin's custom TLDR.")
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)

    stub_llm_response([
      {
        story_id: story.id,
        title: "LLM Wants This Title",
        tldr: "LLM wants this TLDR.",
        post_ids: [post1.id, post2.id]
      }
    ])

    @service.compute!
    story.reload

    assert_equal "Admin's Custom Title", story.title
    assert_equal "Admin's custom TLDR.", story.tldr
  end

  test "does not archive admin-edited story when LLM omits it from output" do
    story = stories(:wealth_tax)
    story.update!(admin_edited_at: 1.day.ago)
    mahan = stories(:mahan_governor)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)

    # LLM returns only mahan, not wealth_tax — wealth_tax should be preserved, not archived
    stub_llm_response([
      {
        story_id: mahan.id,
        title: mahan.title,
        tldr: mahan.tldr,
        post_ids: [post1.id, post2.id]
      }
    ])

    @service.compute!
    story.reload

    assert_not_equal "archived", story.status
    assert_equal "published", story.status
  end

  test "passes admin edit markers and editor notes in LLM prompt" do
    story = stories(:wealth_tax)
    story.update!(admin_edited_at: 1.day.ago, revision_instructions: "Focus on SF only")

    captured_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |messages:, **|
      captured_messages = messages
      true
    end.returns({
      tool_use: [{
        name: "cluster_stories",
        input: { "stories" => [{ "story_id" => story.id, "title" => story.title, "tldr" => story.tldr, "post_ids" => [posts(:published_post).id, posts(:rag_test_housing_post).id] }] }
      }]
    })

    @service.compute!

    prompt_text = captured_messages.first[:content]
    assert_includes prompt_text, "[ADMIN EDITED - preserve title and TLDR]"
    assert_includes prompt_text, "Editor notes: Focus on SF only"
  end

  test "does not re-add excluded posts to admin-edited story" do
    story = stories(:wealth_tax)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    # Admin removed post2, kept post1 and post3
    story.update!(
      admin_edited_at: 1.day.ago,
      excluded_post_ids: [post2.id]
    )
    story.post_ids = [post1.id, post3.id]

    # LLM suggests all three posts including the excluded one
    stub_llm_response([
      {
        story_id: story.id,
        title: story.title,
        tldr: story.tldr,
        post_ids: [post1.id, post2.id, post3.id]
      }
    ])

    @service.compute!
    story.reload

    assert_includes story.post_ids, post1.id
    assert_includes story.post_ids, post3.id
    assert_not_includes story.post_ids, post2.id
  end

  test "keeps admin-added posts on admin-edited story even when LLM does not suggest them" do
    story = stories(:wealth_tax)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    # Admin added post3 manually
    story.update!(admin_edited_at: 1.day.ago)
    story.post_ids = [post1.id, post2.id, post3.id]

    # LLM only suggests post1 and post2 (not post3)
    stub_llm_response([
      {
        story_id: story.id,
        title: story.title,
        tldr: story.tldr,
        post_ids: [post1.id, post2.id]
      }
    ])

    @service.compute!
    story.reload

    # post3 should stay (union behavior)
    assert_includes story.post_ids, post1.id
    assert_includes story.post_ids, post2.id
    assert_includes story.post_ids, post3.id
  end

  test "non-admin-edited stories still get full post_id replacement" do
    story = stories(:wealth_tax)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    # Story currently has post1, post2, post3
    story.post_ids = [post1.id, post2.id, post3.id]

    # LLM only suggests post1 and post2 — post3 should be removed
    stub_llm_response([
      {
        story_id: story.id,
        title: "Updated Title",
        tldr: "Updated TLDR.",
        post_ids: [post1.id, post2.id]
      }
    ])

    @service.compute!
    story.reload

    assert_includes story.post_ids, post1.id
    assert_includes story.post_ids, post2.id
    assert_not_includes story.post_ids, post3.id
    assert_equal "Updated Title", story.title
  end

  test "includes per-story revision_instructions as editor notes in prompt" do
    story = stories(:wealth_tax)
    story.update!(revision_instructions: "Separate Mahan campaign from housing")

    captured_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |messages:, **|
      captured_messages = messages
      true
    end.returns({
      tool_use: [{
        name: "cluster_stories",
        input: { "stories" => [{ "story_id" => story.id, "title" => story.title, "tldr" => story.tldr, "post_ids" => [posts(:published_post).id, posts(:rag_test_housing_post).id] }] }
      }]
    })

    @service.compute!

    prompt_text = captured_messages.first[:content]
    assert_includes prompt_text, "Editor notes: Separate Mahan campaign from housing"
    # Also verify the new rules are in the prompt
    assert_includes prompt_text, "Stories marked [ADMIN EDITED]"
    assert_includes prompt_text, "Per-story editor notes apply to that story only"
  end

  # ─────────────────────────────────────────────────────────
  # Edge Cases
  # ─────────────────────────────────────────────────────────

  test "handles nil tool response gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "no tool", tool_use: nil })

    result = @service.compute!
    assert_equal 0, result[:created]
    assert_equal 0, result[:updated]
    assert_equal 0, result[:archived]
  end

  private

  def stub_llm_response(stories)
    tool_response = {
      content: "",
      tool_use: [
        {
          type: "tool_use",
          name: "cluster_stories",
          input: { "stories" => stories.map(&:deep_stringify_keys) }
        }
      ]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(tool_response)
  end
end
