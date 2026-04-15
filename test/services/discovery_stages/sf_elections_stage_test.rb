require "test_helper"

# Regression test for the nil-election guard added to DiscoveryStages::Base callers.
# Same pattern used in CaSosStage and VoteSmartStage — testing one covers all three.
class DiscoveryStages::SfElectionsStageTest < ActiveSupport::TestCase
  test "execute skips gracefully when election is out of window" do
    stage = DiscoveryStages::SfElectionsStage.new(year: 2020, states: ["CA"], verbose: false)

    # Stub find_or_create_election_for_year to simulate import_election returning nil
    # (which happens when the year filter rejects a historical/premature year).
    stage.stubs(:find_or_create_election_for_year).returns(nil)

    # Service should never be called when election is nil — if the guard is broken,
    # this assertion will catch it.
    SfElectionsService.any_instance.expects(:fetch_ballot_props).never

    # execute is private — dispatch via send. Capture stats to verify the skip path.
    stage.send(:execute)

    stats = stage.instance_variable_get(:@stats)
    assert_equal "ok", stats[:status]
    assert_match(/out of window/, stats[:summary])
  end
end
