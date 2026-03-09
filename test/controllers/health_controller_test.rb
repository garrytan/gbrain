require "test_helper"

class HealthControllerTest < ActionDispatch::IntegrationTest
  setup do
    sign_in_as(users(:admin_user))
  end

  test "show returns ok status when healthy" do
    get health_check_path

    assert_response :success
    json = JSON.parse(response.body)
    assert_equal "ok", json["status"]
    assert json["timestamp"].present?
    assert_equal "ok", json.dig("checks", "database", "status")
  end

  test "show returns JSON content type" do
    get health_check_path

    assert_equal "application/json; charset=utf-8", response.content_type
  end

  test "show requires admin cookie" do
    sign_out
    get "/health"
    assert_response :not_found
  end

  test "show includes all expected checks" do
    get health_check_path

    json = JSON.parse(response.body)
    assert json["checks"].key?("database")
    assert json["checks"].key?("redis")
    assert json["checks"].key?("solid_queue")
  end

  test "solid_queue check returns status" do
    get health_check_path

    json = JSON.parse(response.body)
    sq = json.dig("checks", "solid_queue")
    assert_includes %w[ok degraded error], sq["status"]
  end
end
