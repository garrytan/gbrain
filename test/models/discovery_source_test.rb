require "test_helper"

class DiscoverySourceTest < ActiveSupport::TestCase
  test "validates url presence" do
    source = DiscoverySource.new(source_type: "ballotpedia", status: "active")
    assert_not source.valid?
    assert source.errors[:url].present?
  end

  test "validates url uniqueness" do
    DiscoverySource.create!(url: "https://ballotpedia.org/test", source_type: "ballotpedia", status: "active")
    dupe = DiscoverySource.new(url: "https://ballotpedia.org/test", source_type: "ballotpedia", status: "active")
    assert_not dupe.valid?
    assert dupe.errors[:url].present?
  end

  test "validates source_type inclusion" do
    source = DiscoverySource.new(url: "https://example.com", source_type: "invalid", status: "active")
    assert_not source.valid?
    assert source.errors[:source_type].present?
  end

  test "validates status inclusion" do
    source = DiscoverySource.new(url: "https://example.com", source_type: "ballotpedia", status: "bogus")
    assert_not source.valid?
    assert source.errors[:status].present?
  end

  test "active scope returns only active sources" do
    active = DiscoverySource.create!(url: "https://a.com", source_type: "ballotpedia", status: "active")
    DiscoverySource.create!(url: "https://b.com", source_type: "ballotpedia", status: "inactive")

    assert_includes DiscoverySource.active, active
    assert_equal 1, DiscoverySource.active.count
  end

  test "due_for_check returns sources not checked in 3 days" do
    recent = DiscoverySource.create!(url: "https://recent.com", source_type: "vote_smart", status: "active", last_checked_at: 1.day.ago)
    stale = DiscoverySource.create!(url: "https://stale.com", source_type: "vote_smart", status: "active", last_checked_at: 4.days.ago)
    never = DiscoverySource.create!(url: "https://never.com", source_type: "vote_smart", status: "active", last_checked_at: nil)

    due = DiscoverySource.due_for_check
    assert_not_includes due, recent
    assert_includes due, stale
    assert_includes due, never
  end

  test "checked! updates last_checked_at and merges metadata" do
    source = DiscoverySource.create!(url: "https://test.com", source_type: "ca_sos", status: "active", metadata: { "original" => true })
    source.checked!(new_key: "value")

    source.reload
    assert_not_nil source.last_checked_at
    assert_equal true, source.metadata["original"]
    assert_equal "value", source.metadata["new_key"]
  end

  test "error! sets status and records error message" do
    source = DiscoverySource.create!(url: "https://test.com", source_type: "sf_soda", status: "active")
    source.error!("Connection refused")

    source.reload
    assert_equal "error", source.status
    assert_equal "Connection refused", source.metadata["last_error"]
    assert source.metadata["error_at"].present?
  end
end
