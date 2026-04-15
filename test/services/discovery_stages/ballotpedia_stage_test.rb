require "test_helper"

class DiscoveryStages::BallotpediaStageTest < ActiveSupport::TestCase
  # ── URL year window filtering ──
  #
  # Rejects URLs referencing election years outside [current_year, current_year+1].
  # Rolls automatically on New Year — no code change needed at year transition.

  test "url_in_window? rejects 2024 URLs" do
    [
      "https://ballotpedia.org/San_Francisco_elections_2024",
      "https://ballotpedia.org/California_elections,_2024",
      "https://ballotpedia.org/Candidate_Name,_2024"
    ].each do |url|
      refute DiscoveryStages::BallotpediaStage.url_in_window?(url), "Expected #{url} to be rejected as historical"
    end
  end

  test "url_in_window? rejects 2025 URLs" do
    [
      "https://ballotpedia.org/Los_Angeles_County,_California,_elections,_2025",
      "https://ballotpedia.org/San_Jose_City_Council_2025"
    ].each do |url|
      refute DiscoveryStages::BallotpediaStage.url_in_window?(url), "Expected #{url} to be rejected"
    end
  end

  test "url_in_window? rejects premature years" do
    # Any year beyond current_year + 1 should be rejected. Use +3 so the test
    # doesn't break on New Year's day when current_year + 1 becomes valid.
    future = Date.current.year + 3
    refute DiscoveryStages::BallotpediaStage.url_in_window?("https://ballotpedia.org/California_elections,_#{future}")
  end

  test "url_in_window? accepts current year URLs" do
    current = Date.current.year
    [
      "https://ballotpedia.org/San_Francisco_elections_#{current}",
      "https://ballotpedia.org/California_elections,_#{current}",
      "https://ballotpedia.org/City_elections_in_San_Jose,_California_(#{current})"
    ].each do |url|
      assert DiscoveryStages::BallotpediaStage.url_in_window?(url), "Expected #{url} to be accepted"
    end
  end

  test "url_in_window? accepts next year URLs" do
    next_year = Date.current.year + 1
    assert DiscoveryStages::BallotpediaStage.url_in_window?("https://ballotpedia.org/Texas_special_elections_#{next_year}")
  end

  test "url_in_window? accepts URLs without any 4-digit year" do
    # URLs without an embedded year shouldn't be rejected — they might still be
    # valid (e.g., candidate pages or office references).
    [
      "https://ballotpedia.org/District_11",
      "https://ballotpedia.org/Mayor_of_Oakland"
    ].each do |url|
      assert DiscoveryStages::BallotpediaStage.url_in_window?(url), "Expected #{url} to be accepted (no year)"
    end
  end

  test "url_in_window? does not false-match on 5+ digit numbers" do
    # "Proposition_20241" contains "2024" but as a prefix of "20241" — the negative
    # lookahead `(?!\d)` should prevent a false match.
    assert DiscoveryStages::BallotpediaStage.url_in_window?("https://ballotpedia.org/Proposition_20241")
  end

  test "allowed_years rolls with Date.current.year" do
    expected = [Date.current.year, Date.current.year + 1]
    assert_equal expected, DiscoveryStages::BallotpediaStage.allowed_years
  end
end
