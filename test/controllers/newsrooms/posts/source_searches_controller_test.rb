require "test_helper"

class Newsrooms::Posts::SourceSearchesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Source Search Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "create enqueues PostSourceSearchJob" do
    assert_enqueued_with(job: PostSourceSearchJob) do
      post newsrooms_post_source_searches_path(@newsroom, @post), params: { query: "housing" }
    end
    assert_response :success
    body = JSON.parse(response.body)
    assert body["search_id"].present?
    assert_equal "searching", body["status"]
  end

  test "show returns not_found when no cached result" do
    get newsrooms_post_source_search_path(@newsroom, @post, id: "missing-id")
    assert_response :success
    assert_equal "not_found", JSON.parse(response.body)["status"]
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_source_searches_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
