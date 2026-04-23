require "test_helper"

class Newsrooms::Posts::FactChecksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(
      title: "Fact Check Test",
      status: "draft",
      visibility: "public",
      author: @admin,
      newsroom: @newsroom,
      display_date: Time.current,
      structured_content: { "body" => "Some claim that needs checking." }
    )
  end

  test "create enqueues fact-check job and updates status" do
    assert_enqueued_with(job: FactCheckJob) do
      post newsrooms_post_fact_check_path(@newsroom, @post)
    end
    assert_equal "fact_checking", @post.reload.generation_status
  end

  test "create with empty body returns error" do
    @post.update!(structured_content: { "body" => "" })
    post newsrooms_post_fact_check_path(@newsroom, @post), as: :json
    assert_response :unprocessable_entity
    assert_match(/no body/, JSON.parse(response.body)["error"])
  end

  test "show renders fact_check view" do
    @post.update!(structured_content: { "body" => "x", "fact_check" => { "claims" => [] } })
    get newsrooms_post_fact_check_path(@newsroom, @post)
    assert_response :success
  end

  test "show renders the writer chat panel (regression: set_post must run before set_conversation)" do
    get newsrooms_post_fact_check_path(@newsroom, @post)
    assert_response :success
    assert_match 'id="writer-chat-messages"', response.body, "Writer Chat panel did not render — @conversation is likely nil"
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_fact_check_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
