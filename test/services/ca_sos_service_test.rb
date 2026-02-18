require "test_helper"

class CaSosServiceTest < ActiveSupport::TestCase
  include ApiFixtureHelpers

  setup do
    @service = CaSosService.new
  end

  # ── fetch_status ──

  test "parses status with statewide and SF data" do
    fixture = load_election_fixture("ca_sos/status.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_status

    assert_equal 100.0, result[:reporting_pct]
    assert_equal 18399, result[:precincts_reporting]
    assert_equal 18399, result[:precincts_total]
    assert_equal 14592215, result[:voter_turnout]
    assert_equal 65.8, result[:voter_turnout_pct]
    assert_includes result[:last_updated], "December 5, 2024"

    # SF-specific fields
    assert_equal 100.0, result[:sf_reporting_pct]
    assert_equal 579, result[:sf_precincts_reporting]
    assert_equal 579, result[:sf_precincts_total]
  end

  test "returns nil reporting_pct on network error" do
    @service.stubs(:http_get).raises(Net::ReadTimeout)

    result = @service.fetch_status
    assert_nil result[:reporting_pct]
  end

  test "returns nil reporting_pct for empty response" do
    @service.stubs(:http_get).returns({})

    result = @service.fetch_status
    assert_nil result[:reporting_pct]
  end

  # ── fetch_ballot_measures ──

  test "parses statewide ballot measures with string-to-number casting" do
    fixture = load_election_fixture("ca_sos/ballot_measures_2024.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_ballot_measures

    assert result.is_a?(Array)
    assert_equal 3, result.length

    prop2 = result.find { |m| m[:number] == "2" }
    assert_not_nil prop2
    assert_includes prop2[:name], "Public School"
    assert_equal 8234891, prop2[:yes_votes]
    assert_equal 59.1, prop2[:yes_pct]
    assert_equal 5694322, prop2[:no_votes]
    assert_equal 40.9, prop2[:no_pct]

    # Verify all numeric strings were cast
    result.each do |m|
      assert m[:yes_votes].is_a?(Integer), "yes_votes should be Integer, got #{m[:yes_votes].class}"
      assert m[:no_votes].is_a?(Integer), "no_votes should be Integer, got #{m[:no_votes].class}"
      assert m[:yes_pct].is_a?(Float), "yes_pct should be Float, got #{m[:yes_pct].class}"
      assert m[:no_pct].is_a?(Float), "no_pct should be Float, got #{m[:no_pct].class}"
    end
  end

  test "returns empty array for error/empty response" do
    fixture = load_election_fixture("ca_sos/error_response.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_ballot_measures
    assert_equal [], result
  end

  test "returns empty array on network error" do
    @service.stubs(:http_get).raises(SocketError)

    result = @service.fetch_ballot_measures
    assert_equal [], result
  end

  # ── fetch_sf_measures ──

  test "parses SF-specific ballot measures" do
    fixture = load_election_fixture("ca_sos/sf_measures_2024.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_sf_measures

    assert result.is_a?(Array)
    assert_equal 2, result.length

    prop_a = result.find { |m| m[:number] == "A" }
    assert_not_nil prop_a
    assert_includes prop_a[:name], "Affordable Housing"
    assert_equal 271350, prop_a[:yes_votes]
    assert_equal 73.2, prop_a[:yes_pct]
  end
end
