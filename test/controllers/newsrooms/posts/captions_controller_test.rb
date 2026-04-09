require "test_helper"

class Newsrooms::Posts::CaptionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Caption Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "show returns pending when cache is empty" do
    get newsrooms_post_caption_path(@newsroom, @post, id: "missing-key")
    assert_response :success
    assert_equal "pending", JSON.parse(response.body)["status"]
  end

  test "show returns cached payload when present" do
    Rails.cache.stub :read, { "caption" => "hello" } do
      get newsrooms_post_caption_path(@newsroom, @post, "cap-key-1")
    end
    assert_response :success
    assert_equal "hello", JSON.parse(response.body)["caption"]
  end

  test "requires auth" do
    delete session_path
    get newsrooms_post_caption_path(@newsroom, @post, id: "k")
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
