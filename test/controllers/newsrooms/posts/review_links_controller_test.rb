require "test_helper"

class Newsrooms::Posts::ReviewLinksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Review Link Test", status: "draft", visibility: "public", author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "create generates a review link for a draft post" do
    post newsrooms_post_review_link_path(@newsroom, @post), as: :json
    assert_response :success
    json = JSON.parse(response.body)
    assert json["url"].present?
  end

  test "create rejects non-draft posts" do
    @post.update!(status: "published", published_at: Time.current)
    post newsrooms_post_review_link_path(@newsroom, @post), as: :json
    assert_response :unprocessable_entity
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_review_link_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
