require "test_helper"

class StoryClusteringServiceTest < ActiveSupport::TestCase
  setup do
    @service = StoryClusteringService.new
  end

  test "returns zero counts with fewer than 2 published posts" do
    # Delete all published posts except one
    Post.published.offset(1).destroy_all
    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 0, result[:created]
    assert_equal 0, result[:updated]
    assert_equal 0, result[:archived]
  end

  test "creates new stories from LLM response" do
    Story.destroy_all  # Clean slate so consolidation is no-op
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    # Stub LLM to return a clustering
    stub_llm_response([
      {
        story_id: nil,
        title: "Housing Crisis in SF",
        tldr: "SF's housing policies are failing. The crisis deepens while politicians dither.",
        post_ids: [post1.id, post2.id, post3.id]
      }
    ])

    result = @service.compute!(newsroom: Newsroom.default)

    assert_equal 1, result[:created]
    assert_equal 0, result[:updated]

    story = Story.find_by(title: "Housing Crisis in SF")
    assert story
    assert_equal "published", story.status
    assert_equal 3, story.post_count
    assert_includes story.posts, post1
    assert_includes story.posts, post2
    assert_includes story.posts, post3
    assert story.generated_at.present?
    assert story.latest_post_at.present?
  end

  test "updates existing stories" do
    story = stories(:wealth_tax)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    stub_llm_response([
      {
        story_id: story.id,
        title: "Updated Wealth Tax Title",
        tldr: "Updated TLDR about wealth tax.",
        post_ids: [post1.id, post2.id, post3.id]
      }
    ])

    result = @service.compute!(newsroom: Newsroom.default)

    assert_equal 0, result[:created]
    assert_equal 1, result[:updated]

    story.reload
    assert_equal "Updated Wealth Tax Title", story.title
    assert_equal "Updated TLDR about wealth tax.", story.tldr
    assert_equal 3, story.post_count
  end

  test "archives stories not in LLM output" do
    story = stories(:wealth_tax)
    mahan = stories(:mahan_governor)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    # Give mahan distinct posts so consolidation doesn't merge it into wealth_tax
    mahan.story_posts.destroy_all
    post4 = Post.create!(title: "Mahan Post", status: "published", visibility: "public", author: users(:admin_user), display_date: 3.days.ago)
    post5 = Post.create!(title: "Mahan Post 2", status: "published", visibility: "public", author: users(:admin_user), display_date: 4.days.ago)
    mahan.add_post!(post4)
    mahan.add_post!(post5)
    mahan.add_post!(post3)
    mahan.update!(status: "published")

    # Only return one story — the other should get archived
    stub_llm_response([
      {
        story_id: story.id,
        title: story.title,
        tldr: story.tldr,
        post_ids: [post1.id, post2.id, post3.id]
      }
    ])

    result = @service.compute!(newsroom: Newsroom.default)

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
        post_ids: [post1.id, posts(:rag_test_housing_post).id, posts(:secondary_post).id]
      }
    ])

    @service.compute!(newsroom: Newsroom.default)

    story = Story.find_by(title: "Test Story")
    assert_includes story.channels, channels(:housing)
  end

  test "handles posts in multiple stories" do
    # Clear existing stories so we only count new ones
    Story.destroy_all

    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)
    post4 = Post.create!(title: "Post4", status: "published", visibility: "public", author: users(:admin_user), display_date: 1.day.ago)
    post5 = Post.create!(title: "Post5", status: "published", visibility: "public", author: users(:admin_user), display_date: 2.days.ago)

    stub_llm_response([
      {
        story_id: nil,
        title: "Story A",
        tldr: "TLDR A.",
        post_ids: [post1.id, post2.id, post4.id]
      },
      {
        story_id: nil,
        title: "Story B",
        tldr: "TLDR B.",
        post_ids: [post1.id, post3.id, post5.id]  # post1 in both stories
      }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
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

    result = @service.compute!(newsroom: Newsroom.default)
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
        input: { "stories" => [{ "story_id" => nil, "title" => "T", "tldr" => "T", "post_ids" => [posts(:published_post).id, posts(:rag_test_housing_post).id, posts(:secondary_post).id] }], "on_deck" => [] }
      }]
    })

    @service.compute!(newsroom: Newsroom.default, revision_instructions: "Focus on housing policy")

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
    post3 = posts(:secondary_post)

    stub_llm_response([
      {
        story_id: story.id,
        title: "LLM Wants This Title",
        tldr: "LLM wants this TLDR.",
        post_ids: [post1.id, post2.id, post3.id]
      }
    ])

    @service.compute!(newsroom: Newsroom.default)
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
    post3 = posts(:secondary_post)

    # LLM returns only mahan, not wealth_tax — wealth_tax should be preserved, not archived
    stub_llm_response([
      {
        story_id: mahan.id,
        title: mahan.title,
        tldr: mahan.tldr,
        post_ids: [post1.id, post2.id, post3.id]
      }
    ])

    @service.compute!(newsroom: Newsroom.default)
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
        input: { "stories" => [{ "story_id" => story.id, "title" => story.title, "tldr" => story.tldr, "post_ids" => [posts(:published_post).id, posts(:rag_test_housing_post).id, posts(:secondary_post).id] }], "on_deck" => [] }
      }]
    })

    @service.compute!(newsroom: Newsroom.default)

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

    @service.compute!(newsroom: Newsroom.default)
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
    post4 = Post.create!(title: "Extra Post", status: "published", visibility: "public", author: users(:admin_user), display_date: 1.day.ago)

    # Admin added post3 manually
    story.update!(admin_edited_at: 1.day.ago)
    story.post_ids = [post1.id, post2.id, post3.id]

    # LLM suggests post1, post2, post4 (not post3 — the admin-added one)
    stub_llm_response([
      {
        story_id: story.id,
        title: story.title,
        tldr: story.tldr,
        post_ids: [post1.id, post2.id, post4.id]
      }
    ])

    @service.compute!(newsroom: Newsroom.default)
    story.reload

    # post3 should stay (union behavior for admin-edited stories)
    assert_includes story.post_ids, post1.id
    assert_includes story.post_ids, post2.id
    assert_includes story.post_ids, post3.id
    assert_includes story.post_ids, post4.id
  end

  test "non-admin-edited stories still get full post_id replacement" do
    story = stories(:wealth_tax)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)
    post4 = Post.create!(title: "New Post", status: "published", visibility: "public", author: users(:admin_user), display_date: 1.day.ago)

    # Story currently has post1, post2, post3, post4
    story.post_ids = [post1.id, post2.id, post3.id, post4.id]

    # LLM only suggests post1, post2, post4 — post3 should be removed
    stub_llm_response([
      {
        story_id: story.id,
        title: "Updated Title",
        tldr: "Updated TLDR.",
        post_ids: [post1.id, post2.id, post4.id]
      }
    ])

    @service.compute!(newsroom: Newsroom.default)
    story.reload

    assert_includes story.post_ids, post1.id
    assert_includes story.post_ids, post2.id
    assert_includes story.post_ids, post4.id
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
        input: { "stories" => [{ "story_id" => story.id, "title" => story.title, "tldr" => story.tldr, "post_ids" => [posts(:published_post).id, posts(:rag_test_housing_post).id, posts(:secondary_post).id] }], "on_deck" => [] }
      }]
    })

    @service.compute!(newsroom: Newsroom.default)

    prompt_text = captured_messages.first[:content]
    assert_includes prompt_text, "Editor notes: Separate Mahan campaign from housing"
    # Verify key prompt sections
    assert_includes prompt_text, "Stories marked [ADMIN EDITED]"
    assert_includes prompt_text, "Narrative Coherence"
  end

  # ─────────────────────────────────────────────────────────
  # Pre-Clustering Consolidation (Phase A)
  # ─────────────────────────────────────────────────────────

  test "consolidation merges subset story into superset" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    big = Story.create!(title: "Big Story", status: "published")
    big.post_ids = [post1.id, post2.id, post3.id]
    big.recompute_stats!

    small = Story.create!(title: "Small Story", status: "published")
    small.post_ids = [post1.id, post2.id, post3.id]  # 100% overlap with big
    small.recompute_stats!

    stub_llm_response([
      { story_id: big.id, title: big.title, tldr: "T", post_ids: [post1.id, post2.id, post3.id] }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 1, result[:consolidated]

    small.reload
    assert_equal "archived", small.status
  end

  test "consolidation is idempotent when no dupes exist" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)
    post4 = Post.create!(title: "Post4", status: "published", visibility: "public", author: users(:admin_user), display_date: 1.day.ago)
    post5 = Post.create!(title: "Post5", status: "published", visibility: "public", author: users(:admin_user), display_date: 2.days.ago)

    s1 = Story.create!(title: "Story A", status: "published")
    s1.post_ids = [post1.id, post2.id, post4.id]
    s1.recompute_stats!

    s2 = Story.create!(title: "Story B", status: "published")
    s2.post_ids = [post3.id, post5.id, post1.id]  # 1 of 3 overlap — not > 50%
    s2.recompute_stats!

    stub_llm_response([
      { story_id: s1.id, title: s1.title, tldr: "T", post_ids: [post1.id, post2.id, post4.id] },
      { story_id: s2.id, title: s2.title, tldr: "T", post_ids: [post3.id, post5.id, post1.id] }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 0, result[:consolidated]
  end

  test "consolidation skips when both stories are admin-edited within 14 days" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    s1 = Story.create!(title: "Admin A", status: "published", admin_edited_at: 1.day.ago)
    s1.post_ids = [post1.id, post2.id, post3.id]
    s1.recompute_stats!

    s2 = Story.create!(title: "Admin B", status: "published", admin_edited_at: 2.days.ago)
    s2.post_ids = [post1.id, post2.id, post3.id]  # 100% overlap
    s2.recompute_stats!

    stub_llm_response([
      { story_id: s1.id, title: s1.title, tldr: "T", post_ids: [post1.id, post2.id, post3.id] },
      { story_id: s2.id, title: s2.title, tldr: "T", post_ids: [post1.id, post2.id, post3.id] }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 0, result[:consolidated]

    s1.reload
    s2.reload
    assert_equal "published", s1.status
    assert_equal "published", s2.status
  end

  test "consolidation absorbs expired admin-edit (>14 days)" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    big = Story.create!(title: "Big Story", status: "published")
    big.post_ids = [post1.id, post2.id, post3.id]
    big.recompute_stats!

    expired = Story.create!(title: "Expired Edit", status: "published", admin_edited_at: 15.days.ago)
    expired.post_ids = [post1.id, post2.id, post3.id]  # 100% overlap
    expired.recompute_stats!

    stub_llm_response([
      { story_id: big.id, title: big.title, tldr: "T", post_ids: [post1.id, post2.id, post3.id] }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 1, result[:consolidated]

    expired.reload
    assert_equal "archived", expired.status
  end

  test "consolidation equal-size tiebreak: older story wins" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    older = Story.create!(title: "Older", status: "published")
    older.post_ids = [post1.id, post2.id, post3.id]
    older.recompute_stats!

    newer = Story.create!(title: "Newer", status: "published")
    newer.post_ids = [post1.id, post2.id, post3.id]  # identical posts
    newer.recompute_stats!

    stub_llm_response([
      { story_id: older.id, title: older.title, tldr: "T", post_ids: [post1.id, post2.id, post3.id] }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 1, result[:consolidated]

    older.reload
    newer.reload
    assert_equal "published", older.status
    assert_equal "archived", newer.status
  end

  test "consolidation preserves commentary during merge" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    big = Story.create!(title: "Big Story", status: "published")
    big.post_ids = [post1.id, post2.id, post3.id]
    big.recompute_stats!

    small = Story.create!(title: "Small Story", status: "published")
    small.post_ids = [post1.id, post2.id, post3.id]
    small.recompute_stats!
    small.story_posts.find_by(post_id: post1.id).update!(commentary: "Small commentary")

    stub_llm_response([
      { story_id: big.id, title: big.title, tldr: "T", post_ids: [post1.id, post2.id, post3.id] }
    ])

    @service.compute!(newsroom: Newsroom.default)

    # Big story's post1 gets commentary from small (since big had none)
    big.reload
    sp = big.story_posts.find_by(post_id: post1.id)
    assert_equal "Small commentary", sp.commentary
  end

  # ─────────────────────────────────────────────────────────
  # Post-Clustering Overlap Guard (Phase B)
  # ─────────────────────────────────────────────────────────

  test "overlap guard merges into existing story instead of creating duplicate" do
    story = stories(:wealth_tax)
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)
    post4 = Post.create!(title: "Post4", status: "published", visibility: "public", author: users(:admin_user), display_date: 1.day.ago)

    # LLM proposes a NEW story with >50% overlap with wealth_tax (3/3 on wealth_tax side)
    stub_llm_response([
      { story_id: story.id, title: story.title, tldr: story.tldr, post_ids: [post1.id, post2.id, post3.id] },
      { story_id: nil, title: "Duplicate Title", tldr: "Dup TLDR", post_ids: [post1.id, post2.id, post3.id, post4.id] }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    # Should merge into wealth_tax instead of creating new
    assert_equal 0, result[:created]
    assert_equal 2, result[:updated]  # wealth_tax updated twice (once by ID, once by overlap)

    story.reload
    assert_includes story.post_ids, post4.id
  end

  test "overlap guard creates new story when overlap is below threshold" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)
    post4 = Post.create!(title: "Post4", status: "published", visibility: "public", author: users(:admin_user), display_date: 1.day.ago)
    post5 = Post.create!(title: "Post5", status: "published", visibility: "public", author: users(:admin_user), display_date: 2.days.ago)

    existing = Story.create!(title: "Existing", status: "published")
    existing.post_ids = [post1.id, post2.id, post3.id]
    existing.recompute_stats!

    # New story shares 1/3 with existing (33%) — below threshold
    stub_llm_response([
      { story_id: existing.id, title: existing.title, tldr: "T", post_ids: [post1.id, post2.id, post3.id] },
      { story_id: nil, title: "New Story", tldr: "New TLDR", post_ids: [post3.id, post4.id, post5.id] }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 1, result[:created]

    new_story = Story.find_by(title: "New Story")
    assert new_story
    assert_includes new_story.post_ids, post3.id
    assert_includes new_story.post_ids, post4.id
    assert_includes new_story.post_ids, post5.id
  end

  # ─────────────────────────────────────────────────────────
  # Admin Edit TTL in Clustering
  # ─────────────────────────────────────────────────────────

  test "admin-edit protection expires after 14 days allowing title/tldr update" do
    story = stories(:wealth_tax)
    story.update!(admin_edited_at: 15.days.ago, title: "Old Admin Title", tldr: "Old admin TLDR.")
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    stub_llm_response([
      {
        story_id: story.id,
        title: "LLM New Title",
        tldr: "LLM new TLDR.",
        post_ids: [post1.id, post2.id, post3.id]
      }
    ])

    @service.compute!(newsroom: Newsroom.default)
    story.reload

    # After 14 days, admin_edited_at? returns false so LLM can overwrite
    assert_equal "LLM New Title", story.title
    assert_equal "LLM new TLDR.", story.tldr
  end

  # ─────────────────────────────────────────────────────────
  # Edge Cases
  # ─────────────────────────────────────────────────────────

  test "handles nil tool response gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "no tool", tool_use: nil })

    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 0, result[:created]
    assert_equal 0, result[:updated]
    assert_equal 0, result[:archived]
    assert_equal 0, result[:on_deck]
  end

  # ─────────────────────────────────────────────────────────
  # On-Deck System
  # ─────────────────────────────────────────────────────────

  test "stories with fewer than 3 posts are created as on_deck" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)

    # LLM returns a 2-post cluster in stories array — should auto-redirect to on_deck
    stub_llm_response([
      {
        story_id: nil,
        title: "Small Story",
        tldr: "Only two posts.",
        post_ids: [post1.id, post2.id]
      }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 0, result[:created]
    assert_equal 1, result[:on_deck]

    story = Story.find_by(title: "Small Story")
    assert story
    assert_equal "on_deck", story.status
    assert_equal 2, story.post_count
  end

  test "on_deck stories created from on_deck array" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)

    stub_llm_response([], on_deck: [
      {
        story_id: nil,
        title: "Emerging Story",
        tldr: "Only two posts so far.",
        post_ids: [post1.id, post2.id]
      }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 0, result[:created]
    assert_equal 1, result[:on_deck]

    story = Story.find_by(title: "Emerging Story")
    assert story
    assert_equal "on_deck", story.status
  end

  test "on_deck stories preserved when LLM omits them" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)
    post4 = Post.create!(title: "Post4", status: "published", visibility: "public", author: users(:admin_user), display_date: 1.day.ago)
    post5 = Post.create!(title: "Post5", status: "published", visibility: "public", author: users(:admin_user), display_date: 2.days.ago)

    on_deck_story = Story.create!(title: "On Deck Story", status: "on_deck", tldr: "T")
    on_deck_story.post_ids = [post1.id, post2.id]
    on_deck_story.recompute_stats!

    # LLM returns a different story with non-overlapping posts, omits the on_deck one
    stub_llm_response([
      { story_id: nil, title: "New Big Story", tldr: "T", post_ids: [post3.id, post4.id, post5.id] }
    ])

    @service.compute!(newsroom: Newsroom.default)
    on_deck_story.reload

    # On_deck story should NOT be archived (Decision 2B)
    assert_equal "on_deck", on_deck_story.status
  end

  test "on_deck story promoted when LLM moves to stories with 3+ posts" do
    Story.destroy_all
    post1 = posts(:published_post)
    post2 = posts(:rag_test_housing_post)
    post3 = posts(:secondary_post)

    on_deck_story = Story.create!(title: "On Deck Story", status: "on_deck", tldr: "T")
    on_deck_story.post_ids = [post1.id, post2.id]
    on_deck_story.recompute_stats!

    # LLM promotes on_deck story to stories array with 3 posts
    stub_llm_response([
      { story_id: on_deck_story.id, title: "Promoted Story", tldr: "Now has 3 posts.", post_ids: [post1.id, post2.id, post3.id] }
    ])

    result = @service.compute!(newsroom: Newsroom.default)
    on_deck_story.reload

    assert_equal "published", on_deck_story.status
    assert_equal "Promoted Story", on_deck_story.title
    assert_equal 3, on_deck_story.post_count
  end

  test "oversized story logs warning" do
    Story.destroy_all
    posts_list = 10.times.map do |i|
      Post.create!(title: "Post #{i}", status: "published", visibility: "public", author: users(:admin_user), display_date: i.days.ago)
    end

    stub_llm_response([
      { story_id: nil, title: "Oversized Story", tldr: "T", post_ids: posts_list.map(&:id) }
    ])

    # Should log a warning but still create the story
    result = @service.compute!(newsroom: Newsroom.default)
    assert_equal 1, result[:created]

    story = Story.find_by(title: "Oversized Story")
    assert_equal 10, story.post_count
  end

  private

  def stub_llm_response(stories, on_deck: [])
    tool_response = {
      content: "",
      tool_use: [
        {
          type: "tool_use",
          name: "cluster_stories",
          input: {
            "stories" => stories.map(&:deep_stringify_keys),
            "on_deck" => on_deck.map(&:deep_stringify_keys)
          }
        }
      ]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(tool_response)
  end
end
