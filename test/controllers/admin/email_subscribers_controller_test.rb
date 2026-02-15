require "test_helper"

class Admin::EmailSubscribersControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_email_subscribers_path
    assert_response :success
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_email_subscribers_path
    assert_redirected_to root_path
  end

  test "destroy removes subscriber" do
    sub = EmailSubscriber.create!(email: "deleteme@example.com")
    assert_difference "EmailSubscriber.count", -1 do
      delete admin_email_subscriber_path(sub)
    end
    assert_redirected_to admin_email_subscribers_path
  end

  test "export renders csv" do
    EmailSubscriber.create!(email: "export@example.com")
    get export_admin_email_subscribers_path(format: :csv)
    assert_response :success
  end
end
