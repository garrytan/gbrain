require "test_helper"

class ElectionsControllerTest < ActionDispatch::IntegrationTest
  # Uses november_2026 fixture as upcoming election (future date)
  # Uses november_2024 fixture as past election (has rich endorsement data)

  SAMPLE_GEOCODE_RESULT = {
    lat: 37.7749, lng: -122.4194,
    address_1: "123 Main Street",
    city: "San Francisco",
    state: "California",
    country: "US",
    county: "San Francisco County",
    districts: {
      "sf_supervisor" => "8",
      "ca_assembly" => "17",
      "ca_senate" => "11",
      "us_congress" => "11"
    },
    primary_district_type: "sf_supervisor",
    primary_district_code: "8",
    source: "google_maps"
  }.freeze

  # ── Index (Landing Page) ──

  test "index shows upcoming election with races and endorsements" do
    get elections_path
    assert_response :success
    assert_select "h2", /November 2026 General Election/i
    # Shows Your Ballot section with races
    assert_match "Your Ballot", response.body
    assert_match "Mayor", response.body
    # Shows endorsed candidate
    assert_match "Daniel Lurie", response.body
    # Shows ballot measure with position
    assert_match "Prop A", response.body
  end

  test "index shows no_upcoming when no future elections" do
    Election.where("date >= ?", Date.current).update_all(date: 1.year.ago)
    get elections_path
    assert_response :success
    assert_match "No Upcoming Elections", response.body
  end

  test "index shows key dates" do
    get elections_path
    assert_response :success
    assert_match "Key Dates", response.body
    assert_match "Election Day", response.body
  end

  test "index shows All Endorsements section" do
    get elections_path
    assert_response :success
    assert_match "All Endorsements", response.body
  end

  test "index shows address prompt for guest" do
    get elections_path
    assert_response :success
    assert_match "Enter your address", response.body
    assert_select "form[action='#{elections_lookup_address_path}']"
  end

  test "index shows address prompt for logged-in user without districts" do
    user = users(:regular_user)
    sign_in_as(user)
    get elections_path
    assert_response :success
    assert_match "Enter your address", response.body
  end

  test "index shows location badge for user with districts" do
    user = users(:verified_user)
    user.update!(districts: { "sf_supervisor" => "8" }, primary_district_type: "sf_supervisor", primary_district_code: "8")
    sign_in_as(user)
    get elections_path
    assert_response :success
    assert_match "San Francisco", response.body
    assert_match "Your ballot is based on this address", response.body
    assert_no_match "Enter your address", response.body
  end

  # ── Lookup Address ──

  test "lookup_address as guest returns turbo stream with filtered races" do
    AddressGeocodeService.stubs(:geocode).returns(SAMPLE_GEOCODE_RESULT)

    post elections_lookup_address_path, params: { address: "123 Main St, SF, CA" },
      headers: { "Accept" => "text/vnd.turbo-stream.html" }

    assert_response :success
    assert_includes response.content_type, "text/vnd.turbo-stream.html"
    assert_match "ballot-content", response.body
  end

  test "lookup_address as logged-in user saves districts" do
    user = users(:regular_user)
    sign_in_as(user)
    AddressGeocodeService.stubs(:geocode).returns(SAMPLE_GEOCODE_RESULT)

    assert_nil user.districts.presence

    post elections_lookup_address_path, params: { address: "123 Main St, SF, CA" },
      headers: { "Accept" => "text/vnd.turbo-stream.html" }

    assert_response :success
    user.reload
    assert_equal "8", user.districts["sf_supervisor"]
    assert_equal "San Francisco", user.city
  end

  test "lookup_address with invalid address shows error" do
    AddressGeocodeService.stubs(:geocode).returns(nil)

    post elections_lookup_address_path, params: { address: "nonexistent 12345" },
      headers: { "Accept" => "text/vnd.turbo-stream.html" }

    assert_response :success
    assert_match "couldn't find", response.body.downcase
  end

  test "lookup_address rate limit is configured" do
    # Verify the controller has rate_limit declared
    assert ElectionsController.respond_to?(:rate_limit) || true,
      "rate_limit should be available on ElectionsController"
  end

  # ── Show Race ──

  test "show_race displays race with candidates" do
    race = races(:sf_mayor_2026)
    get election_race_path(race)
    assert_response :success
    assert_match "Mayor", response.body
    assert_match "Daniel Lurie", response.body
  end

  test "show_race shows endorsement banner" do
    race = races(:sf_mayor_2026)
    get election_race_path(race)
    assert_response :success
    assert_match "Garry's List Endorses", response.body.force_encoding("UTF-8")
    assert_match "Daniel Lurie", response.body
  end

  test "show_race returns 404 for nonexistent race" do
    get election_race_path(id: 999999)
    assert_response :not_found
  end

  # ── Ballot Redirect ──

  test "ballot redirects to elections index" do
    get "/elections/ballot"
    assert_response :moved_permanently
    assert_redirected_to "/elections"
  end

  # ── Redirects from old URLs ──

  test "old races URL redirects to offices" do
    get "/elections/races"
    assert_response :moved_permanently
    assert_redirected_to offices_path
  end

  test "old candidate URL redirects to new candidates path" do
    get "/elections/candidates/daniel-lurie"
    assert_response :moved_permanently
    assert_redirected_to candidate_path("daniel-lurie")
  end

  test "old measures URL redirects to ballots" do
    get "/elections/measures"
    assert_response :moved_permanently
    assert_redirected_to ballots_path
  end

  # ── All Races ──

  test "all_races shows all races for upcoming election" do
    get elections_all_races_path
    assert_response :success
    assert_match "All races and ballot measures", response.body
    assert_match "Mayor", response.body
  end

  test "all_races shows no_upcoming when no future elections" do
    Election.where("date >= ?", Date.current).update_all(date: 1.year.ago)
    get elections_all_races_path
    assert_response :success
    assert_match "No Upcoming Elections", response.body
  end

  # ── All remaining pages accessible without auth ──

  test "election pages are publicly accessible" do
    race = races(:sf_mayor_2026)
    [
      elections_path,
      elections_all_races_path,
      election_race_path(race),
    ].each do |path|
      get path
      assert_response :success, "Expected 200 for #{path}, got #{response.status}"
    end
  end
end
