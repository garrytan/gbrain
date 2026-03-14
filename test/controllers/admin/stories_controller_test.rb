require "test_helper"

class Admin::StoriesControllerTest < ActionDispatch::IntegrationTest
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    @story = stories(:wealth_tax)
    @draft_story = stories(:mahan_governor)
    @archived_story = stories(:archived_story)
  end

  # ─────────────────────────────────────────────────────────
  # Index
  # ─────────────────────────────────────────────────────────

  test "index shows published stories by default" do
    get admin_stories_path
    assert_response :success
    assert_includes response.body, @story.title
  end

  test "index shows draft stories with tab" do
    get admin_stories_path(tab: "draft")
    assert_response :success
    assert_includes response.body, @draft_story.title
  end

  test "index shows archived stories with tab" do
    get admin_stories_path(tab: "archived")
    assert_response :success
    assert_includes response.body, @archived_story.title
  end

  test "index requires admin" do
    sign_out_and_sign_in_as(users(:verified_user))
    get admin_stories_path
    assert_response :redirect
  end

  # ─────────────────────────────────────────────────────────
  # Show
  # ─────────────────────────────────────────────────────────

  test "show displays story details" do
    get admin_story_path(@story)
    assert_response :success
    assert_includes response.body, ERB::Util.html_escape(@story.title)
  end

  test "show displays posts in story" do
    get admin_story_path(@story)
    assert_response :success
    @story.posts.each do |post|
      assert_includes response.body, ERB::Util.html_escape(post.title.truncate(50))
    end
  end

  # ─────────────────────────────────────────────────────────
  # Create
  # ─────────────────────────────────────────────────────────

  test "new renders form" do
    get new_admin_story_path
    assert_response :success
  end

  test "create makes new story" do
    assert_difference "Story.count", 1 do
      post admin_stories_path, params: { story: { title: "New Test Story", tldr: "A test." } }
    end
    assert_redirected_to admin_story_path(Story.last)
    assert_equal "draft", Story.last.status
  end

  test "create with invalid params renders form" do
    post admin_stories_path, params: { story: { title: "" } }
    assert_response :unprocessable_entity
  end

  # ─────────────────────────────────────────────────────────
  # Edit / Update
  # ─────────────────────────────────────────────────────────

  test "edit renders form" do
    get edit_admin_story_path(@story)
    assert_response :success
  end

  test "update changes story attributes" do
    patch admin_story_path(@story), params: { story: { title: "Updated Title" } }
    assert_redirected_to admin_story_path(@story)
    @story.reload
    assert_equal "Updated Title", @story.title
  end

  # ─────────────────────────────────────────────────────────
  # Destroy
  # ─────────────────────────────────────────────────────────

  test "destroy deletes story" do
    story = Story.create!(title: "To Delete", status: "draft")
    assert_difference "Story.count", -1 do
      delete admin_story_path(story)
    end
    assert_redirected_to admin_stories_path
  end

  # ─────────────────────────────────────────────────────────
  # Publish / Archive / Unarchive
  # ─────────────────────────────────────────────────────────

  test "publish changes draft to published" do
    patch publish_admin_story_path(@draft_story)
    @draft_story.reload
    assert_equal "published", @draft_story.status
  end

  test "archive changes published to archived and unpins" do
    @story.pin_to_position!(1)
    assert @story.pinned?

    patch archive_admin_story_path(@story)
    @story.reload
    assert_equal "archived", @story.status
    assert_not @story.pinned?
  end

  test "unarchive changes archived to draft" do
    patch unarchive_admin_story_path(@archived_story)
    @archived_story.reload
    assert_equal "draft", @archived_story.status
  end

  # ─────────────────────────────────────────────────────────
  # Pin / Unpin
  # ─────────────────────────────────────────────────────────

  test "pin sets story to homepage position" do
    patch pin_admin_story_path(@story, position: 2)
    @story.reload
    assert @story.pinned?
    assert_equal 2, @story.pinned_position
  end

  test "pin defaults to position 1" do
    patch pin_admin_story_path(@story)
    @story.reload
    assert_equal 1, @story.pinned_position
  end

  test "pin returns JSON" do
    patch pin_admin_story_path(@story, position: 3), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 3, json["pinned_position"]
    assert_equal "Headline 2", json["position_name"]
  end

  test "unpin removes story from homepage" do
    @story.pin_to_position!(1)
    patch unpin_admin_story_path(@story)
    @story.reload
    assert_not @story.pinned?
  end

  test "pinned_positions returns JSON" do
    @story.pin_to_position!(2)
    get pinned_positions_admin_story_path(@story), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal 5, json["positions"].length
    assert_equal 2, json["post_pinned_position"]
  end

  # ─────────────────────────────────────────────────────────
  # Regenerate
  # ─────────────────────────────────────────────────────────

  test "regenerate enqueues StoryRegenerationJob" do
    assert_enqueued_with(job: StoryRegenerationJob) do
      post regenerate_admin_story_path(@story)
    end
  end

  test "regenerate sets generation_status to generating" do
    post regenerate_admin_story_path(@story)
    @story.reload
    assert_equal "generating", @story.generation_status
  end

  test "regenerate saves revision_instructions" do
    post regenerate_admin_story_path(@story), params: { revision_instructions: "Focus on housing" }
    @story.reload
    assert_equal "Focus on housing", @story.revision_instructions
  end

  test "generation_status returns JSON with status" do
    @story.update!(generation_status: "generating")
    get generation_status_admin_story_path(@story), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "generating", json["status"]
    assert json.key?("title")
    assert json.key?("tldr")
    assert json.key?("commentaries_count")
  end

  test "generation_status returns generated after completion" do
    @story.update!(generation_status: "generated")
    get generation_status_admin_story_path(@story), as: :json
    json = JSON.parse(response.body)
    assert_equal "generated", json["status"]
  end

  # ─────────────────────────────────────────────────────────
  # Reingest All
  # ─────────────────────────────────────────────────────────

  test "reingest_all enqueues StoryReingestJob" do
    assert_enqueued_with(job: StoryReingestJob) do
      post reingest_all_admin_stories_path
    end
    assert_redirected_to admin_stories_path
  end

  test "reingest_all passes revision_instructions" do
    assert_enqueued_with(job: StoryReingestJob) do
      post reingest_all_admin_stories_path, params: { revision_instructions: "Focus on education" }
    end
  end

  # ─────────────────────────────────────────────────────────
  # Post Management
  # ─────────────────────────────────────────────────────────

  test "add_post adds post to story" do
    new_post = Post.create!(title: "Orphan Post", author: @admin, status: "published", visibility: "public")

    post add_post_admin_story_path(@story), params: { post_id: new_post.id }
    assert_redirected_to admin_story_path(@story)
    assert_includes @story.posts.reload, new_post
  end

  test "remove_post removes post from story" do
    post_to_remove = @story.posts.first

    delete remove_post_admin_story_path(@story), params: { post_id: post_to_remove.id }
    assert_redirected_to admin_story_path(@story)
    assert_not_includes @story.posts.reload, post_to_remove
  end

  test "set_representative sets representative post and marks admin edited" do
    target_post = @story.posts.first
    assert_nil @story.representative_post_id

    patch set_representative_admin_story_path(@story), params: { post_id: target_post.id }
    assert_redirected_to admin_story_path(@story)

    @story.reload
    assert_equal target_post.id, @story.representative_post_id
    assert @story.admin_edited_at?
  end

  # ─────────────────────────────────────────────────────────
  # Admin Edit Tracking
  # ─────────────────────────────────────────────────────────

  test "update sets admin_edited_at when title changes" do
    assert_nil @story.admin_edited_at

    patch admin_story_path(@story), params: { story: { title: "New Admin Title" } }
    @story.reload

    assert @story.admin_edited_at?
    assert_equal "New Admin Title", @story.title
  end

  test "update does not set admin_edited_at for revision_instructions only" do
    patch admin_story_path(@story), params: { story: { revision_instructions: "Some notes" } }
    @story.reload

    assert_not @story.admin_edited_at?
  end

  test "create sets admin_edited_at" do
    post admin_stories_path, params: { story: { title: "Brand New Story", tldr: "Admin created." } }
    new_story = Story.last
    assert new_story.admin_edited_at?
  end

  test "add_post sets admin_edited_at" do
    new_post = Post.create!(title: "Added Post", author: @admin, status: "published", visibility: "public")

    post add_post_admin_story_path(@story), params: { post_id: new_post.id }
    @story.reload

    assert @story.admin_edited_at?
  end

  test "remove_post adds post to excluded_post_ids" do
    post_to_remove = @story.posts.first

    delete remove_post_admin_story_path(@story), params: { post_id: post_to_remove.id }
    @story.reload

    assert @story.admin_edited_at?
    assert_includes @story.excluded_post_ids, post_to_remove.id
  end

  test "regenerate sets admin_edited_at" do
    assert_nil @story.admin_edited_at

    post regenerate_admin_story_path(@story)
    @story.reload

    assert @story.admin_edited_at?
  end

  # ─────────────────────────────────────────────────────────
  # Suggested Posts (Embedding Similarity)
  # ─────────────────────────────────────────────────────────

  test "show ranks suggested posts by embedding similarity" do
    source = content_sources(:garry_tweet)

    # Create a bundle for the story's post with a known embedding
    story_bundle = ContentBundle.create!(
      root_content_source: source, bundle_type: :single, post_worthy: true,
      embedding: Array.new(1536) { 0.5 }
    )
    story_post = Post.create!(
      title: "Story Post", author: @admin, status: "published", visibility: "public",
      content_bundle: story_bundle
    )
    test_story = Story.create!(title: "Embedding Test Story", status: "published")
    test_story.add_post!(story_post)

    # Create a similar orphan (embedding close to story)
    similar_bundle = ContentBundle.create!(
      root_content_source: source, bundle_type: :single, post_worthy: true,
      embedding: Array.new(1536) { 0.5 }
    )
    similar_post = Post.create!(
      title: "Similar Orphan Post", author: @admin, status: "published", visibility: "public",
      content_bundle: similar_bundle
    )

    # Create a dissimilar orphan (embedding far from story)
    dissimilar_embedding = Array.new(1536) { |i| i < 768 ? 1.0 : -1.0 }
    dissimilar_bundle = ContentBundle.create!(
      root_content_source: source, bundle_type: :single, post_worthy: true,
      embedding: dissimilar_embedding
    )
    dissimilar_post = Post.create!(
      title: "Dissimilar Orphan Post", author: @admin, status: "published", visibility: "public",
      content_bundle: dissimilar_bundle
    )

    get admin_story_path(test_story)
    assert_response :success

    # Similar post should appear before dissimilar post
    similar_pos = response.body.index("Similar Orphan Post")
    dissimilar_pos = response.body.index("Dissimilar Orphan Post")
    assert similar_pos, "Similar post should appear in suggested posts"
    assert dissimilar_pos, "Dissimilar post should appear in suggested posts"
    assert similar_pos < dissimilar_pos, "Similar post should rank higher than dissimilar post"

    # Should show relevance scores
    assert_includes response.body, "%"
    assert_includes response.body, "Ranked by similarity"
  end

  test "show falls back to recent posts when no embeddings" do
    # Use the default @story which has no bundle embeddings
    get admin_story_path(@story)
    assert_response :success
    # Should show fallback text
    assert_includes response.body, "Recent unassigned posts"
  end

  # ─────────────────────────────────────────────────────────
  # Scan Channels (Story Finder)
  # ─────────────────────────────────────────────────────────

  test "scan_channels queues jobs for each channel and redirects" do
    channel = channels(:housing)
    @story.story_channels.create!(channel: channel) unless @story.channels.include?(channel)

    assert_enqueued_jobs 1, only: NewsScanChannelJob do
      post scan_channels_admin_story_path(@story)
    end
    assert_redirected_to admin_story_path(@story)
    assert_match "Scanning", flash[:notice]
  end

  test "scan_channels with no channels redirects with alert" do
    # Create a story with no posts/channels
    empty_story = Story.create!(title: "No Channels Story", status: "draft")

    post scan_channels_admin_story_path(empty_story)
    assert_redirected_to admin_story_path(empty_story)
    assert_match "No channels", flash[:alert]
  end

  test "scan_status returns scanning when active scans exist" do
    NewsScan.create!(story: @story, status: "searching", started_at: Time.current)

    get scan_status_admin_story_path(@story), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "scanning", data["status"]
    assert data["active_count"] >= 1
  end

  test "scan_status returns complete when no active scans" do
    get scan_status_admin_story_path(@story), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "complete", data["status"]
  end

  test "scan_status returns failed when recent scan failed" do
    scan = NewsScan.create!(story: @story, status: "failed", started_at: 5.minutes.ago, error_message: "Exa API timeout")
    scan.update_column(:updated_at, 5.minutes.ago)

    get scan_status_admin_story_path(@story), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "failed", data["status"]
    assert_equal "Exa API timeout", data["error_message"]
  end

  # ─────────────────────────────────────────────────────────
  # Story Finder Tab (Wire Room on Story Show)
  # ─────────────────────────────────────────────────────────

  test "show renders story finder tab with channel clusters (fallback)" do
    channel = channels(:housing)
    @story.story_channels.create!(channel: channel) unless @story.channels.include?(channel)

    scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    article = scan.news_scan_articles.create!(
      channel: channel,
      url: "https://example.com/story-test",
      title: "Story Test Article"
    )
    scan.news_scan_clusters.create!(
      channel: channel,
      headline: "Story Finder Test Cluster",
      worthiness_score: 75,
      article_ids: [article.id],
      why_interesting: "Testing story finder"
    )

    get admin_story_path(@story)
    assert_response :success
    assert_match "Story Finder", response.body
    assert_match "Story Finder Test Cluster", response.body
    assert_match "Channel results", response.body
  end

  test "show prefers story-targeted scan results over channel fallback" do
    story = Story.create!(title: "Story Targeted Test", status: "published")

    scan = NewsScan.create!(story: story, status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    article = scan.news_scan_articles.create!(
      story: story,
      url: "https://example.com/story-targeted",
      title: "Story Targeted Article"
    )
    scan.news_scan_clusters.create!(
      story: story,
      headline: "Story Targeted Cluster",
      worthiness_score: 85,
      article_ids: [article.id]
    )

    get admin_story_path(story)
    assert_response :success
    assert_match "Story-targeted", response.body
    assert_match "Story Targeted Cluster", response.body
  end

  test "show displays last scanned timestamp for story-targeted scans" do
    story = Story.create!(title: "Timestamp Test", status: "published")
    scan = NewsScan.create!(story: story, status: "complete", started_at: 2.hours.ago, completed_at: 1.hour.ago)
    scan.news_scan_articles.create!(story: story, url: "https://example.com/ts")
    scan.news_scan_clusters.create!(story: story, headline: "TS Cluster", worthiness_score: 80, article_ids: [])

    get admin_story_path(story)
    assert_response :success
    assert_match "Last scanned", response.body
  end

  # ─────────────────────────────────────────────────────────
  # Scan Story
  # ─────────────────────────────────────────────────────────

  test "scan_story creates scan and enqueues job" do
    assert_enqueued_with(job: StoryNewsScanSingleJob) do
      post scan_story_admin_story_path(@story)
    end
    assert_redirected_to admin_story_path(@story)
    assert_match "Scanning", flash[:notice]

    scan = NewsScan.last
    assert_equal @story, scan.story
  end

  # ─────────────────────────────────────────────────────────
  # Create Post from Cluster
  # ─────────────────────────────────────────────────────────

  test "create_post_from_cluster creates draft post and links to story" do
    scan = NewsScan.create!(story: @story, status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    cluster = scan.news_scan_clusters.create!(
      story: @story,
      headline: "Breaking Story",
      worthiness_score: 90,
      article_ids: [],
      why_interesting: "Very relevant",
      editorial_brief: "Cover from this angle",
      evidence_preview: [{ "title" => "Source 1", "url" => "https://example.com/source1" }]
    )

    assert_difference "Post.count", 1 do
      post create_post_from_cluster_admin_story_path(@story), params: { cluster_id: cluster.id }
    end

    new_post = Post.last
    assert_includes @story.reload.post_ids, new_post.id
    assert_redirected_to edit_admin_post_path(new_post)
  end

  test "create_post_from_cluster works for channel-fallback cluster" do
    channel = channels(:housing)
    @story.story_channels.create!(channel: channel) unless @story.channels.include?(channel)

    scan = NewsScan.create!(status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    cluster = scan.news_scan_clusters.create!(
      channel: channel,
      headline: "Channel Cluster",
      worthiness_score: 80,
      article_ids: [],
      evidence_preview: [{ "url" => "https://example.com/ch1" }]
    )

    assert_difference "Post.count", 1 do
      post create_post_from_cluster_admin_story_path(@story), params: { cluster_id: cluster.id }
    end

    assert_redirected_to edit_admin_post_path(Post.last)
  end

  test "create_post_from_cluster rejects cluster belonging to different story" do
    other_story = Story.create!(title: "Other Story", status: "published")
    scan = NewsScan.create!(story: other_story, status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    cluster = scan.news_scan_clusters.create!(
      story: other_story,
      headline: "Unauthorized Cluster",
      worthiness_score: 90,
      article_ids: []
    )

    post create_post_from_cluster_admin_story_path(@story), params: { cluster_id: cluster.id }
    assert_redirected_to admin_story_path(@story)
    assert_match "Cluster not found", flash[:alert]
  end

  test "create_post_from_cluster works when story has no channels but cluster matches story_id" do
    channelless_story = Story.create!(title: "No Channels", status: "published")
    scan = NewsScan.create!(story: channelless_story, status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    cluster = scan.news_scan_clusters.create!(
      story: channelless_story,
      headline: "Story Only Cluster",
      worthiness_score: 85,
      article_ids: [],
      evidence_preview: [{ "url" => "https://example.com/s1" }]
    )

    assert_difference "Post.count", 1 do
      post create_post_from_cluster_admin_story_path(channelless_story), params: { cluster_id: cluster.id }
    end
  end

  test "create_post_from_cluster redirects with alert when cluster not found" do
    post create_post_from_cluster_admin_story_path(@story), params: { cluster_id: 999_999 }
    assert_redirected_to admin_story_path(@story)
    assert_match "Cluster not found", flash[:alert]
  end

  # ─────────────────────────────────────────────────────────
  # Index Badges (Developing / Stale)
  # ─────────────────────────────────────────────────────────

  test "index shows Developing badge for stories with high-scoring recent clusters" do
    scan = NewsScan.create!(story: @story, status: "complete", started_at: 1.minute.ago, completed_at: Time.current)
    scan.news_scan_clusters.create!(
      story: @story,
      headline: "Hot Lead",
      worthiness_score: 85,
      article_ids: []
    )

    get admin_stories_path
    assert_response :success
    assert_match "Developing", response.body
  end

  test "index shows Stale badge for stories scanned over 7 days ago" do
    story = stories(:wealth_tax)
    NewsScan.create!(story: story, status: "complete", completed_at: 10.days.ago, channel_count: 0)

    get admin_stories_path
    assert_response :success
    assert_match "Stale", response.body
  end

  test "index does not show Stale badge for never-scanned stories" do
    get admin_stories_path
    assert_response :success
    assert_no_match(/Stale/, response.body)
  end

  # ─────────────────────────────────────────────────────────
  # Merge
  # ─────────────────────────────────────────────────────────

  test "merge transfers posts from source and archives it" do
    source = Story.create!(title: "Source Story", status: "published", post_count: 0)
    source_post = Post.create!(title: "Source Post", author: @admin, status: "published", visibility: "public", display_date: 1.day.ago)
    source.add_post!(source_post)

    post merge_admin_story_path(@story), params: { source_story_id: source.id }
    assert_redirected_to admin_story_path(@story)

    @story.reload
    source.reload
    assert_includes @story.post_ids, source_post.id
    assert source.archived?
    assert @story.admin_edited_at?
  end

  test "merge show page displays merge dropdown" do
    other = Story.create!(title: "Other Active Story", status: "published")
    get admin_story_path(@story)
    assert_response :success
    assert_includes response.body, "Merge Another Story"
    assert_includes response.body, "Other Active Story"
  end

  # ─────────────────────────────────────────────────────────
  # Post Management Edge Cases
  # ─────────────────────────────────────────────────────────

  test "add_post warns when fewer than 2 posts" do
    # Create a story with 0 posts
    empty_story = Story.create!(title: "Empty", status: "draft", post_count: 0)
    new_post = Post.create!(title: "Only Post", author: @admin, status: "published", visibility: "public")

    post add_post_admin_story_path(empty_story), params: { post_id: new_post.id }
    assert_redirected_to admin_story_path(empty_story)
    assert_includes flash[:notice], "Warning"
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def sign_out_and_sign_in_as(user)
    delete session_path
    sign_in_as(user)
  end
end
