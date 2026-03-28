require "test_helper"

class Newsrooms::Posts::PinsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Pin Test", status: "published", visibility: "public", author: @admin, newsroom: @newsroom, display_date: Time.current, published_at: Time.current)
  end

  test "create pins the post" do
    post newsrooms_post_pin_path(@newsroom, @post), params: { position: 1 }
    assert_response :redirect
    assert @post.reload.pinned?
  end

  test "destroy unpins the post" do
    @post.pin_to_position!(1)
    delete newsrooms_post_pin_path(@newsroom, @post)
    assert_response :redirect
    refute @post.reload.pinned?
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_pin_path(@newsroom, @post), params: { position: 1 }
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
