# frozen_string_literal: true

require "test_helper"

# Verify Pagy pagination renders correctly across all paginated views.
# Catches method name mismatches (e.g., @pagy.pages vs @pagy.last),
# missing CSS classes, and broken series_nav rendering.
class PaginationTest < ActionDispatch::IntegrationTest
  include SessionTestHelper

  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ─── Admin views ────────────────────────────────────────────────

  test "admin/users index renders with pagination" do
    get admin_users_path
    assert_response :success
    assert_no_match(/\.pages/, response.body, "should not reference .pages (Pagy v43 uses .last)")
  end

  test "admin/users index accepts page param" do
    get admin_users_path(page: 1)
    assert_response :success
  end

  test "admin/memberships index renders with pagination" do
    get admin_memberships_path
    assert_response :success
  end

  test "admin/posts index renders with pagination" do
    get admin_posts_path
    assert_response :success
  end

  test "admin/posts published renders with pagination" do
    get published_admin_posts_path
    assert_response :success
  end

  test "admin/x_posts index renders with pagination" do
    get admin_x_posts_path
    assert_response :success
  end

  test "admin/content_sources index renders with pagination" do
    get admin_content_sources_path
    assert_response :success
  end

  test "admin/content_bundles index renders with pagination" do
    get admin_content_bundles_path
    assert_response :success
  end

  test "admin/processing_runs index renders with pagination" do
    get admin_processing_runs_path
    assert_response :success
  end

  # ─── Public views ───────────────────────────────────────────────

  test "posts index renders with pagination" do
    sign_out
    get posts_path
    assert_response :success
  end

  test "posts drafts renders with pagination for admin" do
    get drafts_posts_path
    assert_response :success
  end

  # ─── Pagination nav rendering ───────────────────────────────────

  test "series_nav renders as HTML nav element when multiple pages exist" do
    # Create enough posts to trigger pagination (limit is 10 for public feed)
    12.times do |i|
      Post.create!(
        title: "Pagination Test Post #{i}",
        status: "published",
        visibility: "public",
        display_date: i.hours.ago,
        author: @admin
      )
    end

    sign_out
    get posts_path
    assert_response :success
    assert_select "nav.series-nav", minimum: 1
    assert_select "nav.series-nav a[aria-current='page']", text: "1"
  end

  test "series_nav not rendered when only one page" do
    # With few fixture posts and limit of 10, should be single page
    sign_out
    get posts_path
    assert_response :success
    assert_select "nav.series-nav", count: 0
  end

  test "page 2 renders correctly" do
    12.times do |i|
      Post.create!(
        title: "Page2 Test Post #{i}",
        status: "published",
        visibility: "public",
        display_date: i.hours.ago,
        author: @admin
      )
    end

    sign_out
    get posts_path(page: 2)
    assert_response :success
    assert_select "nav.series-nav a[aria-current='page']", text: "2"
  end
end
