require "test_helper"

class ElectionsControllerTest < ActionDispatch::IntegrationTest
  # Uses november_2026 fixture as upcoming election (future date)
  # Uses november_2024 fixture as past election (has rich endorsement data)

  # ── Index (Landing Page) ──

  test "index shows upcoming election with races and endorsements" do
    get elections_path
    assert_response :success
    assert_select "h2", /November 2026 General Election/i
    # Shows Your Ballot section with races
    assert_match "Your Ballot", response.body
    assert_match "Mayor", response.body
    # Shows endorsed candidate
    assert_match "Daniel Lurie", response.body
    # Shows ballot measure with position
    assert_match "Prop A", response.body
  end

  test "index shows no_upcoming when no future elections" do
    Election.where("date >= ?", Date.current).update_all(date: 1.year.ago)
    get elections_path
    assert_response :success
    assert_match "No Upcoming Elections", response.body
  end

  test "index shows key dates" do
    get elections_path
    assert_response :success
    assert_match "Key Dates", response.body
    assert_match "Election Day", response.body
  end

  test "index shows All Endorsements section" do
    get elections_path
    assert_response :success
    assert_match "All Endorsements", response.body
  end

  # ── Show Race ──

  test "show_race displays race with candidates" do
    race = races(:sf_mayor_2026)
    get election_race_path(race)
    assert_response :success
    assert_match "Mayor", response.body
    assert_match "Daniel Lurie", response.body
  end

  test "show_race shows endorsement banner" do
    race = races(:sf_mayor_2026)
    get election_race_path(race)
    assert_response :success
    assert_match "Garry's List Endorses", response.body.force_encoding("UTF-8")
    assert_match "Daniel Lurie", response.body
  end

  test "show_race returns 404 for nonexistent race" do
    get election_race_path(id: 999999)
    assert_response :not_found
  end

  # ── Ballot Redirect ──

  test "ballot redirects to elections index" do
    get "/elections/ballot"
    assert_response :moved_permanently
    assert_redirected_to "/elections"
  end

  # ── Redirects from old URLs ──

  test "old races URL redirects to offices" do
    get "/elections/races"
    assert_response :moved_permanently
    assert_redirected_to offices_path
  end

  test "old candidate URL redirects to new candidates path" do
    get "/elections/candidates/daniel-lurie"
    assert_response :moved_permanently
    assert_redirected_to candidate_path("daniel-lurie")
  end

  test "old measures URL redirects to ballots" do
    get "/elections/measures"
    assert_response :moved_permanently
    assert_redirected_to ballots_path
  end

  # ── All remaining pages accessible without auth ──

  test "election pages are publicly accessible" do
    race = races(:sf_mayor_2026)
    [
      elections_path,
      election_race_path(race),
    ].each do |path|
      get path
      assert_response :success, "Expected 200 for #{path}, got #{response.status}"
    end
  end
end
