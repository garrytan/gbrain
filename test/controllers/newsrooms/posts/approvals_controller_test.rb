require "test_helper"

class Newsrooms::Posts::ApprovalsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    @newsroom = newsrooms(:garrys_list)
    @post = Post.create!(title: "Approval Test", status: "draft", visibility: "public", author: @admin, newsroom: @newsroom, display_date: Time.current, generation_status: "generated")
  end

  test "create approves (publishes) the post" do
    post newsrooms_post_approval_path(@newsroom, @post)
    assert_response :redirect
    assert_equal "published", @post.reload.status
    assert @post.approved_at.present?
  end

  test "create with publish_mode now publishes immediately" do
    post newsrooms_post_approval_path(@newsroom, @post), params: { publish_mode: "now" }
    assert_response :redirect
    assert_equal "published", @post.reload.status
    assert_in_delta Time.current, @post.published_at, 5.seconds
  end

  test "create with publish_mode schedule sets scheduled status and publish_at" do
    future_time = 1.week.from_now.beginning_of_hour
    post newsrooms_post_approval_path(@newsroom, @post), params: {
      publish_mode: "schedule",
      published_at: future_time.strftime("%Y-%m-%dT%H:%M")
    }
    assert_response :redirect
    @post.reload
    assert_equal "scheduled", @post.status
    assert_in_delta future_time, @post.publish_at, 1.minute
    assert_nil @post.published_at
  end

  test "destroy unapproves the post" do
    @post.update!(status: "published", published_at: Time.current, approved_at: Time.current)
    delete newsrooms_post_approval_path(@newsroom, @post)
    assert_response :redirect
    assert_equal "draft", @post.reload.status
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_approval_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
