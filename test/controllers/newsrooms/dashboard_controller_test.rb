# frozen_string_literal: true

require "test_helper"

class Newsrooms::DashboardControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:garry_tan)
    sign_in_as @admin
  end

  test "show renders the dashboard" do
    get newsrooms_root_path(@newsroom)
    assert_response :success
    assert_select "h1", /#{@newsroom.name}/
  end

  test "show displays post counts" do
    get newsrooms_root_path(@newsroom)
    assert_response :success
    assert_select "a[href='#{pending_newsrooms_posts_path(@newsroom)}']"
    assert_select "a[href='#{published_newsrooms_posts_path(@newsroom)}']"
  end

  test "requires authentication" do
    sign_out
    get newsrooms_root_path(@newsroom)
    assert_response :redirect
  end

  test "renders theme CSS for the newsroom" do
    get newsrooms_root_path(@newsroom)
    assert_response :success
    assert_select "style", /--admin-sidebar-bg/

    ra = newsrooms(:root_access)
    get newsrooms_root_path(ra)
    assert_response :success
    assert_select "style", /--admin-sidebar-bg:\s*#0a0a0a/
  end
end
