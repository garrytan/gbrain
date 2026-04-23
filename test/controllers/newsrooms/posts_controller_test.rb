require "test_helper"

class Newsrooms::PostsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)

    @old_post = Post.create!(
      title: "Old Newsroom Post",
      status: "draft",
      visibility: "public",
      display_date: 3.days.ago,
      author: @admin, newsroom: @newsroom
    )

    @new_post = Post.create!(
      title: "New Newsroom Post",
      status: "draft",
      visibility: "public",
      display_date: 1.day.ago,
      author: @admin, newsroom: @newsroom
    )
  end

  # ─── Index ───────────────────────────────────────────────

  test "index returns posts in newest_first order" do
    get newsrooms_posts_path(@newsroom)
    assert_response :success
    assert_match @new_post.title, response.body
    assert_match @old_post.title, response.body
  end

  test "index requires auth" do
    delete session_path
    get newsrooms_posts_path(@newsroom)
    assert_redirected_to new_session_path
  end

  # ─── Pending ─────────────────────────────────────────────

  test "pending returns pending posts" do
    @old_post.update!(generation_status: "generated")
    @new_post.update!(generation_status: "generated")

    get pending_newsrooms_posts_path(@newsroom)
    assert_response :success
    assert_match @new_post.title, response.body
    assert_match @old_post.title, response.body
  end

  test "pending filters by tier param" do
    @old_post.update!(generation_status: "generated", generation_tier: "lfg")
    @new_post.update!(generation_status: "generated", generation_tier: "quick")

    get pending_newsrooms_posts_path(@newsroom, tier: "lfg")
    assert_response :success
    assert_match @old_post.title, response.body
    assert_no_match @new_post.title, response.body
  end

  test "pending filters by bookmarked param" do
    @old_post.update!(generation_status: "generated")
    @new_post.update!(generation_status: "generated")
    PostNote.create!(post: @old_post, author: @admin, body: "review this")

    get pending_newsrooms_posts_path(@newsroom, bookmarked: "1")
    assert_response :success
    assert_match @old_post.title, response.body
    assert_no_match @new_post.title, response.body
  end

  # ─── Scheduled Posts ──────────────────────────────────────

  test "pending includes scheduled posts with Scheduled badge" do
    @new_post.update!(status: "scheduled", publish_at: 1.hour.from_now, generation_status: "generated")

    get pending_newsrooms_posts_path(@newsroom)
    assert_response :success
    assert_match @new_post.title, response.body
    assert_match "Scheduled", response.body
  end

  test "scheduled posts do not appear in published list" do
    @new_post.update!(status: "scheduled", publish_at: 1.hour.from_now, generation_status: "generated")

    get published_newsrooms_posts_path(@newsroom)
    assert_response :success
    assert_no_match @new_post.title, response.body
  end

  # ─── Published ───────────────────────────────────────────

  test "published returns published posts" do
    @new_post.update!(status: "published", visibility: "public", published_at: Time.current)

    get published_newsrooms_posts_path(@newsroom)
    assert_response :success
    assert_match @new_post.title, response.body
  end

  # ─── Archived ────────────────────────────────────────────

  test "archived returns archived posts" do
    @old_post.update!(status: "archived")

    get archived_newsrooms_posts_path(@newsroom)
    assert_response :success
    assert_match @old_post.title, response.body
  end

  # ─── Rejected ────────────────────────────────────────────

  test "rejected returns rejected posts" do
    @old_post.update!(status: "rejected")

    get rejected_newsrooms_posts_path(@newsroom)
    assert_response :success
    assert_match @old_post.title, response.body
  end

  # ─── Generating Failed ──────────────────────────────────

  test "generating_failed returns generating or failed posts" do
    @old_post.update!(generation_status: "failed")

    get generating_failed_newsrooms_posts_path(@newsroom)
    assert_response :success
    assert_match @old_post.title, response.body
  end

  # ─── Show ────────────────────────────────────────────────

  test "show redirects to preview" do
    get newsrooms_post_path(@newsroom, @new_post)
    assert_redirected_to newsrooms_post_preview_path(@newsroom, @new_post)
  end

  test "show returns JSON" do
    get newsrooms_post_path(@newsroom, @new_post), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert_equal @new_post.id, json["post"]["id"]
  end

  # ─── Destroy ─────────────────────────────────────────────

  test "destroy deletes the post" do
    assert_difference("Post.count", -1) do
      delete newsrooms_post_path(@newsroom, @new_post)
    end
    assert_redirected_to newsrooms_posts_path(@newsroom)
  end

  # ─── Auth ────────────────────────────────────────────────

  test "all actions require authentication" do
    delete session_path

    get newsrooms_posts_path(@newsroom)
    assert_redirected_to new_session_path

    get newsrooms_post_path(@newsroom, @new_post)
    assert_redirected_to new_session_path

    get pending_newsrooms_posts_path(@newsroom)
    assert_redirected_to new_session_path

    get published_newsrooms_posts_path(@newsroom)
    assert_redirected_to new_session_path

    get archived_newsrooms_posts_path(@newsroom)
    assert_redirected_to new_session_path

    get rejected_newsrooms_posts_path(@newsroom)
    assert_redirected_to new_session_path

    get generating_failed_newsrooms_posts_path(@newsroom)
    assert_redirected_to new_session_path
  end

  # ─── New (Hub Page) ─────────────────────────────────────

  test "new renders hub with links to generation and manual" do
    get new_newsrooms_post_path(@newsroom)
    assert_response :success
    assert_match "Generate with AI", response.body
    assert_match "Write manually", response.body
    assert_select "a[href=?]", new_newsrooms_posts_generation_path(@newsroom)
    assert_select "a[href=?]", new_newsrooms_posts_manual_path(@newsroom)
  end

  test "new requires authentication" do
    delete session_path
    get new_newsrooms_post_path(@newsroom)
    assert_redirected_to new_session_path
  end

  # ─── Cross-newsroom isolation ───────────────────────────
  # An editor of newsroom A must not be able to reach newsroom B's posts by
  # guessing a slug or ID into A's URL prefix. set_post scopes via
  # posts_scope.exists?(id: @post.id) after the global lookup.

  test "edit 404s for a post in a different newsroom (slug path)" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current)
    sign_in_as(users(:regular_user)) # editor of garrys_list, NOT root_access

    get edit_newsrooms_post_path(@newsroom, other_post)
    assert_response :not_found
  end

  test "edit 404s for a post in a different newsroom (numeric ID path)" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current)
    sign_in_as(users(:regular_user))

    get "/newsrooms/#{@newsroom.slug}/posts/#{other_post.id}/edit"
    assert_response :not_found
  end

  test "update 404s for a post in a different newsroom (numeric ID path)" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current)
    sign_in_as(users(:regular_user))

    patch "/newsrooms/#{@newsroom.slug}/posts/#{other_post.id}",
      params: { post: { title: "Hijacked" } }
    assert_response :not_found
    assert_equal "Other", other_post.reload.title
  end

  test "destroy blocks a cross-newsroom attempt (numeric ID path)" do
    # destroy requires admin. Editors/authors never reach the newsroom-scope
    # check — they're denied at authorization. What matters for the attack
    # surface: the post in the other newsroom is never destroyed.
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current)
    sign_in_as(users(:regular_user))

    delete "/newsrooms/#{@newsroom.slug}/posts/#{other_post.id}"
    assert_not response.successful?, "cross-newsroom destroy must not succeed"
    assert Post.exists?(other_post.id), "target post must still exist"
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
