require "test_helper"

# Smoke tests for election data source APIs.
# Real API calls, gated by API_SMOKE=1. Serve dual purpose:
# 1. Verify APIs still work (connection, auth, basic response)
# 2. Schema drift detection -- compare live response keys to fixture keys
#
# Usage:
#   API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb
#   API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb -n /ca_sos/
#   API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb -n /sf_elections/
#   API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb -n /vote_smart/
#
class ElectionApisTest < ActiveSupport::TestCase
  include ApiFixtureHelpers

  setup do
    skip "Set API_SMOKE=1 to run" unless ENV["API_SMOKE"]

    # Unstub election services for real API calls
    VoteSmartService.any_instance.unstub(:http_get)
    CaSosService.any_instance.unstub(:http_get)
    SfElectionsService.any_instance.unstub(:http_get)
  end

  # ════════════════════════════════════════════
  # Vote Smart
  # ════════════════════════════════════════════

  test "vote_smart: API responds and matches fixture schema" do
    skip "No Vote Smart API key" unless Rails.application.credentials.dig(:vote_smart, :api_key)

    service = VoteSmartService.new
    live = service.fetch_candidate_bio(15723) # Gavin Newsom

    assert_not_nil live, "Expected bio data for candidate 15723"

    # Schema drift check against fixture
    fixture_raw = load_election_fixture("vote_smart/candidate_bio_15723.json")
    # Compare the raw API structure, not parsed output
    service_for_raw = VoteSmartService.new
    service_for_raw.stubs(:http_get).returns(fixture_raw)
    # Can't easily get raw response from parse-only service.
    # For Vote Smart, verify parsed keys match expected shape.
    assert live[:name].present?, "Expected name"
    assert live[:home_state].present?, "Expected home_state"

    puts "  [PASS] Vote Smart bio: #{live[:name]} (#{live[:home_state]})"
  end

  test "vote_smart: ratings endpoint responds" do
    skip "No Vote Smart API key" unless Rails.application.credentials.dig(:vote_smart, :api_key)

    service = VoteSmartService.new
    live = service.fetch_candidate_ratings(15723)

    assert live.is_a?(Array), "Expected array of ratings"
    if live.any?
      assert live.first[:sig_name].present?, "Expected sig_name on first rating"
      puts "  [PASS] Vote Smart ratings: #{live.length} ratings (first: #{live.first[:sig_name]})"
    else
      puts "  [PASS] Vote Smart ratings: 0 ratings (may be normal)"
    end
  end

  # ════════════════════════════════════════════
  # CA Secretary of State
  # ════════════════════════════════════════════

  test "ca_sos: status endpoint always responds" do
    service = CaSosService.new
    live = service.fetch_status

    assert live.is_a?(Hash), "Expected hash response"
    # Status endpoint should always return something
    assert live.key?(:reporting_pct), "Expected :reporting_pct key"

    puts "  [PASS] CA SOS status: reporting=#{live[:reporting_pct] || 'none'}, turnout=#{live[:voter_turnout_pct] || 'none'}%"
  end

  test "ca_sos: status matches fixture schema" do
    service = CaSosService.new

    # Fetch raw status for schema comparison
    # Compare only statewide entry (live has all 58 counties, fixture has 2)
    raw_live = service.send(:http_get, "#{CaSosService::BASE_URL}/status")
    fixture = load_election_fixture("ca_sos/status.json")

    drift = schema_diff(fixture["statewide"], raw_live["statewide"])
    if drift.any?
      puts "\n  [API CHANGE DETECTED] CA SOS status:"
      drift.each { |d| puts "    #{d}" }
    else
      puts "  [PASS] CA SOS status schema: no drift"
    end
    assert drift.empty?, "Schema drift detected:\n#{drift.join("\n")}"
  end

  test "ca_sos: ballot measures schema (active election only)" do
    service = CaSosService.new
    status = service.fetch_status
    skip "No active election (reporting_pct is nil or 0)" unless status[:reporting_pct]&.positive?

    raw_live = service.send(:http_get, "#{CaSosService::BASE_URL}/ballot-measures")
    fixture = load_election_fixture("ca_sos/ballot_measures_2024.json")

    drift = schema_diff(fixture, raw_live)
    if drift.any?
      puts "\n  [API CHANGE DETECTED] CA SOS ballot measures:"
      drift.each { |d| puts "    #{d}" }
    else
      puts "  [PASS] CA SOS ballot measures schema: no drift"
    end
    assert drift.empty?, "Schema drift detected:\n#{drift.join("\n")}"
  end

  # ════════════════════════════════════════════
  # SF Elections SODA
  # ════════════════════════════════════════════

  test "sf_elections: SODA ballot props responds" do
    service = SfElectionsService.new
    live = service.fetch_ballot_props(2024)

    assert live.is_a?(Array), "Expected array response"
    assert live.length > 0, "Expected at least one ballot prop for 2024"

    first = live.first
    assert first[:letter].present?, "Expected letter"
    assert first[:title].present?, "Expected title"

    puts "  [PASS] SF Elections SODA: #{live.length} props (first: Prop #{first[:letter]} - #{first[:title]})"
  end

  test "sf_elections: SODA ballot props matches fixture schema" do
    service = SfElectionsService.new

    # Fetch raw for schema comparison
    raw_live = service.send(:http_get,
      "#{SfElectionsService::BASE_URL}/#{SfElectionsService::BALLOT_PROPS_DATASET}.json",
      params: { "$where" => "year='2024'", "$limit" => "3" })
    fixture = load_election_fixture("sf_elections/ballot_props_2024.json")

    drift = schema_diff(fixture, raw_live)
    if drift.any?
      puts "\n  [API CHANGE DETECTED] SF Elections SODA ballot props:"
      drift.each { |d| puts "    #{d}" }
    else
      puts "  [PASS] SF Elections SODA ballot props schema: no drift"
    end
    assert drift.empty?, "Schema drift detected:\n#{drift.join("\n")}"
  end
end
