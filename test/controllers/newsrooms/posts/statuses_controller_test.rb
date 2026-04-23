require "test_helper"

class Newsrooms::Posts::StatusesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Statuses Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      structured_content: { "body" => "body" })
  end

  test "show renders the editor shell with writer chat" do
    get newsrooms_post_status_path(@newsroom, @post)
    assert_response :success
    assert_match 'id="writer-chat-messages"', response.body,
      "Writer Chat panel did not render — @conversation is likely nil"
  end

  test "requires auth" do
    delete session_path
    get newsrooms_post_status_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  test "cannot access post from a different newsroom via slug URL" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current,
      structured_content: { "body" => "secret" })
    sign_in_as(users(:regular_user))

    get newsrooms_post_status_path(@newsroom, other_post)
    assert_response :not_found
  end

  test "cannot access post from a different newsroom via numeric ID URL" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current,
      structured_content: { "body" => "secret" })
    sign_in_as(users(:regular_user))

    get "/newsrooms/#{@newsroom.slug}/posts/#{other_post.id}/status"
    assert_response :not_found
  end

  test "non-member cannot access status in a newsroom they do not belong to" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current,
      structured_content: { "body" => "secret" })
    sign_in_as(users(:regular_user))

    get newsrooms_post_status_path(other_newsroom, other_post)
    assert_response :redirect
    assert_not_equal 200, response.status
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
