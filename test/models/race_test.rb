require "test_helper"

class RaceTest < ActiveSupport::TestCase
  test "for_user_ballot returns all races when user is nil" do
    election = elections(:november_2026)
    races = Race.for_user_ballot(election, nil)
    assert_equal election.races.count, races.count
  end

  test "for_user_ballot returns all races when user has no districts" do
    user = users(:one)
    user.update_columns(districts: {})
    election = elections(:november_2026)
    races = Race.for_user_ballot(election, user)
    assert_equal election.races.count, races.count
  end

  test "for_user_ballot returns all races when user districts are blank" do
    user = users(:one)
    user.update_columns(districts: nil)
    election = elections(:november_2026)
    races = Race.for_user_ballot(election, user)
    assert_equal election.races.count, races.count
  end

  test "for_user_ballot filters with Cicero-style keys" do
    user = users(:one)
    # Cicero stores "sf_supervisor", District model uses "supervisor"
    user.update_columns(districts: { "sf_supervisor" => "6" })
    election = elections(:november_2026)
    races = Race.for_user_ballot(election, user)

    # Should include citywide (mayor) + district 6, but not district 8
    assert_includes races, races(:sf_mayor_2026)
    assert_includes races, races(:sf_d6_2026)
    refute_includes races, races(:sf_d8_2026)
  end

  test "for_user_ballot filters with plain District-style keys" do
    user = users(:one)
    user.update_columns(districts: { "supervisor" => "8" })
    election = elections(:november_2026)
    races = Race.for_user_ballot(election, user)

    assert_includes races, races(:sf_mayor_2026)
    assert_includes races, races(:sf_d8_2026)
    refute_includes races, races(:sf_d6_2026)
  end

  test "for_user_ballot ignores unknown district keys" do
    user = users(:one)
    user.update_columns(districts: { "galactic_sector" => "7" })
    election = elections(:november_2026)
    races = Race.for_user_ballot(election, user)

    # Unknown keys are skipped — returns all races
    assert_equal election.races.count, races.count
  end

  # ── OCD ID matching ──

  test "for_user_ballot matches races by ocd_id" do
    user = users(:one)
    user.update_columns(
      ocd_ids: [
        "ocd-division/country:us/state:ca/place:san_francisco",
        "ocd-division/country:us/state:ca/county:san_francisco/council_district:6"
      ],
      districts: {}
    )
    election = elections(:november_2026)
    races = Race.for_user_ballot(election, user)

    assert_includes races, races(:sf_mayor_2026)
    assert_includes races, races(:sf_d6_2026)
    refute_includes races, races(:sf_d8_2026)
  end

  test "for_user_ballot accepts ocd_ids from geocode result hash" do
    election = elections(:november_2026)
    result = {
      ocd_ids: [
        "ocd-division/country:us/state:ca/place:san_francisco",
        "ocd-division/country:us/state:ca/county:san_francisco/council_district:8"
      ],
      districts: {}
    }
    races = Race.for_user_ballot(election, result)

    assert_includes races, races(:sf_mayor_2026)
    assert_includes races, races(:sf_d8_2026)
    refute_includes races, races(:sf_d6_2026)
  end

  test "for_user_ballot accepts raw array of ocd_ids" do
    election = elections(:november_2026)
    ocd_ids = ["ocd-division/country:us/state:ca/county:san_francisco/council_district:6"]
    races = Race.for_user_ballot(election, ocd_ids)

    assert_includes races, races(:sf_d6_2026)
    refute_includes races, races(:sf_d8_2026)
  end

  test "for_user_ballot derives ocd_ids from districts when user.ocd_ids is empty" do
    # The production scenario: user was geocoded before the ocd_ids column
    # was wired up, so districts is populated but ocd_ids is empty. The
    # matcher should derive OCD IDs from districts on the fly so the user
    # still gets a properly-scoped ballot (not the over-broad legacy
    # fallback that was treating SF users as un-scoped).
    user = users(:one)
    user.update_columns(
      ocd_ids: [],
      districts: { "sf_supervisor" => "8" },
      city: "San Francisco",
      state: "California",
      county: "San Francisco County"
    )
    election = elections(:november_2026)
    races = Race.for_user_ballot(election, user)

    assert_includes races, races(:sf_mayor_2026), "SF citywide race should be on the ballot"
    assert_includes races, races(:sf_d8_2026),    "SF Supervisor 8 race should be on the ballot"
    refute_includes races, races(:sf_d6_2026),    "Supervisor 6 race must not appear for an SF Sup 8 voter"
  end

  test "for_user_ballot derives ocd_ids from a Hash with districts" do
    election = elections(:november_2026)
    ctx = {
      ocd_ids: [],
      districts: { "sf_supervisor" => "6" },
      city: "San Francisco",
      state: "California"
    }
    races = Race.for_user_ballot(election, ctx)

    assert_includes races, races(:sf_d6_2026)
    refute_includes races, races(:sf_d8_2026)
  end

  test "for_user_ballot falls back to legacy for races without ocd_id" do
    races(:sf_mayor_2026).update_columns(ocd_id: nil)

    user = users(:one)
    user.update_columns(
      ocd_ids: ["ocd-division/country:us/state:ca/county:san_francisco/council_district:6"],
      districts: { "sf_supervisor" => "6" }
    )
    election = elections(:november_2026)
    result = Race.for_user_ballot(election, user)

    assert_includes result, races(:sf_d6_2026)
    assert_includes result, races(:sf_mayor_2026)
    refute_includes result, races(:sf_d8_2026)
  end

  # ── to_s ──

  test "to_s appends district when name is generic" do
    race = Race.new(name: "Board of Supervisors", district_number: 6)
    assert_equal "Board of Supervisors - District 6", race.to_s
  end

  test "to_s does not double-append when name already contains District" do
    race = Race.new(name: "Supervisor District 6", district_number: 6)
    assert_equal "Supervisor District 6", race.to_s
  end

  test "to_s returns plain name when no district_number" do
    race = Race.new(name: "Mayor", district_number: nil)
    assert_equal "Mayor", race.to_s
  end

  test "to_s does not match Redistricting as District" do
    race = Race.new(name: "Redistricting Commission", district_number: 3)
    assert_equal "Redistricting Commission - District 3", race.to_s
  end

  # ── for_user_ballot excludes unverified ──

  test "for_user_ballot excludes unverified races" do
    election = elections(:november_2026)
    unverified = election.races.create!(
      name: "Unverified Test Race",
      jurisdiction: "San Francisco",
      verified: false,
      office: offices(:sf_mayor)
    )

    races = Race.for_user_ballot(election, nil)
    refute_includes races, unverified
  ensure
    unverified&.destroy
  end

  # ── state_group / place_group (OCD-based grouping) ──

  test "state_group returns California for CA OCD ID" do
    race = Race.new(ocd_id: "ocd-division/country:us/state:ca/sldl:17")
    assert_equal "California", race.state_group
  end

  test "state_group returns United States for federal OCD ID without state" do
    race = Race.new(ocd_id: "ocd-division/country:us")
    assert_equal "United States", race.state_group
  end

  test "state_group returns jurisdiction when no OCD ID" do
    race = Race.new(ocd_id: nil, jurisdiction: "San Francisco")
    assert_equal "San Francisco", race.state_group
  end

  test "state_group returns Other when no OCD ID and no jurisdiction" do
    race = Race.new(ocd_id: nil, jurisdiction: nil)
    assert_equal "Other", race.state_group
  end

  test "place_group returns San Francisco for SF OCD ID" do
    race = Race.new(ocd_id: "ocd-division/country:us/state:ca/place:san_francisco")
    assert_equal "San Francisco", race.place_group
  end

  test "place_group returns San Francisco for county-based OCD ID" do
    race = Race.new(ocd_id: "ocd-division/country:us/state:ca/county:san_francisco/council_district:2")
    assert_equal "San Francisco", race.place_group
  end

  test "place_group returns nil for state-level OCD ID" do
    race = Race.new(ocd_id: "ocd-division/country:us/state:ca/sldl:17")
    assert_nil race.place_group
  end
end
