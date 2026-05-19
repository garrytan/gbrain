require "test_helper"

class Newsrooms::Posts::PreviewsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Preview Test", status: "draft", visibility: "public", author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "show renders the preview" do
    get newsrooms_post_preview_path(@newsroom, @post)
    assert_response :success
  end

  test "show renders the writer chat panel (regression: set_post must run before set_conversation)" do
    get newsrooms_post_preview_path(@newsroom, @post)
    assert_response :success
    assert_match 'id="writer-chat-messages"', response.body, "Writer Chat panel did not render — @conversation is likely nil"
  end

  test "requires auth" do
    delete session_path
    get newsrooms_post_preview_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  # ─── View on Site uses outlet host, not the admin host ──────────
  # Regression: the link used `post_path` which resolves against the
  # current request host (garryslist.org). RA posts have to go to RA's
  # public host (root.ycombinator.com) so the gate + branding render.

  test "view on site link uses the post's outlet host" do
    ra_newsroom = newsrooms(:root_access)
    ra_post = Post.create!(
      title: "RA Preview", status: "draft", visibility: "public",
      author: @admin, newsroom: ra_newsroom, display_date: Time.current
    )

    get newsrooms_post_preview_path(ra_newsroom, ra_post)
    assert_response :success

    # View on Site builds an absolute URL on the outlet's host.
    assert_select %(a[href*="://#{ra_newsroom.outlet.host}/"]), text: /View on Site/
  end

  # ─── View on Site routes drafts through the review URL ──────────
  # Public /posts/:slug 404s for drafts by design. The button has to
  # point at the token-gated /review/:token path so editors can see
  # what readers will see, rendered on the outlet's host.

  test "view on site uses /review/:token URL when post is a draft" do
    assert @post.draft?, "fixture sanity"

    get newsrooms_post_preview_path(@newsroom, @post)
    assert_response :success
    assert_select %(a[href*="/review/"]), text: /View on Site/
  end

  test "view on site uses public /posts/:slug when post is published" do
    @post.update!(status: "published", published_at: Time.current)

    get newsrooms_post_preview_path(@newsroom, @post)
    assert_response :success
    assert_select %(a[href*="/posts/"]), text: /View on Site/
    assert_select %{a[href*="/review/"]:contains("View on Site")}, false,
      "must NOT use /review for published posts"
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
