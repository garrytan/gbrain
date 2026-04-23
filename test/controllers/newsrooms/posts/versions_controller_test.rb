require "test_helper"

class Newsrooms::Posts::VersionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Versions Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      structured_content: { "body" => "v1 body" })
    @version = PostVersion.snapshot!(@post, trigger: "manual")
  end

  test "index lists versions" do
    get newsrooms_post_versions_path(@newsroom, @post)
    assert_response :success
  end

  test "index renders the writer chat panel (regression: set_post must run before set_conversation)" do
    get newsrooms_post_versions_path(@newsroom, @post)
    assert_response :success
    assert_match 'id="writer-chat-messages"', response.body, "Writer Chat panel did not render — @conversation is likely nil"
  end

  test "preview renders a single version" do
    get preview_newsrooms_post_version_path(@newsroom, @post, @version)
    assert_response :success
  end

  test "restore brings back the version content" do
    @post.update!(structured_content: { "body" => "v2 body" })
    post restore_newsrooms_post_version_path(@newsroom, @post, @version)
    assert_response :redirect
  end

  test "requires auth" do
    delete session_path
    get newsrooms_post_versions_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  # Multi-tenant isolation: a user who is a member of newsroom A must not be
  # able to read versions of a post that belongs to newsroom B, even by
  # smuggling B's post slug into A's URL.
  test "cannot access post from a different newsroom via current newsroom URL" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other Newsroom Post", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current,
      structured_content: { "body" => "secret" })
    sign_in_as(users(:regular_user)) # editor of garrys_list, NOT root_access

    get newsrooms_post_versions_path(@newsroom, other_post)
    assert_response :not_found
  end

  # Same attack via numeric ID. Newsroom URLs now emit IDs (Post#to_param when
  # Current.newsroom is set), so this is the primary cross-tenant attack path.
  test "cannot access post from a different newsroom via numeric ID URL" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other Newsroom Post", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current,
      structured_content: { "body" => "secret" })
    sign_in_as(users(:regular_user))

    get "/newsrooms/#{@newsroom.slug}/posts/#{other_post.id}/versions"
    assert_response :not_found
  end

  test "non-member cannot access versions in a newsroom they do not belong to" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other Newsroom Post", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current,
      structured_content: { "body" => "secret" })
    sign_in_as(users(:regular_user)) # editor of garrys_list, NOT root_access

    get newsrooms_post_versions_path(other_newsroom, other_post)
    assert_response :redirect
    assert_not_equal 200, response.status
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
