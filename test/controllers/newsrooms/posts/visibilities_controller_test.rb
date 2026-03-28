require "test_helper"

class Newsrooms::Posts::VisibilitiesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Visibility Test", status: "published", visibility: "public", author: @admin, newsroom: @newsroom, display_date: Time.current, published_at: Time.current)
  end

  test "update hides the post" do
    patch newsrooms_post_visibility_path(@newsroom, @post), params: { visible: "false" }
    assert_response :redirect
    assert_equal "hidden", @post.reload.status
  end

  test "update unhides the post" do
    @post.hide!
    patch newsrooms_post_visibility_path(@newsroom, @post), params: { visible: "true" }
    assert_response :redirect
    assert_equal "published", @post.reload.status
  end

  test "requires auth" do
    delete session_path
    patch newsrooms_post_visibility_path(@newsroom, @post), params: { visible: "false" }
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
