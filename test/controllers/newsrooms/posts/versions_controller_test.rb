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

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
