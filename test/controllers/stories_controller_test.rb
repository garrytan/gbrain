require "test_helper"

class StoriesControllerTest < ActionDispatch::IntegrationTest
  include SessionTestHelper

  setup do
    @story = stories(:wealth_tax)
    @admin = users(:admin_user)
  end

  # === Index ===

  test "index returns success for anonymous user" do
    get stories_path
    assert_response :success
  end

  test "index renders tile grid layout" do
    get stories_path
    assert_select ".grid"
  end

  test "index shows published stories" do
    story = Story.create!(
      title: "Housing Crisis Deepens",
      tldr: "SF's housing policies are failing.",
      status: "published",
      post_count: 3,
      latest_post_at: 1.day.ago
    )
    post1 = Post.create!(title: "Post 1", status: "published", visibility: "public", published_at: 1.day.ago, author: @admin)
    post2 = Post.create!(title: "Post 2", status: "published", visibility: "public", published_at: 2.days.ago, author: @admin)
    story.posts << [post1, post2]
    story.channels << channels(:housing)

    get stories_path

    assert_response :success
    assert_match(/Housing Crisis Deepens/, response.body)
  end

  test "index does not show archived stories" do
    Story.create!(
      title: "Old News Story",
      tldr: "This story is archived.",
      status: "archived",
      post_count: 2,
      latest_post_at: 30.days.ago
    )

    get stories_path

    assert_response :success
    assert_no_match(/Old News Story/, response.body)
  end

  test "index shows story title in tile" do
    Story.create!(
      title: "Multi-Channel Story",
      tldr: "Spans many topics.",
      status: "published",
      post_count: 2,
      latest_post_at: 1.day.ago
    )

    get stories_path

    assert_response :success
    assert_match(/Multi-Channel Story/, response.body)
  end

  test "index shows post count for stories" do
    Story.create!(
      title: "Big Story",
      tldr: "Lots of posts.",
      status: "published",
      post_count: 5,
      latest_post_at: 1.day.ago
    )

    get stories_path

    assert_response :success
    assert_match(/5 articles/, response.body)
  end

  test "index tiles link directly to story page" do
    story = Story.create!(
      title: "Linked Story",
      tldr: "Click to read.",
      status: "published",
      post_count: 5,
      latest_post_at: 1.day.ago
    )

    get stories_path

    assert_response :success
    assert_select "a[href=?]", story_path(story)
  end

  test "index shows orphan posts not in any story" do
    Post.create!(
      title: "Standalone Essay About Nothing",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    )

    get stories_path

    assert_response :success
    assert_match(/Standalone Essay About Nothing/, response.body)
    # Header now interpolates `outlet.site_name` (so RA gets "More from Root
    # Access"). On the default GL test host the apostrophe ends up HTML-escaped.
    expected_name = ERB::Util.html_escape(Current.outlet&.site_name || Outlets::GarrysList.site_name)
    assert_match(/More from #{Regexp.escape(expected_name)}/, response.body)
  end

  test "index shows empty state when no stories or posts" do
    Story.destroy_all
    Post.destroy_all

    get stories_path

    assert_response :success
    assert_match(/No stories yet/, response.body)
  end

  test "stories are ordered by latest_post_at" do
    Story.create!(title: "Older Story", tldr: "Old.", status: "published", post_count: 2, latest_post_at: 5.days.ago)
    Story.create!(title: "Newer Story", tldr: "New.", status: "published", post_count: 2, latest_post_at: 1.day.ago)

    get stories_path

    assert_response :success
    newer_pos = response.body.index("Newer Story")
    older_pos = response.body.index("Older Story")
    assert newer_pos < older_pos, "Newer story should appear first"
  end

  # === Show ===

  test "show returns success for published story" do
    get story_path(@story)
    assert_response :success
  end

  test "show displays story title and tldr" do
    get story_path(@story)
    assert_select "h1", text: @story.title
    assert_match(/proposed wealth tax/, response.body)
  end

  test "show does not display channel tags" do
    @story.channels << channels(:housing) unless @story.channels.include?(channels(:housing))

    get story_path(@story)
    assert_response :success
    # Channel chiclets removed from story show page for cleaner design
    assert_no_match(/bg-fog.*Housing/, response.body)
  end

  test "show displays posts in the story" do
    post = Post.create!(
      title: "Wealth Tax Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    )
    @story.posts << post

    get story_path(@story)
    assert_response :success
    # Post title no longer shown as visible text (removed in v0.25),
    # but the post link is present
    assert_select "a[href=?]", post_path(post)
  end

  test "show returns 404 for archived story" do
    @story.update!(status: "archived")
    get story_path(@story)
    assert_response :not_found
  end

  test "show returns 404 for draft story when not admin" do
    @story.update!(status: "draft")
    get story_path(@story)
    assert_response :not_found
  end

  test "show allows admin to view draft story" do
    sign_in_as(@admin)
    @story.update!(status: "draft")
    get story_path(@story)
    assert_response :success
    assert_match(/Draft/, response.body)
  end

  test "show allows admin to view archived story" do
    sign_in_as(@admin)
    @story.update!(status: "archived")
    get story_path(@story)
    assert_response :success
  end

  test "show displays admin bar for admin users" do
    sign_in_as(@admin)
    get story_path(@story)
    assert_response :success
    assert_match(/Admin/, response.body)
    assert_match(/Admin View/, response.body)
    assert_match(/Regenerate/, response.body)
  end

  test "show does not display admin bar for non-admin users" do
    get story_path(@story)
    assert_response :success
    assert_no_match(/Admin View/, response.body)
  end

  test "show has back link to stories index" do
    get story_path(@story)
    assert_select "a[href=?]", stories_path
  end

  test "show displays per-post commentary" do
    post = Post.create!(
      title: "Commentary Test Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    )
    @story.posts << post
    sp = StoryPost.find_by(story: @story, post: post)
    sp.update!(commentary: "This is where the bleeding started.")

    get story_path(@story)
    assert_response :success
    assert_match(/This is where the bleeding started/, response.body)
  end

  test "show renders card without commentary when commentary is nil" do
    post = Post.create!(
      title: "No Commentary Post",
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      author: @admin
    )
    @story.posts << post

    get story_path(@story)
    assert_response :success
    # Post title no longer shown as visible text (removed in v0.25),
    # but the post link is still present
    assert_select "a[href=?]", post_path(post)
  end
end
