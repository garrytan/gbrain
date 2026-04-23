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

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
