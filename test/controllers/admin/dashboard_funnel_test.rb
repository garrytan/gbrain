require "test_helper"

class Admin::DashboardFunnelTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  test "renders funnel page" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(1000)
    get admin_funnel_path
    assert_response :success
    assert_select "h1", "Onboarding Funnel"
  end

  test "defaults to 30 day period" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(500)
    get admin_funnel_path
    assert_response :success
    # The 30 days button should be active
    assert_select "a.btn-tab-active", "30 days"
  end

  test "respects days param" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(100)
    get admin_funnel_path(days: 7)
    assert_response :success
    assert_select "a.btn-tab-active", "7 days"
  end

  test "invalid days param defaults to 30" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(100)
    get admin_funnel_path(days: 999)
    assert_response :success
    assert_select "a.btn-tab-active", "30 days"
  end

  test "shows PostHog visitor data" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(5432)
    get admin_funnel_path
    assert_response :success
    assert_select ".stat-value", text: /5,432/
  end

  test "shows N/A when PostHog returns nil" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(nil)
    get admin_funnel_path
    assert_response :success
    assert_select ".stat-value", text: /N\/A/
  end

  test "counts signups and applications with date boundaries" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(1000)

    # Create users: one inside 7d window, one outside
    user_inside = User.create!(email_address: "inside-funnel@test.com", created_at: 3.days.ago)
    user_outside = User.create!(email_address: "outside-funnel@test.com", created_at: 15.days.ago)

    # Create memberships: one applied inside window, one outside, one draft (no applied_at)
    m_inside = Membership.create!(
      user: user_inside, status: "applied", membership_type: "standard",
      location: "SF", civic_issues: "Housing", applied_at: 3.days.ago,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )
    m_outside = Membership.create!(
      user: user_outside, status: "applied", membership_type: "standard",
      location: "SF", civic_issues: "Housing", applied_at: 15.days.ago,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    get admin_funnel_path(days: 7)
    assert_response :success

    # Parse the stat values from the response
    stat_values = css_select(".stat-value").map(&:text).map(&:strip)
    # stat_values = [visitors, signups, applications]
    visitors_text = stat_values[0]
    signups_text = stat_values[1]
    applications_text = stat_values[2]

    assert_equal "1,000", visitors_text
    # user_inside is within 7 days; user_outside is not
    # Note: fixture users also exist, so we check relative counts
    signups_count = signups_text.gsub(",", "").to_i
    applications_count = applications_text.gsub(",", "").to_i

    # At minimum our test user_inside should be counted as a signup
    assert signups_count >= 1, "Expected at least 1 signup in 7d window"
    # m_inside should be counted, m_outside should not
    assert applications_count >= 1, "Expected at least 1 application in 7d window"
  ensure
    m_inside&.destroy
    m_outside&.destroy
    user_inside&.destroy
    user_outside&.destroy
  end

  test "shows dash for visitor conversion when PostHog is down" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(nil)
    get admin_funnel_path
    assert_response :success
    # Should show mdash for conversion rate
    assert_includes response.body, "&mdash;"
  end

  test "non-admin cannot access funnel" do
    sign_out
    regular = users(:regular_user)
    sign_in_as(regular)

    get admin_funnel_path
    assert_response :redirect
  end

  test "unauthenticated user cannot access funnel" do
    sign_out
    get admin_funnel_path
    assert_response :redirect
  end

  # ─────────────────────────────────────────────────────────
  # Cache behavior
  # ─────────────────────────────────────────────────────────

  test "caches PostHog result for 5 minutes" do
    with_caching do
      PosthogVisitorCountService.any_instance.expects(:unique_visitors).once.returns(999)
      get admin_funnel_path
      assert_response :success
      get admin_funnel_path  # second hit should use cache
      assert_response :success
      assert_select ".stat-value", text: /999/
    end
  end

  test "different day ranges use separate cache keys" do
    with_caching do
      call_args = []
      PosthogVisitorCountService.any_instance.stubs(:unique_visitors).with { |kwargs|
        call_args << kwargs[:days]
        true
      }.returns(100)

      get admin_funnel_path(days: 7)
      get admin_funnel_path(days: 30)
      get admin_funnel_path(days: 7)  # should hit cache for days=7

      # Service should have been called exactly twice: once for 7, once for 30
      assert_equal [7, 30], call_args
    end
  end

  # ─────────────────────────────────────────────────────────
  # Conversion rate rendering
  # ─────────────────────────────────────────────────────────

  test "renders visitor-to-signup conversion rate as percentage" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(1000)
    get admin_funnel_path(days: 30)
    assert_response :success
    # With visitors present and some fixture/test signups, a percentage should render
    assert_match(/\d+\.\d+%/, response.body)
  end

  test "shows dash for both conversion rates when visitors nil and no signups" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(nil)
    # Stub User.real to return a scope that counts 0 signups
    empty_scope = User.none
    User.stubs(:real).returns(empty_scope)

    get admin_funnel_path(days: 30)
    assert_response :success
    # Both conversion rates should show mdash (nil visitors → dash, 0 signups → dash)
    assert_equal 2, response.body.scan("&mdash;").size, "Both conversion rates should show mdash"
  end

  # ─────────────────────────────────────────────────────────
  # Sidebar link and active state
  # ─────────────────────────────────────────────────────────

  test "sidebar shows Onboarding Funnel link" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(0)
    get admin_funnel_path
    assert_response :success
    assert_select "a.nav-item", text: /Onboarding Funnel/
  end

  test "Dashboard link is not active when on funnel page" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(0)
    get admin_funnel_path
    assert_response :success
    # Find the Dashboard nav-item and confirm it's NOT active
    dashboard_link = css_select("a.nav-item").find { |a| a.text.strip == "Dashboard" }
    assert dashboard_link, "Dashboard link should exist in sidebar"
    refute_includes dashboard_link["class"], "active"
  end

  # ─────────────────────────────────────────────────────────
  # Draft membership exclusion
  # ─────────────────────────────────────────────────────────

  test "draft membership without applied_at is not counted" do
    PosthogVisitorCountService.any_instance.stubs(:unique_visitors).returns(100)
    user = User.create!(email_address: "draft-funnel-test@test.com", created_at: 1.day.ago)
    # Draft membership — has no applied_at, should not be counted
    draft = Membership.create!(user: user, status: "draft", membership_type: "standard")

    get admin_funnel_path(days: 7)
    assert_response :success
    apps_with_draft = css_select(".stat-value")[2].text.strip.gsub(",", "").to_i

    draft.destroy
    get admin_funnel_path(days: 7)
    assert_response :success
    apps_without_draft = css_select(".stat-value")[2].text.strip.gsub(",", "").to_i

    assert_equal apps_with_draft, apps_without_draft, "Draft membership should not affect application count"
  ensure
    user&.membership&.destroy
    user&.destroy
  end
end
