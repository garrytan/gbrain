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

  test "endorsed_candidate returns endorsed candidacy" do
    race = races(:sf_mayor_2026)
    endorsed = race.endorsed_candidate
    assert_not_nil endorsed
    assert_equal "Daniel Lurie", endorsed.person.name
    assert endorsed.endorsed?
  end

  test "endorsed_candidate returns nil when no endorsement" do
    race = races(:sf_mayor_2022)
    assert_nil race.endorsed_candidate
  end
end
