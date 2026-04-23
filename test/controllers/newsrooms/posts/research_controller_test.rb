require "test_helper"

class Newsrooms::Posts::ResearchControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Research Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "show renders empty state when no briefing" do
    get newsrooms_post_research_path(@newsroom, @post)
    assert_response :success
    assert_match(/No research briefing yet/i, response.body)
  end

  test "show renders the writer chat panel (regression: set_post must run before set_conversation)" do
    get newsrooms_post_research_path(@newsroom, @post)
    assert_response :success
    assert_match 'id="writer-chat-messages"', response.body, "Writer Chat panel did not render — @conversation is likely nil"
  end

  test "show renders briefing when present" do
    @post.update!(research_briefing: {
      "topic_summary" => "A test topic summary",
      "sections" => [],
    })
    get newsrooms_post_research_path(@newsroom, @post)
    assert_response :success
    assert_match(/A test topic summary/, response.body)
  end

  test "requires auth" do
    delete session_path
    get newsrooms_post_research_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  test "cannot access post from a different newsroom via current newsroom URL" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current)
    sign_in_as(users(:regular_user))

    get newsrooms_post_research_path(@newsroom, other_post)
    assert_response :not_found
  end

  test "non-member cannot access research in a newsroom they do not belong to" do
    delete session_path
    other_newsroom = newsrooms(:root_access)
    other_post = Post.create!(title: "Other", status: "draft", visibility: "public",
      author: users(:admin_user), newsroom: other_newsroom, display_date: Time.current)
    sign_in_as(users(:regular_user))

    get newsrooms_post_research_path(other_newsroom, other_post)
    assert_response :redirect
    assert_not_equal 200, response.status
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
