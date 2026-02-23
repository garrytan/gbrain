require "test_helper"

class SfElectionsServiceTest < ActiveSupport::TestCase
  include ApiFixtureHelpers

  setup do
    @service = SfElectionsService.new
  end

  # ── fetch_ballot_props ──

  test "parses ballot props with correct type conversions" do
    fixture = load_election_fixture("sf_elections/ballot_props_2024.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_ballot_props(2024)

    assert result.is_a?(Array)
    assert_equal 3, result.length

    prop_a = result.find { |p| p[:letter] == "A" }
    assert_not_nil prop_a
    assert_equal "Affordable Housing Bonds", prop_a[:title]
    assert_equal "Bond", prop_a[:kind]
    assert_equal "Supervisors", prop_a[:placed_by]
    assert_equal true, prop_a[:passed]

    # Comma-formatted string → integer
    assert_equal 158391, prop_a[:yes_votes]
    assert_equal 66630, prop_a[:no_votes]

    # Decimal fraction → percentage
    assert_in_delta 70.4, prop_a[:yes_pct], 0.1
    assert_in_delta 29.6, prop_a[:no_pct], 0.1

    # Date parsing
    assert_equal Date.new(2024, 3, 5), prop_a[:date]

    # Threshold (human-readable string, kept as-is)
    assert_equal "66 2/3%", prop_a[:threshold]

    # Nested pamphlet URL
    assert prop_a[:pamphlet_url].include?("sfpl.org")
  end

  test "Prop B has pass_fail P and correct threshold" do
    fixture = load_election_fixture("sf_elections/ballot_props_2024.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_ballot_props(2024)
    prop_b = result.find { |p| p[:letter] == "B" }

    assert_equal true, prop_b[:passed]
    assert_equal "50%+1", prop_b[:threshold]
    assert_equal "Charter Amendment", prop_b[:kind]
  end

  test "returns empty array for SODA error response" do
    fixture = load_election_fixture("sf_elections/error_response.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_ballot_props(2024)
    assert_equal [], result
  end

  test "returns empty array on network error" do
    @service.stubs(:http_get).raises(Net::ReadTimeout)

    result = @service.fetch_ballot_props(2024)
    assert_equal [], result
  end

  test "raises ArgumentError when year is nil" do
    assert_raises(ArgumentError) { @service.fetch_ballot_props(nil) }
  end

  test "raises ArgumentError for non-4-digit year" do
    assert_raises(ArgumentError) { @service.fetch_ballot_props("20") }
    assert_raises(ArgumentError) { @service.fetch_ballot_props("abcd") }
    assert_raises(ArgumentError) { @service.fetch_ballot_props("2024'; DROP TABLE") }
  end

  test "accepts integer year" do
    @service.stubs(:http_get).returns([])
    result = @service.fetch_ballot_props(2024)
    assert_equal [], result
  end

  # ── fetch_campaign_finance ──

  test "raises ArgumentError when candidate or year is nil" do
    assert_raises(ArgumentError) { @service.fetch_campaign_finance(nil, 2024) }
    assert_raises(ArgumentError) { @service.fetch_campaign_finance("Lurie", nil) }
  end

  test "sanitizes candidate name — strips injection chars" do
    @service.stubs(:http_get).returns([])
    # Should not raise — dangerous chars are stripped, not rejected
    result = @service.fetch_campaign_finance("'; DROP TABLE --", 2024)
    assert_equal [], result
  end

  test "preserves normal candidate names with apostrophes" do
    @service.stubs(:http_get).with do |_url, params:|
      params["$where"].include?("O'Brien")
    end.returns([])

    result = @service.fetch_campaign_finance("John O'Brien", 2024)
    assert_equal [], result
  end

  test "returns empty array on network error for campaign finance" do
    @service.stubs(:http_get).raises(SocketError)

    result = @service.fetch_campaign_finance("Lurie", 2024)
    assert_equal [], result
  end
end
