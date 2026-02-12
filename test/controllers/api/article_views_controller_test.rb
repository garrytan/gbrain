require "test_helper"

class Api::ArticleViewsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:regular_user)
    @post = posts(:published_post)
  end

  test "creates article view for authenticated user" do
    sign_in_as(@user)

    assert_difference "ArticleView.count", 1 do
      post api_article_views_path, params: { post_id: @post.id, duration: 60 },
        headers: { "Content-Type" => "application/json" }, as: :json
    end

    assert_response :created
    view = ArticleView.last
    assert_equal @user.id, view.user_id
    assert_equal @post.id, view.post_id
    assert_equal 60, view.duration_seconds
  end

  test "returns no_content for unauthenticated requests" do
    assert_no_difference "ArticleView.count" do
      post api_article_views_path, params: { post_id: @post.id, duration: 60 },
        headers: { "Content-Type" => "application/json" }, as: :json
    end

    assert_response :no_content
  end

  test "returns not_found for non-existent post" do
    sign_in_as(@user)

    assert_no_difference "ArticleView.count" do
      post api_article_views_path, params: { post_id: 999999, duration: 60 },
        headers: { "Content-Type" => "application/json" }, as: :json
    end

    assert_response :not_found
  end

  test "returns not_found for draft post" do
    sign_in_as(@user)
    draft = posts(:draft_post)

    assert_no_difference "ArticleView.count" do
      post api_article_views_path, params: { post_id: draft.id, duration: 60 },
        headers: { "Content-Type" => "application/json" }, as: :json
    end

    assert_response :not_found
  end

  test "clamps duration to 1800" do
    sign_in_as(@user)

    post api_article_views_path, params: { post_id: @post.id, duration: 5000 },
      headers: { "Content-Type" => "application/json" }, as: :json

    assert_response :created
    assert_equal 1800, ArticleView.last.duration_seconds
  end

  test "clamps negative duration to 0" do
    sign_in_as(@user)

    post api_article_views_path, params: { post_id: @post.id, duration: -10 },
      headers: { "Content-Type" => "application/json" }, as: :json

    assert_response :created
    assert_equal 0, ArticleView.last.duration_seconds
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
