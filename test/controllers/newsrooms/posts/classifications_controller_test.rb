require "test_helper"

class Newsrooms::Posts::ClassificationsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Classify Test", status: "draft", visibility: "public", author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "create enqueues classification job" do
    assert_enqueued_with(job: ClassifyPostJob) do
      post newsrooms_post_classification_path(@newsroom, @post)
    end
    assert_response :redirect
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_classification_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
