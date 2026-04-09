require "test_helper"

class Newsrooms::Posts::RevisionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Revision Test", status: "draft", visibility: "public", author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "update saves the revision instructions" do
    patch newsrooms_post_revision_path(@newsroom, @post), params: { user_prompt: "Make it shorter" }
    assert_response :redirect
    assert_equal "Make it shorter", @post.reload.user_prompt
  end

  test "requires auth" do
    delete session_path
    patch newsrooms_post_revision_path(@newsroom, @post), params: { user_prompt: "test" }
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
