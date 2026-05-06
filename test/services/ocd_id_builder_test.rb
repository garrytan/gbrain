require "test_helper"

class OcdIdBuilderTest < ActiveSupport::TestCase
  # ── Races ──

  test "SF Mayor (citywide) maps to place:san_francisco" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca_sf", district_type: "citywide", district_number: nil)
    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", ocd_id
  end

  test "SF Supervisor D5 maps to county:san_francisco/council_district:5" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca_sf", district_type: "supervisor", district_number: 5)
    assert_equal "ocd-division/country:us/state:ca/county:san_francisco/council_district:5", ocd_id
  end

  test "CA Assembly D17 maps to sldl:17" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca", district_type: "assembly", district_number: 17)
    assert_equal "ocd-division/country:us/state:ca/sldl:17", ocd_id
  end

  # ── for_race_with_base: SF consolidated city-county special case ──

  test "for_race_with_base SF supervisor converts place: to county: to match OCD CSV" do
    # When URL derivation gives place:san_francisco but the race is a supervisor
    # district, we must emit county:san_francisco/council_district:N to match the
    # authoritative OCD divisions CSV (which uses county form for SF BOS seats).
    ocd_id = OcdIdBuilder.for_race_with_base(
      ocd_id_base: "ocd-division/country:us/state:ca/place:san_francisco",
      district_type: "supervisor",
      district_number: 3
    )
    assert_equal "ocd-division/country:us/state:ca/county:san_francisco/council_district:3", ocd_id
  end

  test "for_race_with_base non-SF supervisor keeps county: form" do
    ocd_id = OcdIdBuilder.for_race_with_base(
      ocd_id_base: "ocd-division/country:us/state:ca/county:san_mateo",
      district_type: "supervisor",
      district_number: 2
    )
    assert_equal "ocd-division/country:us/state:ca/county:san_mateo/council_district:2", ocd_id
  end

  test "for_race_with_base SF mayor stays as place: (no conversion)" do
    # Only supervisor district types trigger the SF place → county conversion.
    # Citywide offices like Mayor should keep place:san_francisco.
    ocd_id = OcdIdBuilder.for_race_with_base(
      ocd_id_base: "ocd-division/country:us/state:ca/place:san_francisco",
      district_type: "citywide",
      district_number: nil
    )
    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", ocd_id
  end

  test "CA Senate D11 maps to sldu:11" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca", district_type: "senate", district_number: 11)
    assert_equal "ocd-division/country:us/state:ca/sldu:11", ocd_id
  end

  test "US Congress CA-11 maps to cd:11 with state:ca" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "us", district_type: "congressional", district_number: 11)
    assert_equal "ocd-division/country:us/state:ca/cd:11", ocd_id
  end

  test "CA statewide race maps to state:ca" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca", district_type: "citywide", district_number: nil)
    assert_equal "ocd-division/country:us/state:ca", ocd_id
  end

  test "BART D7 maps to special_district:bart/district:7" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca_sf", district_type: "bart", district_number: 7)
    assert_equal "ocd-division/country:us/state:ca/special_district:bart/district:7", ocd_id
  end

  test "School Board D2 maps to school_district:san_francisco_unified/district:2" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca_sf", district_type: "school_board", district_number: 2)
    assert_equal "ocd-division/country:us/state:ca/school_district:san_francisco_unified/district:2", ocd_id
  end

  test "DCCC returns nil" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca_sf", district_type: "dccc", district_number: nil)
    assert_nil ocd_id
  end

  test "national/US jurisdiction returns nil" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "us", district_type: "citywide", district_number: nil)
    assert_nil ocd_id
  end

  test "assembly without district_number falls back to jurisdiction base" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca", district_type: "assembly", district_number: nil)
    assert_equal "ocd-division/country:us/state:ca", ocd_id
  end

  test "supervisor without district_number falls back to jurisdiction base" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca_sf", district_type: "supervisor", district_number: nil)
    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", ocd_id
  end

  test "BART without district_number returns nil" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca_sf", district_type: "bart", district_number: nil)
    assert_nil ocd_id
  end

  test "blank jurisdiction_code returns nil" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "", district_type: "assembly", district_number: 17)
    assert_nil ocd_id
  end

  test "nil jurisdiction_code returns nil" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: nil, district_type: "assembly", district_number: 17)
    assert_nil ocd_id
  end

  test "Oakland citywide maps to place:oakland" do
    ocd_id = OcdIdBuilder.for_race(jurisdiction_code: "ca_oak", district_type: "citywide", district_number: nil)
    assert_equal "ocd-division/country:us/state:ca/place:oakland", ocd_id
  end

  # ── Ballot Measures ──

  test "CA state prop maps to state:ca" do
    ocd_id = OcdIdBuilder.for_ballot_measure(jurisdiction_code: "ca")
    assert_equal "ocd-division/country:us/state:ca", ocd_id
  end

  test "SF local measure maps to place:san_francisco" do
    ocd_id = OcdIdBuilder.for_ballot_measure(jurisdiction_code: "ca_sf")
    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", ocd_id
  end

  test "Oakland measure maps to place:oakland" do
    ocd_id = OcdIdBuilder.for_ballot_measure(jurisdiction_code: "ca_oak")
    assert_equal "ocd-division/country:us/state:ca/place:oakland", ocd_id
  end

  test "national measure returns nil" do
    ocd_id = OcdIdBuilder.for_ballot_measure(jurisdiction_code: "us")
    assert_nil ocd_id
  end

  # ── from_scope (legacy ballot measure backfill) ──

  test "from_scope state_exec maps to state OCD ID" do
    ocd_id = OcdIdBuilder.from_scope(scope_key: "state_exec", scope_value: "ca")
    assert_equal "ocd-division/country:us/state:ca", ocd_id
  end

  test "from_scope local_exec maps to place OCD ID" do
    ocd_id = OcdIdBuilder.from_scope(scope_key: "local_exec", scope_value: "San Francisco")
    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", ocd_id
  end

  test "from_scope national_exec maps to country" do
    ocd_id = OcdIdBuilder.from_scope(scope_key: "national_exec")
    assert_equal "ocd-division/country:us", ocd_id
  end

  test "from_scope blank key returns nil" do
    assert_nil OcdIdBuilder.from_scope(scope_key: nil)
    assert_nil OcdIdBuilder.from_scope(scope_key: "")
  end

  # ── from_cicero_districts (legacy user backfill) ──

  test "from_cicero_districts maps us_congress to cd OCD ID" do
    districts = { "us_congress" => "11" }
    ocd_ids = OcdIdBuilder.from_cicero_districts(districts, state: "California")
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/cd:11"
  end

  test "from_cicero_districts maps assembly to sldl OCD ID" do
    districts = { "ca_assembly" => "17" }
    ocd_ids = OcdIdBuilder.from_cicero_districts(districts, state: "ca")
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/sldl:17"
  end

  test "from_cicero_districts maps senate to sldu OCD ID" do
    districts = { "ca_senate" => "11" }
    ocd_ids = OcdIdBuilder.from_cicero_districts(districts, state: "California")
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/sldu:11"
  end

  test "from_cicero_districts maps sf_supervisor with SF city" do
    districts = { "sf_supervisor" => "5" }
    ocd_ids = OcdIdBuilder.from_cicero_districts(districts, city: "San Francisco", state: "California")
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/county:san_francisco/council_district:5"
  end

  test "from_cicero_districts skips sf_supervisor for non-SF city" do
    districts = { "sf_supervisor" => "5" }
    ocd_ids = OcdIdBuilder.from_cicero_districts(districts, city: "Oakland", state: "California")
    refute_includes ocd_ids, "ocd-division/country:us/state:ca/county:san_francisco/council_district:5"
  end

  # ── Full hierarchy emission (so legacy users match every level) ──

  test "from_cicero_districts always emits country and state" do
    ocd_ids = OcdIdBuilder.from_cicero_districts({ "us_congress" => "11" }, state: "California")
    assert_includes ocd_ids, "ocd-division/country:us"
    assert_includes ocd_ids, "ocd-division/country:us/state:ca"
  end

  test "from_cicero_districts emits SF county + place when city is San Francisco" do
    ocd_ids = OcdIdBuilder.from_cicero_districts({ "sf_supervisor" => "8" },
      city: "San Francisco", state: "California")
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/place:san_francisco"
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/county:san_francisco"
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/county:san_francisco/council_district:8"
  end

  test "from_cicero_districts uses passed county when present" do
    ocd_ids = OcdIdBuilder.from_cicero_districts({ "ca_assembly" => "17" },
      city: "Oakland", state: "California", county: "Alameda County")
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/county:alameda"
  end

  test "from_cicero_districts handles bare legacy keys (assembly/senate/congressional/supervisor)" do
    districts = {
      "assembly"     => "17",
      "senate"       => "11",
      "congressional" => "11",
      "supervisor"   => "8",
    }
    ocd_ids = OcdIdBuilder.from_cicero_districts(districts,
      city: "San Francisco", state: "California")
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/sldl:17"
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/sldu:11"
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/cd:11"
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/county:san_francisco/council_district:8"
  end

  test "from_cicero_districts emits parent hierarchy when Cicero returns no districts" do
    # Real-world failure mode: Cicero returns empty districts for addresses
    # outside SF (verified live for Oakland + Santa Clara). Without this
    # fallback the matcher gave up and showed every race in the DB. With
    # city/county/state from Google we can still scope to place + county
    # + state + national.
    ocd_ids = OcdIdBuilder.from_cicero_districts({},
      city: "Oakland", state: "California", county: "Alameda County")

    assert_includes ocd_ids, "ocd-division/country:us"
    assert_includes ocd_ids, "ocd-division/country:us/state:ca"
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/place:oakland"
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/county:alameda"
  end

  test "from_cicero_districts returns empty when state cannot be resolved even with city" do
    # Without a state we have no anchor — return empty.
    assert_equal [], OcdIdBuilder.from_cicero_districts({},
      city: "Oakland", county: "Alameda County")
  end

  test "from_cicero_districts ignores nil values" do
    districts = { "us_congress" => "11", "ca_senate" => nil, "ca_assembly" => "" }
    ocd_ids = OcdIdBuilder.from_cicero_districts(districts, state: "California")
    assert_includes ocd_ids, "ocd-division/country:us/state:ca/cd:11"
    refute(ocd_ids.any? { |id| id.include?("sldu:") })
    refute(ocd_ids.any? { |id| id.include?("sldl:") })
  end

  test "from_cicero_districts returns empty for blank districts" do
    assert_equal [], OcdIdBuilder.from_cicero_districts(nil)
    assert_equal [], OcdIdBuilder.from_cicero_districts({})
  end

  test "from_cicero_districts returns empty when state cannot be resolved" do
    districts = { "us_congress" => "11" }
    assert_equal [], OcdIdBuilder.from_cicero_districts(districts, state: nil)
  end

  test "from_cicero_districts deduplicates results" do
    districts = { "us_senate" => "1", "state_exec" => "Governor" }
    ocd_ids = OcdIdBuilder.from_cicero_districts(districts, state: "California")
    # Both map to state:ca — should appear only once
    assert_equal ocd_ids, ocd_ids.uniq
  end

  # ── normalize_state_code ──

  test "normalize_state_code resolves full state name" do
    assert_equal "ca", OcdIdBuilder.normalize_state_code("California")
    assert_equal "ny", OcdIdBuilder.normalize_state_code("New York")
  end

  test "normalize_state_code passes through 2-letter codes" do
    assert_equal "ca", OcdIdBuilder.normalize_state_code("ca")
    assert_equal "tx", OcdIdBuilder.normalize_state_code("TX")
  end

  test "normalize_state_code falls back to district keys" do
    assert_equal "ny", OcdIdBuilder.normalize_state_code(nil, { "ny_assembly" => "1" })
  end
end
