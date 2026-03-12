require "test_helper"

class Admin::ApiCostsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @regular = users(:regular_user)
    sign_in_as(@admin)
  end

  test "index renders with data" do
    ApiUsageLog.create!(
      service: "anthropic", operation: "chat", model: "claude-sonnet-4-6",
      estimated_cost_cents: 1.5, status: "success", recorded_at: 1.hour.ago
    )
    ApiUsageLog.create!(
      service: "exa", operation: "search",
      status: "success", recorded_at: 30.minutes.ago
    )

    get admin_api_costs_path
    assert_response :success
    assert_select "h1", "API Costs"
    assert_match "anthropic", response.body
  end

  test "index renders empty state" do
    get admin_api_costs_path
    assert_response :success
    assert_match "No API usage data yet", response.body
  end

  test "date range filtering works" do
    get admin_api_costs_path(days: 7)
    assert_response :success

    get admin_api_costs_path(days: 90)
    assert_response :success
  end

  test "requires admin auth" do
    sign_in_as(@regular)
    get admin_api_costs_path
    assert_redirected_to root_path
  end
end
