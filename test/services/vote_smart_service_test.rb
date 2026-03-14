require "test_helper"

class VoteSmartServiceTest < ActiveSupport::TestCase
  include ApiFixtureHelpers

  setup do
    Rails.application.credentials.stubs(:dig).with(:vote_smart, :email).returns("test@example.com")
    Rails.application.credentials.stubs(:dig).with(:vote_smart, :password).returns("test_pass")
    Rails.application.credentials.stubs(:dig).with(:vote_smart, :api_key).returns("test_key")
    @service = VoteSmartService.new
    @service.stubs(:ensure_token!)
  end

  # ── fetch_candidate_bio ──

  test "parses candidate bio into structured hash" do
    fixture = load_election_fixture("vote_smart/candidate_bio_15723.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_candidate_bio(15723)

    assert_not_nil result
    assert_equal "Gavin C. Newsom", result[:name]
    assert_equal "https://static.votesmart.org/canphoto/15723.jpg", result[:photo_url]
    assert_equal "Sacramento", result[:home_city]
    assert_equal "CA", result[:home_state]
    assert_equal "Male", result[:gender]
    assert result[:education].is_a?(Array)
    assert result[:education].first.include?("Santa Clara University")
    assert result[:political].is_a?(Array)
    assert result[:political].any? { |p| p.include?("Governor") }
  end

  test "returns nil for error response" do
    fixture = load_election_fixture("vote_smart/error_response.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_candidate_bio(99999)
    assert_nil result
  end

  test "raises VoteSmartError when http_get raises network error" do
    @service.stubs(:http_get).raises(Net::ReadTimeout)

    assert_raises(VoteSmartService::VoteSmartError) do
      @service.fetch_candidate_bio(15723)
    end
  end

  test "returns nil when response has no bio key" do
    @service.stubs(:http_get).returns({})

    result = @service.fetch_candidate_bio(15723)
    assert_nil result
  end

  # ── fetch_candidate_ratings ──

  test "parses interest group ratings" do
    fixture = load_election_fixture("vote_smart/candidate_ratings_15723.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_candidate_ratings(15723)

    assert result.is_a?(Array)
    assert_equal 4, result.length

    sierra_club = result.find { |r| r[:sig_name] == "Sierra Club" }
    assert_not_nil sierra_club
    assert_equal 92, sierra_club[:rating]
    assert_equal "2023", sierra_club[:timespan]
    assert_equal "Environment", sierra_club[:category]

    nra = result.find { |r| r[:sig_name] == "National Rifle Association" }
    assert_not_nil nra
    assert_equal 7, nra[:rating]
    assert_equal "Gun Rights", nra[:category]
  end

  test "returns empty array for rating error response" do
    fixture = load_election_fixture("vote_smart/error_response.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.fetch_candidate_ratings(99999)
    assert_equal [], result
  end

  # ── search_candidates ──

  test "parses candidate search results" do
    fixture = load_election_fixture("vote_smart/candidates_by_office_ca_2024.json")
    @service.stubs(:http_get).returns(fixture)

    result = @service.search_candidates(office_id: 3, state_id: "CA", year: 2022)

    assert result.is_a?(Array)
    assert_equal 2, result.length

    newsom = result.find { |c| c[:name].include?("Newsom") }
    assert_not_nil newsom
    assert_equal 15723, newsom[:candidate_id]
    assert_equal "Democratic", newsom[:party]
    assert_equal "Governor", newsom[:office]
  end

  # ── configured? ──

  test "configured? returns true with api key" do
    assert @service.configured?
  end

  test "configured? returns false without api key" do
    Rails.application.credentials.stubs(:dig).with(:vote_smart, :email).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:vote_smart, :password).returns(nil)
    Rails.application.credentials.stubs(:dig).with(:vote_smart, :api_key).returns(nil)
    service = VoteSmartService.new
    refute service.configured?
  end
end
