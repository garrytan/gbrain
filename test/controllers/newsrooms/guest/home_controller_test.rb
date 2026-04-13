# frozen_string_literal: true

require "test_helper"

class Newsrooms::Guest::HomeControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:garry_tan)
  end

  test "unauthenticated user is redirected to sign in" do
    get newsrooms_home_path
    assert_redirected_to new_session_path
  end

  test "authenticated user sees their newsrooms" do
    sign_in_as @user
    get newsrooms_home_path
    assert_response :success
    assert_select "a[href='#{newsrooms_root_path(newsrooms(:garrys_list))}']"
    assert_select "a[href='#{newsrooms_root_path(newsrooms(:root_access))}']"
  end

  test "renders without newsroom-specific theme overrides" do
    sign_in_as @user
    get newsrooms_home_path
    assert_response :success
    assert_select "style" do |styles|
      theme_css = styles.map(&:text).join
      refute_match(/:root\s*\{[^}]*--admin-sidebar-bg/, theme_css, "Should not inject newsroom theme vars")
    end
  end
end
