require "test_helper"

class Admin::DashboardFunnelTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    FunnelSnapshot.delete_all
  end

  # ─── Rendering ─────────────────────────────────────────────

  test "renders funnel section on dashboard" do
    FunnelSnapshot.create!(date: Date.current, visitors: 1000, signups: 100, applications: 50)
    get admin_root_path
    assert_response :success
    assert_select "h2", "Onboarding Funnel"
  end

  test "shows visitor, signup, and application counts" do
    FunnelSnapshot.create!(date: 1.day.ago, visitors: 5000, signups: 200, applications: 80)
    FunnelSnapshot.create!(date: Date.current, visitors: 432, signups: 30, applications: 12)
    get admin_root_path
    assert_response :success
    assert_select ".stat-value", text: /5,432/
    assert_select ".stat-value", text: /230/
    assert_select ".stat-value", text: /92/
  end

  test "shows N/A when visitors nil" do
    FunnelSnapshot.create!(date: Date.current, visitors: nil, signups: 10, applications: 5)
    get admin_root_path
    assert_response :success
    assert_select ".stat-value", text: /N\/A/
  end

  test "shows N/A when no snapshots exist" do
    get admin_root_path
    assert_response :success
    assert_select ".stat-value", text: /N\/A/
  end

  # ─── Day range tabs ────────────────────────────────────────

  test "defaults to 30 day period" do
    get admin_root_path
    assert_response :success
    assert_select "a.btn-tab-active", "30 days"
  end

  test "respects days param" do
    get admin_root_path(days: 7)
    assert_response :success
    assert_select "a.btn-tab-active", "7 days"
  end

  test "invalid days param defaults to 30" do
    get admin_root_path(days: 999)
    assert_response :success
    assert_select "a.btn-tab-active", "30 days"
  end

  test "only sums snapshots within selected range" do
    FunnelSnapshot.create!(date: 10.days.ago, visitors: 999, signups: 99, applications: 9)
    FunnelSnapshot.create!(date: 3.days.ago, visitors: 100, signups: 10, applications: 5)

    get admin_root_path(days: 7)
    assert_response :success

    funnel_values = css_select(".stat-value").map(&:text).map(&:strip)[-3..]
    assert_equal "100", funnel_values[0]
    assert_equal "10", funnel_values[1]
    assert_equal "5", funnel_values[2]
  end

  # ─── Conversion rates ─────────────────────────────────────

  test "renders visitor-to-signup conversion rate as percentage" do
    FunnelSnapshot.create!(date: Date.current, visitors: 1000, signups: 50, applications: 10)
    get admin_root_path
    assert_response :success
    assert_match(/5\.0%/, response.body)
  end

  test "shows dash for conversion rates when visitors nil" do
    FunnelSnapshot.create!(date: Date.current, visitors: nil, signups: 0, applications: 0)
    get admin_root_path
    assert_response :success
    assert_equal 2, response.body.scan("&mdash;").size, "Both conversion rates should show mdash"
  end

  # ─── Auth ──────────────────────────────────────────────────

  test "non-admin cannot access dashboard" do
    sign_out
    regular = users(:regular_user)
    sign_in_as(regular)

    get admin_root_path
    assert_response :redirect
  end

  test "unauthenticated user cannot access dashboard" do
    sign_out
    get admin_root_path
    assert_response :redirect
  end
end
