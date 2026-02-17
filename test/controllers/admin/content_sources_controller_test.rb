require "test_helper"

class Admin::ContentSourcesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_content_sources_path
    assert_response :success
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_content_sources_path
    assert_redirected_to root_path
  end

  test "index filters by type" do
    get admin_content_sources_path, params: { type: "tweet" }
    assert_response :success
  end

  test "show renders successfully" do
    source = ContentSource.first
    skip "No content source fixtures" unless source
    get admin_content_source_path(source)
    assert_response :success
  end

  test "destroy removes content source" do
    source = ContentSource.first
    skip "No content source fixtures" unless source
    assert_difference "ContentSource.count", -1 do
      delete admin_content_source_path(source)
    end
    assert_redirected_to admin_content_sources_path
  end
end
