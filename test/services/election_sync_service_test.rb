require "test_helper"

class ElectionSyncServiceTest < ActiveSupport::TestCase
  include ApiFixtureHelpers

  setup do
    @election = elections(:november_2026)
  end

  # ── idle mode ──

  test "returns early in idle mode" do
    service = ElectionSyncService.new(mode: :idle, election: @election)
    stats = service.run

    assert_equal 0, stats[:vote_smart]
    assert_equal 0, stats[:ca_sos]
    assert_equal 0, stats[:sf_elections]
    assert_equal 0, stats[:errors]
  end

  # ── sync_vote_smart ──

  test "skips vote_smart when no API key configured" do
    VoteSmartService.any_instance.stubs(:configured?).returns(false)
    service = ElectionSyncService.new(mode: :normal, election: @election)
    stats = service.run

    assert_equal 0, stats[:vote_smart]
  end

  test "refreshes ratings for persons with vote_smart_id" do
    person = people(:daniel_lurie)
    person.update!(vote_smart_id: 12345)

    ratings = [
      { sig_name: "Sierra Club", rating: "85", timespan: "2024", category: "Environment" }
    ]
    VoteSmartService.any_instance.stubs(:configured?).returns(true)
    VoteSmartService.any_instance.stubs(:fetch_candidate_ratings).with(12345).returns(ratings)

    service = ElectionSyncService.new(mode: :normal, election: @election)
    stats = service.run

    assert_equal 1, stats[:vote_smart]
    person.reload
    assert_equal 1, person.interest_group_ratings.length
    assert_equal "Sierra Club", person.interest_group_ratings.first["sig_name"]
  end

  # ── sync_ca_sos ──

  test "skips ca_sos when no active election data" do
    CaSosService.any_instance.stubs(:fetch_status).returns({ reporting_pct: nil })
    service = ElectionSyncService.new(mode: :pre_election, election: @election)
    stats = service.run

    assert_equal 0, stats[:ca_sos]
  end

  test "syncs ca_sos measures when reporting" do
    CaSosService.any_instance.stubs(:fetch_status).returns({ reporting_pct: 50.0 })
    CaSosService.any_instance.stubs(:fetch_sf_measures).returns([
      { number: "Z", name: "Housing Bond", yes_votes: 100, no_votes: 50, yes_pct: 66.7, no_pct: 33.3 }
    ])

    service = ElectionSyncService.new(mode: :pre_election, election: @election)
    stats = service.run

    assert_equal 1, stats[:ca_sos]
    measure = @election.ballot_measures.find_by(identifier: "Prop Z")
    assert_not_nil measure
    assert_equal "Housing Bond", measure.title
    assert_equal 100, measure.yes_votes
  end

  # ── sync_sf_elections ──

  test "syncs sf_elections ballot props" do
    SfElectionsService.any_instance.stubs(:fetch_ballot_props).returns([
      { letter: "K", title: "Transit Tax", passed: true, yes_votes: 200, no_votes: 100,
        yes_pct: 66.7, no_pct: 33.3, kind: "bond", placed_by: "supervisors" }
    ])

    service = ElectionSyncService.new(mode: :normal, election: @election)
    stats = service.run

    assert_equal 1, stats[:sf_elections]
    measure = @election.ballot_measures.find_by(identifier: "Prop K")
    assert_not_nil measure
    assert_equal "Transit Tax", measure.title
    assert_equal "passed", measure.result
  end

  # ── error handling ──

  test "records errors without crashing" do
    CaSosService.any_instance.stubs(:fetch_status).raises(StandardError, "API down")
    VoteSmartService.any_instance.stubs(:configured?).returns(false)
    SfElectionsService.any_instance.stubs(:fetch_ballot_props).returns([])
    service = ElectionSyncService.new(mode: :pre_election, election: @election)
    stats = service.run

    assert_equal 1, stats[:errors]
  end

  # ── last_synced_at ──

  test "updates last_synced_at on completion" do
    service = ElectionSyncService.new(mode: :normal, election: @election)
    service.run

    @election.reload
    assert_not_nil @election.last_synced_at
    assert_in_delta Time.current, @election.last_synced_at, 5
  end

  # ── mode override ──

  test "uses provided mode instead of auto-detecting" do
    service = ElectionSyncService.new(mode: :election_day, election: @election)
    assert_equal :election_day, service.mode
  end
end
