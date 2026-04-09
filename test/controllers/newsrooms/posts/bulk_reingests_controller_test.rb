require "test_helper"

class Newsrooms::Posts::BulkReingestsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
  end

  test "create redirects with notice" do
    post newsrooms_posts_bulk_reingest_path(@newsroom)
    assert_redirected_to generating_failed_newsrooms_posts_path
    assert_match(/Queued/, flash[:notice])
  end

  test "requires auth" do
    delete session_path
    post newsrooms_posts_bulk_reingest_path(@newsroom)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
