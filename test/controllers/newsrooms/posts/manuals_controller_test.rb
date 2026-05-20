require "test_helper"

class Newsrooms::Posts::ManualsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
  end

  # ─── Create ──────────────────────────────────────────────
  # No /new form anymore — clicking "Write manually" POSTs straight here,
  # which creates an "Untitled" draft and bounces to the editor where the
  # author fills in title / TLDR / body under the Content tab.

  test "create with no params creates an Untitled draft and redirects to preview" do
    # The preview controller's `placeholder?` redirect then bounces the
    # author into the editor — but the create action's job ends at the
    # canonical post URL. Tested separately in PreviewsControllerTest.
    assert_difference "Post.count", 1 do
      post newsrooms_posts_manual_path(@newsroom)
    end

    new_post = Post.last
    assert_redirected_to newsrooms_post_preview_path(@newsroom, new_post)
    assert_equal "Untitled", new_post.title
    assert new_post.placeholder?, "fresh stub should be a placeholder"
    assert_equal "draft", new_post.status
    assert_equal "manual", new_post.generation_status
    assert_equal @newsroom, new_post.newsroom
    assert_equal @admin, new_post.author
  end

  test "create attaches current_user as the first byline author" do
    post newsrooms_posts_manual_path(@newsroom)
    new_post = Post.last
    assert_equal [@admin.id], new_post.post_authors.order(:position).pluck(:user_id)
  end

  test "create requires authentication" do
    delete session_path
    post newsrooms_posts_manual_path(@newsroom)
    assert_redirected_to new_session_path
  end

  test "create ignores any submitted params — the editor handles content entry" do
    # Even if a stale form somehow POSTs with attributes, we don't honor them
    # here — the new flow creates a known-shape stub and editing happens on
    # the Content tab.
    assert_difference "Post.count", 1 do
      post newsrooms_posts_manual_path(@newsroom),
        params: { post: { title: "Ignored", subtitle: "Ignored too" } }
    end
    assert_equal "Untitled", Post.last.title
    assert_nil Post.last.subtitle
  end

  test "GET /new is gone — no upfront form anymore" do
    # Path helper itself doesn't exist (route narrowed to only: [:create]).
    refute Rails.application.routes.url_helpers.respond_to?(:new_newsrooms_posts_manual_path),
      "Expected new_newsrooms_posts_manual_path to be removed when :new came off the route"
    # And a direct GET 404s rather than rendering anything.
    get "/newsrooms/#{@newsroom.slug}/posts/manual/new"
    assert_response :not_found
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
