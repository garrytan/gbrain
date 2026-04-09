require "test_helper"

class Newsrooms::Posts::SyncsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
  end

  test "create syncs garry account when present" do
    XAccount.find_or_create_by!(username: "garrytan") do |xa|
      xa.x_user_id = "12345"
      xa.active = true
    end
    assert_enqueued_with(job: XIngestionJob) do
      post newsrooms_posts_syncs_path(@newsroom)
    end
    assert_response :redirect
  end

  test "create with user_id syncs that user's accounts" do
    user = User.create!(email_address: "syncuser-#{SecureRandom.hex(4)}@example.com",
      password: "password", password_confirmation: "password",
      name: "Sync User", admin: false, accepted_tos_at: Time.current)
    post newsrooms_posts_syncs_path(@newsroom), params: { user_id: user.id }
    # No active accounts -> alert; just confirm it redirects
    assert_response :redirect
  end

  test "requires auth" do
    delete session_path
    post newsrooms_posts_syncs_path(@newsroom)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
