require "test_helper"

class BallotMeasureTest < ActiveSupport::TestCase
  setup do
    @election = elections(:november_2026)
  end

  # ── Status validation ──

  test "valid statuses are accepted" do
    measure = BallotMeasure.new(election: @election, identifier: "Prop Z", title: "Test")
    BallotMeasure::STATUSES.each do |status|
      measure.status = status
      assert measure.valid?, "Expected '#{status}' to be valid"
    end
  end

  test "invalid status is rejected" do
    measure = BallotMeasure.new(election: @election, identifier: "Prop Z", title: "Test", status: "bogus")
    assert_not measure.valid?
    assert measure.errors[:status].any?
  end

  test "nil status is allowed" do
    measure = BallotMeasure.new(election: @election, identifier: "Prop Z", title: "Test", status: nil)
    assert measure.valid?
  end

  # ── for_user_ballot scope ──

  test "for_user_ballot returns all measures when no user" do
    measures = BallotMeasure.for_user_ballot(@election, nil)
    assert_equal @election.ballot_measures.by_identifier.count, measures.count
  end

  test "for_user_ballot returns scoped measures for user with matching districts" do
    # Create state-level and local measures
    state_measure = BallotMeasure.create!(
      election: @election, identifier: "State Prop 1", title: "State Measure",
      scope_key: "state_exec", scope_value: "CA", verified: true
    )
    local_measure = BallotMeasure.create!(
      election: @election, identifier: "Local Measure X", title: "SF Local",
      scope_key: "local_exec", scope_value: "SAN FRANCISCO", verified: true
    )
    other_local = BallotMeasure.create!(
      election: @election, identifier: "Local Measure Y", title: "Oakland Local",
      scope_key: "local_exec", scope_value: "OAKLAND", verified: true
    )

    # User with SF districts sees state + SF local, not Oakland
    districts = { "state_exec" => "CA", "local_exec" => "SAN FRANCISCO" }
    measures = BallotMeasure.for_user_ballot(@election, districts)

    assert_includes measures, state_measure
    assert_includes measures, local_measure
    assert_not_includes measures, other_local
  end

  test "for_user_ballot includes unscoped measures for everyone" do
    unscoped = BallotMeasure.create!(
      election: @election, identifier: "Unscoped 1", title: "Shows to all",
      scope_key: nil, scope_value: nil, verified: true
    )
    scoped = BallotMeasure.create!(
      election: @election, identifier: "Scoped 1", title: "Only CA",
      scope_key: "state_exec", scope_value: "CA", verified: true
    )

    districts = { "state_exec" => "CA" }
    measures = BallotMeasure.for_user_ballot(@election, districts)

    assert_includes measures, unscoped
    assert_includes measures, scoped
  end

  test "for_user_ballot user without local_exec sees only state measures" do
    state_measure = BallotMeasure.create!(
      election: @election, identifier: "State Prop 2", title: "State Only",
      scope_key: "state_exec", scope_value: "CA", verified: true
    )
    local_measure = BallotMeasure.create!(
      election: @election, identifier: "Local Measure Z", title: "SF Only",
      scope_key: "local_exec", scope_value: "SAN FRANCISCO", verified: true
    )

    # User with only state_exec, no local_exec
    districts = { "state_exec" => "CA" }
    measures = BallotMeasure.for_user_ballot(@election, districts)

    assert_includes measures, state_measure
    assert_not_includes measures, local_measure
  end

  test "for_user_ballot accepts a user object with districts" do
    user = users(:admin_user)
    user.stubs(:districts).returns({ "state_exec" => "CA", "local_exec" => "SAN FRANCISCO" })

    state_measure = BallotMeasure.create!(
      election: @election, identifier: "User Prop 1", title: "Via User",
      scope_key: "state_exec", scope_value: "CA", verified: true
    )

    measures = BallotMeasure.for_user_ballot(@election, user)
    assert_includes measures, state_measure
  end

  # ── OCD ID matching ──

  test "for_user_ballot matches measures by ocd_id" do
    ca_measure = BallotMeasure.create!(
      election: @election, identifier: "OCD Prop 1", title: "CA State",
      ocd_id: "ocd-division/country:us/state:ca", verified: true
    )
    sf_measure = BallotMeasure.create!(
      election: @election, identifier: "OCD Measure A", title: "SF Local",
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco", verified: true
    )
    oakland_measure = BallotMeasure.create!(
      election: @election, identifier: "OCD Measure B", title: "Oakland Local",
      ocd_id: "ocd-division/country:us/state:ca/place:oakland", verified: true
    )

    ocd_ids = [
      "ocd-division/country:us/state:ca",
      "ocd-division/country:us/state:ca/place:san_francisco"
    ]
    measures = BallotMeasure.for_user_ballot(@election, ocd_ids)

    assert_includes measures, ca_measure
    assert_includes measures, sf_measure
    refute_includes measures, oakland_measure
  end

  test "for_user_ballot includes unscoped measures with ocd_id matching" do
    unscoped = BallotMeasure.create!(
      election: @election, identifier: "OCD Unscoped", title: "National",
      ocd_id: nil, scope_key: nil, verified: true
    )
    scoped = BallotMeasure.create!(
      election: @election, identifier: "OCD Scoped", title: "CA Only",
      ocd_id: "ocd-division/country:us/state:ca", verified: true
    )

    ocd_ids = ["ocd-division/country:us/state:ca"]
    measures = BallotMeasure.for_user_ballot(@election, ocd_ids)

    assert_includes measures, unscoped
    assert_includes measures, scoped
  end

  test "for_user_ballot derives ocd_ids from districts when user.ocd_ids is empty" do
    # Production scenario: user has districts saved (legacy geocode) but
    # ocd_ids is empty. The matcher should derive on the fly.
    user = users(:admin_user)
    user.update_columns(
      ocd_ids: [],
      districts: { "sf_supervisor" => "8" },
      city: "San Francisco",
      state: "California",
      county: "San Francisco County"
    )

    sf_measure = BallotMeasure.create!(
      election: @election, identifier: "Derive SF", title: "SF Only",
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco", verified: true
    )
    oakland_measure = BallotMeasure.create!(
      election: @election, identifier: "Derive OAK", title: "Oakland Only",
      ocd_id: "ocd-division/country:us/state:ca/place:oakland", verified: true
    )

    measures = BallotMeasure.for_user_ballot(@election, user)
    assert_includes measures, sf_measure, "SF measure should match derived OCD"
    refute_includes measures, oakland_measure, "Oakland measure must not appear for SF voter"
  end

  test "for_user_ballot with user ocd_ids" do
    user = users(:admin_user)
    user.update_columns(ocd_ids: ["ocd-division/country:us/state:ca"])

    ca_measure = BallotMeasure.create!(
      election: @election, identifier: "User OCD 1", title: "CA Measure",
      ocd_id: "ocd-division/country:us/state:ca", verified: true
    )

    measures = BallotMeasure.for_user_ballot(@election, user)
    assert_includes measures, ca_measure
  end

  # ── display_identifier ──

  test "display_identifier returns nil when identifier equals title" do
    measure = BallotMeasure.new(election: @election, identifier: "Same Text", title: "Same Text")
    assert_nil measure.display_identifier
  end

  test "display_identifier returns identifier when different from title" do
    measure = BallotMeasure.new(election: @election, identifier: "Prop A", title: "Housing Bond")
    assert_equal "Prop A", measure.display_identifier
  end

  # ── to_s ──

  test "to_s includes identifier and title when different" do
    measure = BallotMeasure.new(election: @election, identifier: "Prop A", title: "Housing Bond")
    assert_equal "Prop A: Housing Bond", measure.to_s
  end

  test "to_s returns just title when identifier matches title" do
    measure = BallotMeasure.new(election: @election, identifier: "Housing Bond", title: "Housing Bond")
    assert_equal "Housing Bond", measure.to_s
  end

  # ── summary_for_chat ──

  test "summary_for_chat includes summary when present" do
    measure = ballot_measures(:prop_a_2024)
    chat = measure.summary_for_chat

    assert_includes chat, measure.summary
  end

  test "summary_for_chat lists YES and NO endorser orgs" do
    measure = ballot_measures(:prop_a_2024)
    measure.update!(endorsements: [
      { "org_id" => 1, "org_name" => "GrowSF", "position" => "yes" },
      { "org_id" => 2, "org_name" => "SPUR",   "position" => "no"  }
    ])

    chat = measure.summary_for_chat

    assert_includes chat, "YES: GrowSF"
    assert_includes chat, "NO: SPUR"
  end

  # ── endorsement_orgs_for ──

  test "endorsement_orgs_for returns yes orgs only when asked" do
    measure = ballot_measures(:prop_a_2024)
    measure.update!(endorsements: [
      { "org_id" => 1, "org_name" => "GrowSF", "position" => "yes" },
      { "org_id" => 2, "org_name" => "SPUR",   "position" => "no"  }
    ])

    assert_equal ["GrowSF"], measure.endorsement_orgs_for("yes")
    assert_equal ["SPUR"],   measure.endorsement_orgs_for("no")
  end

  test "endorsement_orgs_for returns empty when no endorsements" do
    measure = ballot_measures(:prop_d_2024)
    measure.update!(endorsements: [])

    assert_empty measure.endorsement_orgs_for("yes")
    assert_empty measure.endorsement_orgs_for("no")
  end
end
