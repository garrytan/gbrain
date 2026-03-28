require "test_helper"

class Newsrooms::Posts::RejectionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Rejection Test", status: "draft", visibility: "public", author: @admin, newsroom: @newsroom, display_date: Time.current, generation_status: "generated")
  end

  test "create rejects the post" do
    post newsrooms_post_rejection_path(@newsroom, @post)
    assert_response :redirect
    assert_equal "rejected", @post.reload.status
  end

  test "destroy unrejects the post" do
    @post.reject!
    delete newsrooms_post_rejection_path(@newsroom, @post)
    assert_response :redirect
    assert_equal "draft", @post.reload.status
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_rejection_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
