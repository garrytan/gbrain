# frozen_string_literal: true

require "test_helper"

class Desk::DashboardControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:garry_tan)
    sign_in_as @admin
  end

  test "show renders the dashboard" do
    get newsroom_root_path(@newsroom)
    assert_response :success
    assert_select "h1", /#{@newsroom.name}/
  end

  test "show displays post counts" do
    get newsroom_root_path(@newsroom)
    assert_response :success
    assert_select "a[href='#{pending_newsroom_posts_path(@newsroom)}']"
    assert_select "a[href='#{published_newsroom_posts_path(@newsroom)}']"
  end

  test "requires authentication" do
    sign_out
    get newsroom_root_path(@newsroom)
    assert_response :redirect
  end
end
