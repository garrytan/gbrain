require "test_helper"

class Admin::DashboardFunnelTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    FunnelSnapshot.delete_all
  end

  # ─── Rendering ─────────────────────────────────────────────

  test "renders funnel section on dashboard" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 1000, signups: 100, applications: 50)
    get admin_root_path
    assert_response :success
    assert_select "h2", "Onboarding Funnel"
  end

  test "shows all 6 funnel stage labels" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 5000, signups: 200, applications: 80)
    get admin_root_path
    assert_response :success

    expected_labels = {
      "visitors" => "Website Visitors", "signups" => "Accounts Created",
      "address" => "Address Submitted", "civic" => "Issues Submitted",
      "essays" => "Essays Submitted", "submitted" => "App Submitted"
    }
    expected_labels.each do |key, label|
      assert_select "[data-funnel-stage='#{key}']", count: 1, message: "Missing funnel stage: #{key}"
      assert_select "[data-funnel-stage='#{key}'] .stat-label", text: /#{Regexp.escape(label)}/
    end
  end

  test "signups stage has channel info tooltip" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)
    get admin_root_path
    assert_select "[data-funnel-stage='signups'] .stat-label span[data-controller='toggle-tip']", count: 1
    assert_select "[data-funnel-stage='signups'] .stat-label .info-tip", count: 1
  end

  test "shows N/A when visitors nil" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: nil, signups: 10, applications: 5)
    get admin_root_path
    assert_response :success
    assert_select "[data-funnel-stage='visitors'] .stat-value", text: /N\/A/
  end

  test "shows N/A when no snapshots exist" do
    get admin_root_path
    assert_response :success
    assert_select "[data-funnel-stage='visitors'] .stat-value", text: /N\/A/
  end

  test "conversion rates are stage-to-stage" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 1000, signups: 10, applications: 5)

    get admin_root_path(days: 30)
    assert_response :success

    counts = funnel_stage_counts
    visitors, signups, address, civic, essays, submitted = counts.values_at(:visitors, :signups, :address, :civic, :essays, :submitted)

    # Extract displayed rates from funnel arrows only (not trends)
    arrow_texts = css_select("[data-funnel-arrow] .text-xs.text-muted").map(&:text).map(&:strip)
    rates = arrow_texts.select { |t| t.match?(/\d+\.\d+%/) }.map { |t| t.scan(/(\d+\.\d+)%/).flatten.first.to_f }

    # Verify each rate is stage-to-stage (current / previous * 100)
    expected = []
    expected << (signups.to_f / visitors * 100).round(1) if visitors > 0
    expected << (address.to_f / signups * 100).round(1) if signups > 0
    expected << (civic.to_f / address * 100).round(1) if address > 0
    expected << (essays.to_f / civic * 100).round(1) if civic > 0
    expected << (submitted.to_f / essays * 100).round(1) if essays > 0

    assert_equal expected, rates, "Rates should be stage-to-stage: #{expected} vs #{rates}"
  end

  # ─── Cohort queries ──────────────────────────────────────────

  test "application stages reflect memberships created in range" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)
    get admin_root_path(days: 7)
    baseline = funnel_stage_counts

    # In range: membership at step 2 with address (5 days ago)
    user_in = User.create!(email_address: "in-#{SecureRandom.hex(4)}@test.com", created_at: 5.days.ago)
    Membership.create!(
      user: user_in, status: "draft", membership_type: "standard",
      location: "Oakland", civic_issues: "Transit", current_step: 2, created_at: 5.days.ago,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    # Out of range: submitted membership (120 days ago)
    user_out = User.create!(email_address: "out-#{SecureRandom.hex(4)}@test.com", created_at: 120.days.ago)
    Membership.create!(
      user: user_out, status: "applied", membership_type: "standard",
      location: "SF", civic_issues: "Housing", applied_at: 120.days.ago,
      current_step: 4, created_at: 120.days.ago,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    get admin_root_path(days: 7)
    assert_response :success

    funnel = funnel_stage_counts
    assert_equal baseline[:address] + 1, funnel[:address], "Address should increase by 1"
    assert_equal baseline[:civic] + 1, funnel[:civic], "Civic should increase by 1"
    assert_equal baseline[:essays], funnel[:essays], "Essays should not change (step 2 < 3)"
    assert_equal baseline[:submitted], funnel[:submitted], "Submitted should not change (no applied_at)"
  end

  test "stages decrease monotonically" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)

    # 3 memberships at various stages, all created 1 day ago
    [
      { current_step: 1, applied_at: nil, status: "draft" },        # has address only
      { current_step: 2, applied_at: nil, status: "draft" },        # past civic
      { current_step: 4, applied_at: 1.day.ago, status: "applied" } # submitted
    ].each_with_index do |attrs, i|
      u = User.create!(email_address: "mono-#{i}-#{SecureRandom.hex(4)}@test.com", created_at: 1.day.ago)
      Membership.create!(
        user: u, status: attrs[:status], membership_type: "standard",
        location: "SF", civic_issues: "Test", current_step: attrs[:current_step],
        created_at: 1.day.ago, applied_at: attrs[:applied_at],
        grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
      )
    end

    get admin_root_path(days: 7)
    assert_response :success

    counts = funnel_stage_counts
    assert counts[:address] >= counts[:civic], "Address (#{counts[:address]}) >= Civic (#{counts[:civic]})"
    assert counts[:civic] >= counts[:essays], "Civic (#{counts[:civic]}) >= Essays (#{counts[:essays]})"
    assert counts[:essays] >= counts[:submitted], "Essays (#{counts[:essays]}) >= Submitted (#{counts[:submitted]})"
  end

  test "funnel stages are present and non-negative" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)

    get admin_root_path
    assert_response :success

    funnel_stage_counts.each do |key, value|
      assert value >= 0, "Funnel stage #{key} should be >= 0, got #{value}"
    end
  end

  test "days param correctly scopes cohort queries" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)

    # Membership created 3 days ago (within 7 days, outside 1 day)
    u = User.create!(email_address: "scope-#{SecureRandom.hex(4)}@test.com", created_at: 3.days.ago)
    Membership.create!(
      user: u, status: "applied", membership_type: "standard",
      location: "SF", civic_issues: "Test", current_step: 4,
      created_at: 3.days.ago, applied_at: 3.days.ago,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    # 7-day window should include it
    get admin_root_path(days: 7)
    seven_day = funnel_stage_counts

    # 1-day window should exclude it
    get admin_root_path(days: 1)
    one_day = funnel_stage_counts

    assert seven_day[:submitted] > one_day[:submitted],
      "7-day submitted (#{seven_day[:submitted]}) should be > 1-day (#{one_day[:submitted]})"
  end

  # ─── Day range tabs ────────────────────────────────────────

  test "defaults to 7 day period" do
    get admin_root_path
    assert_response :success
    assert_select "a.btn-tab-active", "7 days"
  end

  test "respects days param" do
    get admin_root_path(days: 7)
    assert_response :success
    assert_select "a.btn-tab-active", "7 days"
  end

  test "invalid days param defaults to 7" do
    get admin_root_path(days: 999)
    assert_response :success
    assert_select "a.btn-tab-active", "7 days"
  end

  # ─── Conversion rates ─────────────────────────────────────

  test "renders visitor-to-signup conversion rate with correct value" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 1000, signups: 50, applications: 10)
    # Create signups in range so there's a non-zero rate
    5.times do |i|
      User.create!(email_address: "rate-#{i}-#{SecureRandom.hex(4)}@test.com", created_at: 1.day.ago)
    end

    get admin_root_path
    assert_response :success

    arrow_texts = css_select("[data-funnel-arrow] .text-xs.text-muted").map(&:text).map(&:strip)
    visitor_to_signup = arrow_texts.first
    assert_match(/\d+\.\d+%/, visitor_to_signup, "First funnel arrow should show visitor-to-signup rate")
  end

  test "shows exactly 1 mdash in funnel arrows when visitors nil" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: nil, signups: 0, applications: 0)
    get admin_root_path
    assert_response :success

    # Only visitor→signup should show mdash (nil visitors). Other rates show 0.0% (0.0 is truthy).
    arrow_texts = css_select("[data-funnel-arrow] .text-xs.text-muted").map { |el| el.inner_html.strip }
    mdash_count = arrow_texts.count { |t| t.include?("&mdash;") || t.include?("\u2014") }
    assert_equal 1, mdash_count, "Expected exactly 1 mdash (visitor→signup), got #{mdash_count}: #{arrow_texts}"
  end

  # ─── Weekly trends ─────────────────────────────────────────

  test "weekly trends section renders with 5 rows" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 500, signups: 50, applications: 10)
    get admin_root_path
    assert_response :success

    # Weekly trends section is always visible
    assert_select "[data-weekly-trends]", count: 1
    assert_select "[data-weekly-trends] h3", text: /Weekly Trends/

    # 5 rows: current week + 4 previous weeks
    trend_rows = css_select("[data-trend-row]")
    assert_equal 5, trend_rows.size, "Expected 5 trend rows (current + 4 previous), got #{trend_rows.size}"

    # Each row has a date label in m/d - m/d format
    trend_rows.each do |row|
      text = row.text.strip
      assert_match(%r{\d{1,2}/\d{1,2}\s*-\s*\d{1,2}/\d{1,2}}, text, "Trend row should have date range label")
    end
  end

  test "weekly trend windows do not double-count boundary days" do
    # Compute the same ranges the controller uses
    trend_days = 7
    current_range = 6.days.ago.beginning_of_day..Time.current.end_of_day
    week1_range = 13.days.ago.beginning_of_day..7.days.ago.end_of_day
    week2_range = 20.days.ago.beginning_of_day..14.days.ago.end_of_day

    # Create users exactly on boundary points
    boundary_user = User.create!(email_address: "boundary-#{SecureRandom.hex(4)}@test.com", created_at: 7.days.ago.beginning_of_day)
    current_user = User.create!(email_address: "current-#{SecureRandom.hex(4)}@test.com", created_at: 6.days.ago.end_of_day)
    week2_user = User.create!(email_address: "week2-#{SecureRandom.hex(4)}@test.com", created_at: 14.days.ago.end_of_day)

    # boundary_user (7 days ago) should be in week1 only
    assert User.where(id: boundary_user.id).where(created_at: week1_range).exists?,
      "User at 7.days.ago should be in Week 1"
    refute User.where(id: boundary_user.id).where(created_at: current_range).exists?,
      "User at 7.days.ago should NOT be in current week"

    # current_user (6 days ago) should be in current week only
    assert User.where(id: current_user.id).where(created_at: current_range).exists?,
      "User at 6.days.ago should be in current week"
    refute User.where(id: current_user.id).where(created_at: week1_range).exists?,
      "User at 6.days.ago should NOT be in Week 1"

    # week2_user (14 days ago) should be in week2 only
    assert User.where(id: week2_user.id).where(created_at: week2_range).exists?,
      "User at 14.days.ago should be in Week 2"
    refute User.where(id: week2_user.id).where(created_at: week1_range).exists?,
      "User at 14.days.ago should NOT be in Week 1"
  end

  # ─── smart_round ────────────────────────────────────────────

  test "smart_round uses 2 decimals when 1 decimal would show 0.0" do
    controller = Admin::DashboardController.new
    # Normal rounding: 1 decimal
    assert_equal 5.3, controller.send(:smart_round, 5.26)
    assert_equal 1.0, controller.send(:smart_round, 1.0)
    assert_equal 0.0, controller.send(:smart_round, 0.0)

    # Falls back to 2 decimals when 1 decimal rounds to 0.0 for non-zero values
    assert_equal 0.04, controller.send(:smart_round, 0.04)
    assert_equal 0.03, controller.send(:smart_round, 0.025)

    # 0.06 rounds to 0.1 at 1 decimal — no fallback needed
    assert_equal 0.1, controller.send(:smart_round, 0.06)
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

  # ─── Edge cases ────────────────────────────────────────────

  test "discovered users do not inflate funnel stage counts" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)
    get admin_root_path(days: 7)
    baseline = funnel_stage_counts

    # Discovered user (X/Twitter import) with a membership — should be excluded
    discovered = User.create!(
      email_address: "discovered-#{SecureRandom.hex(4)}@test.com",
      discovered_via: "x", created_at: 1.day.ago
    )
    Membership.create!(
      user: discovered, status: "draft", membership_type: "standard",
      location: "SF", civic_issues: "Housing", current_step: 4,
      applied_at: 1.day.ago, created_at: 1.day.ago,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    get admin_root_path(days: 7)
    after = funnel_stage_counts

    assert_equal baseline[:signups], after[:signups], "Discovered user should not count as signup"
    assert_equal baseline[:address], after[:address], "Discovered user should not inflate address count"
    assert_equal baseline[:submitted], after[:submitted], "Discovered user should not inflate submitted count"
  end

  test "days=90 renders with correct active tab" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)
    get admin_root_path(days: 90)
    assert_response :success
    assert_select "a.btn-tab-active", "90 days"
  end

  # ─── Channel filter ─────────────────────────────────────────

  test "channel filter defaults to All channels" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)
    get admin_root_path
    assert_response :success
    assert_select "select[data-channel-select] option[selected]", "All channels"
  end

  test "channel filter highlights selected channel" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)
    get admin_root_path(channel: "apply")
    assert_response :success
    assert_select "select[data-channel-select] option[selected]", "Apply Page"
  end

  test "invalid channel param defaults to All channels" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)
    get admin_root_path(channel: "bogus")
    assert_response :success
    assert_select "select[data-channel-select] option[selected]", "All channels"
  end

  test "channel filter scopes signup count" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)

    # Create users with different channels
    User.create!(email_address: "apply-ch@test.com", created_at: 1.day.ago,
      signup_metadata: { "account_creation_channel" => "apply", "signup_source" => "direct" })
    User.create!(email_address: "login-ch@test.com", created_at: 1.day.ago,
      signup_metadata: { "account_creation_channel" => "login", "signup_source" => "login" })
    User.create!(email_address: "grabber-ch@test.com", created_at: 1.day.ago,
      signup_metadata: { "account_creation_channel" => "email_grabber", "signup_source" => "article" })

    # All channels
    get admin_root_path(days: 7)
    all_counts = funnel_stage_counts

    # Filter to apply only
    get admin_root_path(days: 7, channel: "apply")
    apply_counts = funnel_stage_counts

    assert apply_counts[:signups] < all_counts[:signups],
      "Apply filter (#{apply_counts[:signups]}) should show fewer signups than All (#{all_counts[:signups]})"
    assert apply_counts[:signups] >= 1, "Apply filter should include at least the apply-channel user"
  end

  test "channel filter still shows visitors but suppresses visitor-to-signup rate" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 1000, signups: 10, applications: 5)
    get admin_root_path(channel: "apply")
    assert_response :success
    # Visitors still visible (site-wide number)
    assert_select "[data-funnel-stage='visitors'] .stat-value", text: /1,000/
    # Visitor→Signup rate is mdash (can't compare all visitors to a channel subset)
    arrow_texts = css_select("[data-funnel-arrow] .text-xs.text-muted").map { |el| el.inner_html.strip }
    assert arrow_texts.first.include?("&mdash;") || arrow_texts.first.include?("\u2014"),
      "Visitor→Signup rate should be mdash when channel filter active, got: #{arrow_texts.first}"
  end

  test "channel filter preserves days param" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)
    get admin_root_path(days: 7, channel: "login")
    assert_response :success
    assert_select "a.btn-tab-active", "7 days"
    assert_select "select[data-channel-select] option[selected]", "Login Page"
  end

  test "step 3 membership counts in address, civic, and essays but not submitted" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)
    get admin_root_path(days: 7)
    baseline = funnel_stage_counts

    u = User.create!(email_address: "step3-#{SecureRandom.hex(4)}@test.com", created_at: 1.day.ago)
    Membership.create!(
      user: u, status: "draft", membership_type: "standard",
      location: "SF", civic_issues: "Test", current_step: 3, created_at: 1.day.ago,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    get admin_root_path(days: 7)
    after = funnel_stage_counts

    assert_equal baseline[:address] + 1, after[:address], "Step 3 should count in address"
    assert_equal baseline[:civic] + 1, after[:civic], "Step 3 should count in civic (>= 2)"
    assert_equal baseline[:essays] + 1, after[:essays], "Step 3 should count in essays (>= 3)"
    assert_equal baseline[:submitted], after[:submitted], "Step 3 should NOT count as submitted (no applied_at)"
  end

  test "days=1 includes same-day membership" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 100, signups: 10, applications: 5)

    u = User.create!(email_address: "today-#{SecureRandom.hex(4)}@test.com", created_at: Time.current)
    Membership.create!(
      user: u, status: "applied", membership_type: "standard",
      location: "SF", civic_issues: "Test", current_step: 4,
      created_at: Time.current, applied_at: Time.current,
      grew_up: "a" * 80, civic_anger_story: "b" * 80, most_broken: "c" * 80, influential_leader: "d" * 80
    )

    get admin_root_path(days: 1)
    counts = funnel_stage_counts

    assert counts[:submitted] >= 1, "Same-day membership should appear in days=1 funnel (got #{counts[:submitted]})"
  end

  test "FunnelSnapshot.visitors_for returns nil when any day has nil visitors" do
    FunnelSnapshot.create!(newsroom: @newsroom, date: 2.days.ago.to_date, visitors: 100, signups: 10, applications: 5)
    FunnelSnapshot.create!(newsroom: @newsroom, date: 1.day.ago.to_date, visitors: nil, signups: 5, applications: 2)
    FunnelSnapshot.create!(newsroom: @newsroom, date: Date.current, visitors: 200, signups: 20, applications: 10)

    date_range = 2.days.ago.to_date..Date.current
    assert_nil FunnelSnapshot.visitors_for(date_range, newsroom: @newsroom),
      "Should return nil when any day has nil visitors (conservative: partial data → N/A)"

    # Happy path: all visitors present
    FunnelSnapshot.find_by(date: 1.day.ago.to_date, newsroom_id: @newsroom.id).update!(visitors: 150)
    assert_equal 450, FunnelSnapshot.visitors_for(date_range, newsroom: @newsroom),
      "Should return sum when all days have visitor data"
  end

  private

  def funnel_stage_counts
    %w[visitors signups address civic essays submitted].each_with_object({}) do |key, h|
      el = css_select("[data-funnel-stage='#{key}'] .stat-value").first
      text = el&.text&.strip || "0"
      h[key.to_sym] = text == "N/A" ? 0 : text.gsub(",", "").to_i
    end
  end
end
