require "test_helper"

class SyncModeResolverTest < ActiveSupport::TestCase
  # ── resolve ──

  test "returns :idle when no election exists" do
    Election.stubs(:upcoming).returns(Election.none)
    assert_equal :idle, SyncModeResolver.resolve
  end

  test "returns :normal when election is 46+ days away" do
    election = elections(:november_2026)
    election.stubs(:date).returns(Date.current + 60)
    assert_equal :normal, SyncModeResolver.resolve(election)
  end

  test "returns :pre_election when election is 1-45 days away" do
    election = elections(:november_2026)
    election.stubs(:date).returns(Date.current + 30)
    assert_equal :pre_election, SyncModeResolver.resolve(election)
  end

  test "returns :pre_election at 45 days" do
    election = elections(:november_2026)
    election.stubs(:date).returns(Date.current + 45)
    assert_equal :pre_election, SyncModeResolver.resolve(election)
  end

  test "returns :election_day when election is today" do
    election = elections(:november_2026)
    election.stubs(:date).returns(Date.current)
    assert_equal :election_day, SyncModeResolver.resolve(election)
  end

  test "returns :counting when 1-14 days after election" do
    election = elections(:november_2024)
    election.stubs(:date).returns(Date.current - 7)
    assert_equal :counting, SyncModeResolver.resolve(election)
  end

  test "returns :counting at 14 days after election" do
    election = elections(:november_2024)
    election.stubs(:date).returns(Date.current - 14)
    assert_equal :counting, SyncModeResolver.resolve(election)
  end

  test "returns :certified when more than 14 days after election" do
    election = elections(:november_2024)
    election.stubs(:date).returns(Date.current - 30)
    assert_equal :certified, SyncModeResolver.resolve(election)
  end

  # ── should_sync? ──

  test "vote_smart syncs in normal and pre_election modes" do
    assert SyncModeResolver.should_sync?(:vote_smart, :normal)
    assert SyncModeResolver.should_sync?(:vote_smart, :pre_election)
    refute SyncModeResolver.should_sync?(:vote_smart, :election_day)
    refute SyncModeResolver.should_sync?(:vote_smart, :counting)
    refute SyncModeResolver.should_sync?(:vote_smart, :certified)
  end

  test "ca_sos syncs in pre_election through certified modes" do
    refute SyncModeResolver.should_sync?(:ca_sos, :normal)
    assert SyncModeResolver.should_sync?(:ca_sos, :pre_election)
    assert SyncModeResolver.should_sync?(:ca_sos, :election_day)
    assert SyncModeResolver.should_sync?(:ca_sos, :counting)
    assert SyncModeResolver.should_sync?(:ca_sos, :certified)
  end

  test "sf_elections syncs in normal and pre_election modes" do
    assert SyncModeResolver.should_sync?(:sf_elections, :normal)
    assert SyncModeResolver.should_sync?(:sf_elections, :pre_election)
    refute SyncModeResolver.should_sync?(:sf_elections, :election_day)
    refute SyncModeResolver.should_sync?(:sf_elections, :counting)
    refute SyncModeResolver.should_sync?(:sf_elections, :certified)
  end

  test "should_sync? returns false for idle mode" do
    refute SyncModeResolver.should_sync?(:vote_smart, :idle)
    refute SyncModeResolver.should_sync?(:ca_sos, :idle)
    refute SyncModeResolver.should_sync?(:sf_elections, :idle)
  end

  test "should_sync? returns false for unknown source" do
    refute SyncModeResolver.should_sync?(:unknown, :normal)
  end
end
