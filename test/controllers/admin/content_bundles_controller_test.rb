require "test_helper"

class Admin::ContentBundlesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  test "index lists content bundles" do
    get admin_content_bundles_path
    assert_response :success
    assert_select "h1", /Content Bundles/
  end

  test "index with type filter" do
    get admin_content_bundles_path(type: "thread")
    assert_response :success
  end

  test "index with worthy filter" do
    get admin_content_bundles_path(worthy: "true")
    assert_response :success
  end

  test "show displays bundle details" do
    bundle = content_bundles(:thread_bundle)
    get admin_content_bundle_path(bundle)
    assert_response :success
    assert_select "h1", /Bundle ##{bundle.id}/
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
