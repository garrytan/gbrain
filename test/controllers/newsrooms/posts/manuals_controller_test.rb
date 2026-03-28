require "test_helper"

class Newsrooms::Posts::ManualsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
  end

  # ─── New ─────────────────────────────────────────────────

  test "new renders form" do
    get new_newsrooms_posts_manual_path(@newsroom)
    assert_response :success
    assert_select "form"
    assert_select "input[name='post[title]']"
    # Body field uses form builder with "structured_content[body]" which becomes nested bracket syntax
    assert_match "Body (Markdown)", response.body
  end

  test "new requires authentication" do
    delete session_path
    get new_newsrooms_posts_manual_path(@newsroom)
    assert_redirected_to new_session_path
  end

  # ─── Create ──────────────────────────────────────────────

  test "create with valid params creates draft post" do
    assert_difference "Post.count", 1 do
      post newsrooms_posts_manual_path(@newsroom), params: {
        post: { title: "Test Post", subtitle: "A subtitle" }
      }
    end
    assert_redirected_to edit_newsrooms_post_path(@newsroom, Post.last)
    assert_equal "draft", Post.last.status
    assert_equal @newsroom, Post.last.newsroom
    assert_equal @admin, Post.last.author
  end

  test "create with invalid params re-renders form" do
    assert_no_difference "Post.count" do
      post newsrooms_posts_manual_path(@newsroom), params: {
        post: { title: "" }
      }
    end
    assert_response :unprocessable_entity
    assert_select "form"
  end

  test "create sets display_date and structured_content" do
    post newsrooms_posts_manual_path(@newsroom), params: {
      post: {
        title: "Test Post",
        display_date: "2024-03-15T10:30",
        structured_content: { tldr: "Test TLDR", body: "Test body" }
      }
    }
    assert_redirected_to edit_newsrooms_post_path(@newsroom, Post.last)
    assert_equal "Test TLDR", Post.last.tldr
    assert_equal "Test body", Post.last.body
  end

  test "create requires authentication" do
    delete session_path
    post newsrooms_posts_manual_path(@newsroom), params: { post: { title: "Test" } }
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
