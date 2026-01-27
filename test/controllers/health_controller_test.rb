require "test_helper"

class HealthControllerTest < ActionDispatch::IntegrationTest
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

  test "show does not require authentication" do
    get health_check_path

    assert_response :success
  end

  test "show includes all expected checks" do
    get health_check_path

    json = JSON.parse(response.body)
    assert json["checks"].key?("database")
    assert json["checks"].key?("redis")
  end
end
