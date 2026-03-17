require "test_helper"

class ElectionBallotTest < ActionDispatch::IntegrationTest
  GEOCODE_RESULT = {
    ocd_ids: [
      "ocd-division/country:us/state:ca/county:san_francisco/council_district:6",
      "ocd-division/country:us/state:ca/sldl:17",
      "ocd-division/country:us/state:ca/place:san_francisco"
    ],
    districts: { "sf_supervisor" => "6", "assembly" => "17" },
    city: "San Francisco",
    state: "CA",
    address_1: "123 Main St",
    lat: 37.7749,
    lng: -122.4194,
    source: "test"
  }.freeze

  setup do
    @election = elections(:november_2026)
    @jurisdiction = jurisdictions(:san_francisco)
    @office = offices(:sf_mayor)

    # Ensure we have races with specific OCD IDs for matching
    @d6_race = races(:sf_d6_2026)
    @mayor_race = races(:sf_mayor_2026)
    @d8_race = races(:sf_d8_2026)
  end

  # ── Guest with address lookup ──

  test "guest lookup_address returns turbo stream with filtered races" do
    AddressGeocodeService.stubs(:geocode).returns(GEOCODE_RESULT)

    post elections_lookup_address_path, params: { address: "123 Main St, SF" }

    assert_response :success
    assert_includes response.content_type, "text/vnd.turbo-stream.html"

    # D6 race should be included (matches council_district:6)
    assert_match @d6_race.name, response.body
    # Mayor should be included (matches place:san_francisco)
    assert_match @mayor_race.name, response.body
  end

  test "guest lookup_address excludes non-matching district races" do
    AddressGeocodeService.stubs(:geocode).returns(GEOCODE_RESULT)

    post elections_lookup_address_path, params: { address: "123 Main St, SF" }

    # D8 race should NOT be included (user is in D6)
    refute_match(/#{Regexp.escape(@d8_race.name)}/, response.body)
  end

  test "guest lookup_address with invalid address shows error" do
    AddressGeocodeService.stubs(:geocode).returns(nil)

    post elections_lookup_address_path, params: { address: "not a real address" }

    assert_response :success
    assert_includes response.content_type, "text/vnd.turbo-stream.html"
  end

  # ── Logged-in user with address ──

  test "logged-in user saves ocd_ids after address lookup" do
    user = users(:verified_user)
    sign_in_as user
    AddressGeocodeService.stubs(:geocode).returns(GEOCODE_RESULT)

    post elections_lookup_address_path, params: { address: "123 Main St, SF" }

    user.reload
    assert_includes user.ocd_ids, "ocd-division/country:us/state:ca/county:san_francisco/council_district:6"
    assert_includes user.ocd_ids, "ocd-division/country:us/state:ca/sldl:17"
  end

  test "logged-in user with saved ocd_ids sees filtered ballot on index" do
    user = users(:verified_user)
    user.update_columns(
      ocd_ids: [
        "ocd-division/country:us/state:ca/place:san_francisco",
        "ocd-division/country:us/state:ca/county:san_francisco/council_district:6"
      ]
    )
    sign_in_as user

    get elections_path

    assert_response :success
    assert_match @d6_race.name, response.body
    assert_match @mayor_race.name, response.body
    refute_match(/#{Regexp.escape(@d8_race.name)}/, response.body)
  end

  # ── No address ──

  test "guest with no address sees all verified races" do
    get elections_path

    assert_response :success
    # Without address context, all verified races should be shown
    assert_match @mayor_race.name, response.body
    assert_match @d6_race.name, response.body
    assert_match @d8_race.name, response.body
  end
end
