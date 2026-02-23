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
      scope_key: "state_exec", scope_value: "CA"
    )
    local_measure = BallotMeasure.create!(
      election: @election, identifier: "Local Measure X", title: "SF Local",
      scope_key: "local_exec", scope_value: "SAN FRANCISCO"
    )
    other_local = BallotMeasure.create!(
      election: @election, identifier: "Local Measure Y", title: "Oakland Local",
      scope_key: "local_exec", scope_value: "OAKLAND"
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
      scope_key: nil, scope_value: nil
    )
    scoped = BallotMeasure.create!(
      election: @election, identifier: "Scoped 1", title: "Only CA",
      scope_key: "state_exec", scope_value: "CA"
    )

    districts = { "state_exec" => "CA" }
    measures = BallotMeasure.for_user_ballot(@election, districts)

    assert_includes measures, unscoped
    assert_includes measures, scoped
  end

  test "for_user_ballot user without local_exec sees only state measures" do
    state_measure = BallotMeasure.create!(
      election: @election, identifier: "State Prop 2", title: "State Only",
      scope_key: "state_exec", scope_value: "CA"
    )
    local_measure = BallotMeasure.create!(
      election: @election, identifier: "Local Measure Z", title: "SF Only",
      scope_key: "local_exec", scope_value: "SAN FRANCISCO"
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
      scope_key: "state_exec", scope_value: "CA"
    )

    measures = BallotMeasure.for_user_ballot(@election, user)
    assert_includes measures, state_measure
  end
end
