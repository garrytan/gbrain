require "test_helper"

class OfficesControllerTest < ActionDispatch::IntegrationTest
  # ── Index ──

  test "index shows offices grouped by level" do
    get offices_path
    assert_response :success
    body = response.body.force_encoding("UTF-8")
    assert_match "Mayor", body
    assert_match "Board of Supervisors", body
    assert_match "Governor", body
  end

  test "index shows incumbents for at-large offices" do
    get offices_path
    assert_response :success
    assert_match "Daniel Lurie", response.body
  end

  test "index shows district grid for districted offices" do
    get offices_path
    assert_response :success
    assert_match "Matt Dorsey", response.body
    assert_match "Rafael Mandelman", response.body
  end

  # ── Show ──

  test "show displays office with incumbent" do
    get office_path("san-francisco-mayor")
    assert_response :success
    body = response.body.force_encoding("UTF-8")
    assert_match "San Francisco Mayor", body
    assert_match "Daniel Lurie", body
    assert_match "4-year term", body
    assert_match "Ranked Choice", body
  end

  test "show displays upcoming race when present" do
    get office_path("san-francisco-mayor")
    assert_response :success
    assert_match "Upcoming Race", response.body.force_encoding("UTF-8")
  end

  test "show returns 404 for bad slug" do
    get office_path("nonexistent-office")
    assert_response :not_found
  end

  test "show displays multiple incumbents for districted office" do
    get office_path("sf-board-of-supervisors")
    assert_response :success
    body = response.body.force_encoding("UTF-8")
    assert_match "Current Members", body
    assert_match "Matt Dorsey", body
    assert_match "Rafael Mandelman", body
  end

  # ── Races ──

  test "races shows race history" do
    get races_office_path("san-francisco-mayor")
    assert_response :success
    body = response.body.force_encoding("UTF-8")
    assert_match "Race History", body
    # Shows both past and current races
    assert_match "November 2024", body
  end

  test "races shows upcoming race prominently" do
    get races_office_path("san-francisco-mayor")
    assert_response :success
    body = response.body.force_encoding("UTF-8")
    assert_match "Upcoming", body
  end

  test "races returns 404 for bad slug" do
    get races_office_path("nonexistent-office")
    assert_response :not_found
  end

  # ── All pages publicly accessible ──

  test "all office pages are publicly accessible" do
    [
      offices_path,
      office_path("san-francisco-mayor"),
      races_office_path("san-francisco-mayor")
    ].each do |path|
      get path
      assert_response :success, "Expected 200 for #{path}, got #{response.status}"
    end
  end
end
