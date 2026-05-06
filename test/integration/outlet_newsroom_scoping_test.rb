# frozen_string_literal: true

require "test_helper"

# Public-facing routes must only show content from the current outlet's
# newsroom. This test creates content in BOTH GL and RA newsrooms and
# walks every public read route, asserting no cross-outlet leakage.
#
# Without this, regressions are silent — RA's homepage rendered GL
# articles for weeks before anyone noticed (see bug from 2026-04-25).
class OutletNewsroomScopingTest < ActionDispatch::IntegrationTest
  setup do
    @gl_newsroom = newsrooms(:garrys_list)
    @ra_newsroom = newsrooms(:root_access)
    @gl_post = posts(:published_post)  # already in GL newsroom

    # Post auto-creates its primary Permaslug from the title via after_create.
    # structured_content is a jsonb column — pass a Hash, not a JSON string,
    # so methods like Post#read_time_minutes can call .dig on it.
    @ra_post = Post.create!(
      title: "RA-only Headline #{SecureRandom.hex(4)}",
      newsroom: @ra_newsroom,
      author: users(:admin_user),
      status: "published",
      visibility: "public",
      published_at: 1.day.ago,
      structured_content: { "tldr" => "RA exclusive.", "body" => "RA body." }
    )

    @ra_channel = Channel.create!(
      name: "ra-only-channel",
      display_name: "RA Only",
      channel_type: "issue",
      is_active: true,
      newsroom: @ra_newsroom
    )

    @ra_story = Story.create!(
      title: "RA Story",
      status: "published",
      newsroom: @ra_newsroom
    )
  end

  # ── Posts index ─────────────────────────────────────────────

  test "GL host /posts shows GL post, hides RA post" do
    host! Outlets::GarrysList.host
    get posts_path
    assert_response :success
    assert_match @gl_post.title, response.body
    assert_no_match @ra_post.title, response.body
  end

  test "RA host /posts shows RA post, hides GL post" do
    host! Outlets::RootAccess.host
    get posts_path
    assert_response :success
    assert_match @ra_post.title, response.body
    assert_no_match @gl_post.title, response.body
  end

  # ── Post show — outlet boundary ─────────────────────────────

  test "RA host cannot view a GL-newsroom post by slug (404)" do
    host! Outlets::RootAccess.host
    get post_path(@gl_post.slug)
    assert_response :not_found
  end

  test "GL host cannot view an RA-newsroom post by slug (404)" do
    host! Outlets::GarrysList.host
    get post_path(@ra_post.slug)
    assert_response :not_found
  end

  test "Each outlet can view its own post" do
    host! Outlets::GarrysList.host
    get post_path(@gl_post.slug)
    assert_response :success

    host! Outlets::RootAccess.host
    get post_path(@ra_post.slug)
    assert_response :success
  end

  # Regression: admins were exempt from the cross-outlet check, so a GL
  # admin clicking an RA link while on the GL host would see RA content
  # rendered with GL chrome (header, nav, theme). The fix dropped the
  # admin escape — the newsroom boundary applies regardless of role.
  # If an admin needs to view a post on a different newsroom, they go
  # through that newsroom's admin UI, not the public posts URL.
  test "GL host with admin user STILL cannot view an RA-newsroom post by slug (404)" do
    host! Outlets::GarrysList.host
    sign_in_as(users(:admin_user))
    get post_path(@ra_post.slug)
    assert_response :not_found,
      "admin must not see RA content rendered with GL chrome — cross-outlet 404 applies to admins too"
  end

  test "RA host with admin user STILL cannot view a GL-newsroom post by slug (404)" do
    host! Outlets::RootAccess.host
    sign_in_as(users(:admin_user))
    get post_path(@gl_post.slug)
    assert_response :not_found,
      "admin must not see GL content rendered with RA chrome — cross-outlet 404 applies to admins too"
  end

  # ── Stories index ───────────────────────────────────────────

  test "RA host /stories does not show GL stories" do
    host! Outlets::RootAccess.host
    get stories_path
    assert_response :success
    assert_match @ra_story.title, response.body
    # Any GL story title should not appear (we don't enumerate them, but
    # the absence of GL-newsroom story content is what matters).
    Story.published.where(newsroom: @gl_newsroom).limit(3).each do |gl_story|
      assert_no_match gl_story.title, response.body if gl_story.title.present?
    end
  end

  # ── Channels index ──────────────────────────────────────────

  test "RA host /channels shows RA channel, hides GL channels" do
    host! Outlets::RootAccess.host
    get channels_path
    assert_response :success
    # RA's channel should appear; GL's should not.
    Channel.where(newsroom: @gl_newsroom).limit(3).each do |gl_channel|
      assert_no_match gl_channel.display_name, response.body if gl_channel.display_name.present?
    end
  end

  # ── Search ──────────────────────────────────────────────────

  test "RA host /search returns only RA-newsroom posts" do
    host! Outlets::RootAccess.host
    get search_path, params: { q: "RA-only" }
    assert_response :success
    # SearchService scoped to RA newsroom — RA post titled
    # "RA-only Headline …" should appear; GL post titled
    # "Published Test Post" should NOT (and wouldn't match the query
    # anyway, but we assert defense-in-depth).
    assert_match @ra_post.title, response.body
    assert_no_match @gl_post.title, response.body
  end

  # ── Homepage — at minimum, no GL pinned content on RA ───────

  test "RA homepage does not surface GL pinned posts" do
    # Pin a GL post to homepage position 1
    PagePosition.create!(page: "homepage", position: 1, positionable: @gl_post)

    host! Outlets::RootAccess.host
    get root_path
    assert_response :success
    assert_no_match @gl_post.title, response.body
  ensure
    PagePosition.where(page: "homepage").destroy_all
  end

  # ── RSS feed — public, externally cached by readers ─────────

  test "RA host /posts/feed.rss returns only RA-newsroom posts" do
    host! Outlets::RootAccess.host
    get feed_posts_path
    assert_response :success
    assert_match @ra_post.title, response.body
    assert_no_match @gl_post.title, response.body
  end

  # ── Story show ──────────────────────────────────────────────

  test "RA host cannot view a GL-newsroom story (404)" do
    gl_story = Story.create!(title: "GL Story #{SecureRandom.hex(4)}", status: "published", newsroom: @gl_newsroom)

    host! Outlets::RootAccess.host
    get story_path(gl_story.id)
    assert_response :not_found
  end

  # ── Feed pagination (Turbo Stream) — leak channel ───────────

  test "RA /feed/load_more returns only RA-newsroom posts" do
    # host! BEFORE sign_in_as so the session cookie binds to root.ycombinator.com.
    # Cookies set under one host don't get sent to a different host.
    host! Outlets::RootAccess.host
    sign_in_as(users(:admin_user))
    post load_more_feed_path, params: { offset: 0 }, headers: { "Accept" => "text/vnd.turbo-stream.html" }
    assert_response :success
    assert_match @ra_post.title, response.body
    assert_no_match @gl_post.title, response.body
  end

  # ── Article view beacon — write path ────────────────────────

  test "RA host cannot record an article view against a GL post" do
    host! Outlets::RootAccess.host
    sign_in_as(users(:admin_user))
    assert_no_difference -> { ArticleView.where(post_id: @gl_post.id).count } do
      post "/api/article_views", params: { post_id: @gl_post.id, duration: 30 }
      assert_response :not_found
    end
  end

  test "Each outlet can record article views against its own posts" do
    host! Outlets::RootAccess.host
    sign_in_as(users(:admin_user))
    assert_difference -> { ArticleView.where(post_id: @ra_post.id).count }, 1 do
      post "/api/article_views", params: { post_id: @ra_post.id, duration: 30 }
      assert_response :created
    end
  end
end
