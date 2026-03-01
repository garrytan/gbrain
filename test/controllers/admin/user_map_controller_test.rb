require "test_helper"

class Admin::UserMapControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  test "show renders the map page" do
    get admin_user_map_path
    assert_response :success
    assert_select "h1", /User Map/
    assert_select "[data-react-component='UserMap']"
  end

  test "data returns member locations by default" do
    get data_admin_user_map_path, as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert json.key?("points")
    assert json.key?("breakdown")
    assert json["breakdown"].key?("total")
    assert json["breakdown"].key?("with_location")
    assert json["breakdown"].key?("by_city")
    assert json["breakdown"].key?("by_county")
    assert json["breakdown"].key?("by_state")
    assert json["breakdown"].key?("by_country")
  end

  test "data returns login locations when mode=logins" do
    get data_admin_user_map_path(mode: "logins"), as: :json
    assert_response :success

    json = JSON.parse(response.body)
    assert json.key?("points")
    assert json.key?("breakdown")
    assert json["breakdown"].key?("by_city")
    assert json["breakdown"].key?("by_country")
    # Login mode should NOT have by_county or by_state (GeoIP doesn't provide those)
    assert_not json["breakdown"].key?("by_county")
    assert_not json["breakdown"].key?("by_state")
  end

  test "data includes user with lat/lng in points" do
    user = users(:verified_user)
    user.update_columns(latitude: 37.7749, longitude: -122.4194)

    get data_admin_user_map_path, as: :json
    json = JSON.parse(response.body)

    assert json["points"].any? { |p| p["lat"].round(4) == 37.7749 && p["lng"].round(4) == -122.4194 },
           "Expected verified_user's location in points"
    assert json["breakdown"]["by_city"]["San Francisco"].present?,
           "Expected San Francisco in city breakdown"
  end

  test "summary renders turbo frame with LLM summary" do
    # Need at least one user with lat/lng for summary to call LLM
    users(:verified_user).update_columns(latitude: 37.7749, longitude: -122.4194)
    LlmClient.any_instance.stubs(:chat).returns({ content: "Test summary of community." })

    get summary_admin_user_map_path
    assert_response :success
    assert_match "Test summary of community.", response.body
  end

  test "summary handles LLM failure gracefully" do
    users(:verified_user).update_columns(latitude: 37.7749, longitude: -122.4194)
    LlmClient.any_instance.stubs(:chat).raises(StandardError.new("LLM unavailable"))

    get summary_admin_user_map_path
    assert_response :success
    # Should not crash — renders empty summary
  end

  test "summary returns empty when no users have location and no login events" do
    # No users with lat/lng and no login events — should skip LLM and render empty
    LlmClient.any_instance.expects(:chat).never

    get summary_admin_user_map_path
    assert_response :success
  end

  test "summary includes login location data" do
    user = users(:verified_user)
    LoginEvent.create!(user: user, latitude: 37.77, longitude: -122.41, city: "San Francisco", country: "US")
    LlmClient.any_instance.stubs(:chat).returns({ content: "Summary with login data." })

    get summary_admin_user_map_path
    assert_response :success
    assert_match "Summary with login data.", response.body
  end

  test "summary works with only login events and no user coords" do
    user = users(:verified_user)
    # No user-level lat/lng, but LoginEvent exists
    LoginEvent.create!(user: user, latitude: 37.77, longitude: -122.41, city: "Oakland", country: "US")
    LlmClient.any_instance.stubs(:chat).returns({ content: "Login-only summary." })

    get summary_admin_user_map_path
    assert_response :success
    assert_match "Login-only summary.", response.body
  end

  test "non-admin cannot access user map" do
    sign_in_as(users(:regular_user))
    get admin_user_map_path
    assert_redirected_to root_path
  end
end
