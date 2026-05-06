require "test_helper"

class AddressGeocodeServiceTest < ActiveSupport::TestCase
  SAMPLE_GOOGLE_RESPONSE = {
    "status" => "OK",
    "results" => [{
      "geometry" => { "location" => { "lat" => 37.7749, "lng" => -122.4194 } },
      "address_components" => [
        { "long_name" => "123", "short_name" => "123", "types" => ["street_number"] },
        { "long_name" => "Main Street", "short_name" => "Main St", "types" => ["route"] },
        { "long_name" => "San Francisco", "short_name" => "SF", "types" => ["locality"] },
        { "long_name" => "California", "short_name" => "CA", "types" => ["administrative_area_level_1"] },
        { "long_name" => "San Francisco County", "short_name" => "San Francisco County", "types" => ["administrative_area_level_2"] },
        { "long_name" => "United States", "short_name" => "US", "types" => ["country"] }
      ]
    }]
  }.freeze

  SAMPLE_DISTRICTS = {
    "sf_supervisor" => "8",
    "ca_assembly" => "17",
    "ca_senate" => "11",
    "us_congress" => "11"
  }.freeze

  setup do
    # Stub all external services by default
    stub_google_maps_success
    stub_district_lookups
  end

  # ── Google Maps succeeds ──

  test "returns full result when Google Maps succeeds" do
    result = AddressGeocodeService.geocode("123 Main St, San Francisco, CA")

    assert_not_nil result
    assert_equal "google_maps", result[:source]
    assert_equal 37.7749, result[:lat]
    assert_equal(-122.4194, result[:lng])
    assert_equal "123 Main Street", result[:address_1]
    assert_equal "San Francisco", result[:city]
    assert_equal "California", result[:state]
    assert_equal "US", result[:country]
    assert_equal SAMPLE_DISTRICTS, result[:districts]
    assert_equal "sf_supervisor", result[:primary_district_type]
    assert_equal "8", result[:primary_district_code]
  end

  # ── Google Maps fails, Cicero succeeds ──

  test "falls back to Cicero when Google Maps fails" do
    stub_google_maps_failure

    CiceroDistrictService.any_instance.stubs(:lookup_address).returns({
      lat: 37.7749, lng: -122.4194,
      districts: SAMPLE_DISTRICTS,
      county: "San Francisco County"
    })
    CiceroDistrictService.any_instance.stubs(:determine_primary_district).returns(
      { type: "sf_supervisor", code: "8" }
    )

    result = AddressGeocodeService.geocode("123 Main St, San Francisco, CA")

    assert_not_nil result
    assert_equal "cicero", result[:source]
    assert_equal SAMPLE_DISTRICTS, result[:districts]
  end

  # ── Both fail, Legacy SF succeeds ──

  test "falls back to legacy for SF address when Google and Cicero fail" do
    stub_google_maps_failure
    CiceroDistrictService.any_instance.stubs(:lookup_address).returns(nil)

    stub_nominatim_sf_success
    SfDistrictGis.stubs(:lookup).returns({ district: 8, supervisor: "Rafael Mandelman" })
    DistrictLookupService.stubs(:lookup_all).returns({ "us_congress" => "11" })

    result = AddressGeocodeService.geocode("123 Main St, San Francisco, CA")

    assert_not_nil result
    assert_equal "legacy", result[:source]
    assert_equal "8", result[:districts]["sf_supervisor"]
    assert_equal "sf_supervisor", result[:primary_district_type]
  end

  # ── All fail, Nominatim basic fallback ──

  test "falls back to basic geocoding when all US lookups fail" do
    stub_google_maps_failure
    CiceroDistrictService.any_instance.stubs(:lookup_address).returns(nil)

    # Nominatim returns a non-SF address for legacy to reject
    stub_nominatim_non_sf_success

    result = AddressGeocodeService.geocode("456 Oak Ave, Portland, OR")

    assert_not_nil result
    assert_equal "basic_geocoding", result[:source]
    assert_equal({}, result[:districts])
    assert_equal "Portland", result[:city]
  end

  # ── Everything fails ──

  test "returns nil when all geocoding methods fail" do
    stub_google_maps_failure
    CiceroDistrictService.any_instance.stubs(:lookup_address).returns(nil)
    stub_nominatim_failure

    result = AddressGeocodeService.geocode("nonexistent address 12345")

    assert_nil result
  end

  # ── Blank input ──

  test "returns nil for blank address" do
    assert_nil AddressGeocodeService.geocode("")
    assert_nil AddressGeocodeService.geocode(nil)
    assert_nil AddressGeocodeService.geocode("   ")
  end

  # ── Address result caching ──
  # Test env uses ActiveSupport::Cache::NullStore, which silently drops writes.
  # Inject a real MemoryStore for these tests so the cache layer is observable.

  test "caches successful geocode by normalized address" do
    Rails.stubs(:cache).returns(ActiveSupport::Cache::MemoryStore.new)
    AddressGeocodeService.geocode("123 Main St, San Francisco, CA")

    # Make every external lookup fail. Only the cached result can answer now.
    stub_google_maps_failure
    CiceroDistrictService.any_instance.stubs(:lookup_address).returns(nil)
    DistrictLookupService.stubs(:lookup_all).returns({})

    cached = AddressGeocodeService.geocode("  123 MAIN ST, San Francisco, CA  ")
    assert_not_nil cached, "second call (different whitespace/case) should hit cache"
    assert_equal "San Francisco", cached[:city]
  end

  test "does not cache nil results" do
    Rails.stubs(:cache).returns(ActiveSupport::Cache::MemoryStore.new)
    stub_google_maps_failure
    CiceroDistrictService.any_instance.stubs(:lookup_address).returns(nil)
    SfDistrictGis.stubs(:lookup).returns(nil)
    DistrictLookupService.stubs(:lookup_all).returns({})
    stub_nominatim_failure

    assert_nil AddressGeocodeService.geocode("definitely not a real address xyz123")

    # Confirm the failed result wasn't cached — a successful retry should work.
    stub_google_maps_success
    stub_district_lookups
    result = AddressGeocodeService.geocode("definitely not a real address xyz123")
    assert_not_nil result
  end

  # ── Cross-street normalization ──

  test "normalizes cross streets to proper format" do
    service = AddressGeocodeService.new
    assert_equal "Cumberland Street & Dolores Street, San Francisco, CA",
      service.send(:normalize_address, "Cumberland & Dolores, SF")
  end

  test "normalizes cross streets with and keyword" do
    service = AddressGeocodeService.new
    assert_equal "Market Street & Castro Street, San Francisco, CA",
      service.send(:normalize_address, "Market and Castro")
  end

  # ── Non-US address ──

  test "non-US address returns location without districts" do
    stub_google_maps_failure
    CiceroDistrictService.any_instance.stubs(:lookup_address).returns(nil)

    stub_nominatim_international_success

    result = AddressGeocodeService.geocode("10 Downing Street, London, UK")

    assert_not_nil result
    assert_equal "basic_geocoding", result[:source]
    assert_equal true, result[:is_international]
    assert_equal({}, result[:districts])
    assert_equal "GB", result[:country]
  end

  private

  def stub_google_maps_success
    google_response = stub(body: SAMPLE_GOOGLE_RESPONSE.to_json)
    Net::HTTP.any_instance.stubs(:request).with { |req|
      req.is_a?(Net::HTTP::Get) && req.path.include?("maps.googleapis.com")
    }.returns(google_response)

    # More reliable: stub at the service level
    AddressGeocodeService.any_instance.stubs(:geocode_via_google_maps).returns({
      lat: 37.7749, lng: -122.4194,
      address_1: "123 Main Street",
      city: "San Francisco",
      state: "California",
      county: "San Francisco County",
      country_code: "US"
    })
  end

  def stub_google_maps_failure
    AddressGeocodeService.any_instance.unstub(:geocode_via_google_maps)
    AddressGeocodeService.any_instance.stubs(:geocode_via_google_maps).returns(nil)
  end

  def stub_district_lookups
    CiceroDistrictService.any_instance.stubs(:lookup_coordinates).returns({
      districts: SAMPLE_DISTRICTS
    })
    SfDistrictGis.stubs(:lookup).returns({ district: 8, supervisor: "Rafael Mandelman" })
    DistrictLookupService.stubs(:lookup_all).returns({})
  end

  def stub_nominatim_sf_success
    AddressGeocodeService.any_instance.stubs(:geocode_via_nominatim).returns({
      lat: 37.7749, lon: -122.4194,
      address_1: "123 Main Street",
      city: "San Francisco",
      state: "California",
      county: "San Francisco",
      country_code: "us"
    })
  end

  def stub_nominatim_non_sf_success
    AddressGeocodeService.any_instance.stubs(:geocode_via_nominatim).returns({
      lat: 45.5155, lon: -122.6789,
      address_1: "456 Oak Ave",
      city: "Portland",
      state: "Oregon",
      county: "Multnomah",
      country_code: "us"
    })
  end

  def stub_nominatim_international_success
    AddressGeocodeService.any_instance.stubs(:geocode_via_nominatim).returns({
      lat: 51.5034, lon: -0.1276,
      address_1: "10 Downing Street",
      city: "London",
      state: "England",
      county: nil,
      country_code: "gb"
    })
  end

  def stub_nominatim_failure
    AddressGeocodeService.any_instance.stubs(:geocode_via_nominatim).returns(nil)
  end
end
