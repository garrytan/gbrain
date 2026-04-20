require "test_helper"

class Admin::DashboardRetentionTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    RetentionSnapshot.delete_all
    # Ensure a FunnelSnapshot exists so the page renders fully
    FunnelSnapshot.find_or_create_by!(date: Date.current, newsroom: newsrooms(:garrys_list)) do |s|
      s.visitors = 100
      s.signups = 10
      s.applications = 5
    end
    Rails.cache.delete("admin/retention_dashboard")
  end

  # ─── Rendering ─────────────────────────────────────────────

  test "renders retention section header" do
    get admin_root_path
    assert_response :success
    assert_select "h2", /User Retention/
  end

  test "renders WAU stat card with value" do
    get admin_root_path
    assert_response :success
    assert_select ".stat-card", /Weekly Active Users/
  end

  test "WAU stat card shows date range" do
    get admin_root_path
    assert_response :success
    # wau_range format: "m/d–m/d"
    wau_start = (Date.current - 6.days).strftime("%-m/%-d")
    assert_select ".stat-card", /#{Regexp.escape(wau_start)}/
  end

  test "renders info tooltip explaining user scope" do
    get admin_root_path
    assert_response :success
    assert_select ".info-tip", /not just approved members/
  end

  # ─── Empty state ───────────────────────────────────────────

  test "shows empty state when no retention snapshots exist" do
    get admin_root_path
    assert_response :success
    assert_select "p", /No retention data yet/
  end

  test "empty state does not render chart or table toggle" do
    get admin_root_path
    assert_response :success
    assert_select "#retention-chart", count: 0
    assert_select "#retention-table", count: 0
  end

  # ─── With cohort data ─────────────────────────────────────

  test "renders cohort chart and table containers when data exists" do
    seed_cohorts(3)

    get admin_root_path
    assert_response :success
    assert_select "#retention-chart", count: 1
    assert_select "#retention-table", count: 1
  end

  test "chart is visible and table is hidden by default" do
    seed_cohorts(3)

    get admin_root_path
    assert_response :success
    assert_select "#retention-chart[style*='display: block']", count: 1
    assert_select "#retention-table[style*='display: none']", count: 1
  end

  test "chart/table pill toggle buttons are present" do
    seed_cohorts(3)

    get admin_root_path
    assert_response :success
    assert_select "button", "Chart"
    assert_select "button", "Table"
  end

  test "cohort table has correct column headers" do
    seed_cohorts(3)

    get admin_root_path
    assert_response :success
    assert_select "#retention-table th", /Cohort/
    assert_select "#retention-table th", /WAU/
    assert_select "#retention-table th", /W1/
  end

  test "cohort table renders one row per cohort" do
    seed_cohorts(4)

    get admin_root_path
    assert_response :success
    assert_select "#retention-table tbody tr", count: 4
  end

  test "cohort table shows retention percentages" do
    monday = 4.weeks.ago.beginning_of_week(:monday).to_date
    RetentionSnapshot.create!(week_start: monday, wau_count: 2, wau_user_ids: [1, 2])
    RetentionSnapshot.create!(week_start: monday + 1.week, wau_count: 2, wau_user_ids: [1, 3])

    get admin_root_path
    assert_response :success
    # User 1 retained → 50%, shown in table
    assert_select "#retention-table td", /50\.0%/
  end

  test "SVG chart renders polyline elements for cohorts" do
    seed_cohorts(3)

    get admin_root_path
    assert_response :success
    assert_select "#retention-chart svg polyline"
  end

  test "SVG chart renders axis labels" do
    seed_cohorts(3)

    get admin_root_path
    assert_response :success
    # Y-axis: 0%, 100%
    assert_select "#retention-chart svg text", /100%/
    assert_select "#retention-chart svg text", /0%/
    # X-axis: W0
    assert_select "#retention-chart svg text", /W0/
  end

  # ─── Heatmap colors ────────────────────────────────────────

  test "high retention cells have green background" do
    monday = 4.weeks.ago.beginning_of_week(:monday).to_date
    RetentionSnapshot.create!(week_start: monday, wau_count: 10, wau_user_ids: (1..10).to_a)
    RetentionSnapshot.create!(week_start: monday + 1.week, wau_count: 10, wau_user_ids: (1..8).to_a + [11, 12])

    get admin_root_path
    assert_response :success
    # 8/10 = 80% retention → green background
    green_cells = css_select("#retention-table td[style*='rgba(22, 163, 74']")
    assert green_cells.any?, "Expected green-tinted cells for high retention"
  end

  test "low retention cells have rose background" do
    monday = 4.weeks.ago.beginning_of_week(:monday).to_date
    RetentionSnapshot.create!(week_start: monday, wau_count: 10, wau_user_ids: (1..10).to_a)
    RetentionSnapshot.create!(week_start: monday + 1.week, wau_count: 10, wau_user_ids: [1, 11, 12, 13, 14, 15, 16, 17, 18, 19])

    get admin_root_path
    assert_response :success
    # 1/10 = 10% retention → rose background
    rose_cells = css_select("#retention-table td[style*='rgba(225, 29, 72']")
    assert rose_cells.any?, "Expected rose-tinted cells for low retention"
  end

  # ─── Data assignment ─────────────────────────────────────

  test "controller assigns retention data from service" do
    seed_cohorts(2)

    get admin_root_path
    assert_response :success

    # WAU stat card renders a numeric value
    assert_select ".stat-card", /Weekly Active Users/
    assert_select ".stat-card .stat-value", /\d+/
  end

  private

  def seed_cohorts(n)
    monday = (n + 1).weeks.ago.beginning_of_week(:monday).to_date
    n.times do |i|
      week = monday + i.weeks
      RetentionSnapshot.create!(
        week_start: week,
        wau_count: 10,
        wau_user_ids: (1..10).to_a
      )
    end
  end
end
