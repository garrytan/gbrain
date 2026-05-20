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

  # ─── Placeholder posts auto-launch the editor ──────────────────
  # A freshly-created "Untitled" stub with no body has nothing to preview.
  # Loading its newsroom URL redirects to /edit so the author lands in
  # the right place — covers the fresh-create flow AND bookmarks-to-empty.

  test "show redirects to edit when post is a placeholder (Untitled + empty body)" do
    stub = Post.create!(
      title: "Untitled", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      generation_status: "manual"
    )
    assert stub.placeholder?, "fixture sanity"

    get newsrooms_post_preview_path(@newsroom, stub)
    assert_redirected_to edit_newsrooms_post_path(@newsroom, stub)
  end

  test "show renders normally once the author has set a real title" do
    titled = Post.create!(
      title: "My Real Post", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      generation_status: "manual"
    )
    refute titled.placeholder?

    get newsrooms_post_preview_path(@newsroom, titled)
    assert_response :success
  end

  test "show renders normally once body is set, even if title is still Untitled" do
    bodied = Post.create!(
      title: "Untitled", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      generation_status: "manual",
      structured_content: { "body" => "Some content the author wrote." }
    )
    refute bodied.placeholder?

    get newsrooms_post_preview_path(@newsroom, bodied)
    assert_response :success
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
