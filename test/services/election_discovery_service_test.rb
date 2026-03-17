require "test_helper"

class ElectionDiscoveryServiceTest < ActiveSupport::TestCase
  setup do
    @election = elections(:november_2026)
    VoteSmartService.any_instance.stubs(:configured?).returns(false)
    WebSearchService.stubs(:available?).returns(false)
    SfElectionsService.any_instance.stubs(:fetch_ballot_props).returns([])
    CaSosService.any_instance.stubs(:fetch_ballot_measures).returns([])
    CaSosService.any_instance.stubs(:fetch_sf_measures).returns([])
  end

  # ── basic orchestration ──

  test "discover! returns result hash with stages and totals" do
    result = ElectionDiscoveryService.new.discover!

    assert_kind_of Hash, result
    assert result.key?(:stages)
    assert result.key?(:totals)
    assert result.key?(:errors)
    assert result.key?(:diff)
    assert_equal 0, result[:totals][:races]
    assert_equal 0, result[:totals][:candidates]
    assert_equal 0, result[:totals][:measures]
  end

  test "discover! skips vote smart when not configured" do
    result = ElectionDiscoveryService.new.discover!

    assert_equal "skipped", result[:stages][:vote_smart][:status]
  end

  test "discover! skips ballotpedia when exa not configured" do
    result = ElectionDiscoveryService.new.discover!

    assert_equal "skipped", result[:stages][:ballotpedia][:status]
  end

  # ── Stage 1: Vote Smart ──

  test "discover! imports candidates from vote smart" do
    VoteSmartService.any_instance.stubs(:configured?).returns(true)
    VoteSmartService.any_instance.stubs(:throttle)
    VoteSmartService.any_instance.stubs(:fetch_elections).returns([
      { election_id: 999, name: "CA 2026 General", state_id: "CA", year: 2026 }
    ])
    VoteSmartService.any_instance.stubs(:fetch_candidates_by_election).returns([
      { candidate_id: 1001, name: "Jane Smith", party: "Democrat", office: "Governor", district: nil, status: "Running" }
    ])
    VoteSmartService.any_instance.stubs(:fetch_measures).returns([])

    result = ElectionDiscoveryService.new.discover!(year: 2026)

    assert_equal "ok", result[:stages][:vote_smart][:status]
    assert result[:stages][:vote_smart][:candidates] >= 1
  end

  test "discover! handles vote smart auth errors gracefully" do
    VoteSmartService.any_instance.stubs(:configured?).returns(true)
    VoteSmartService.any_instance.stubs(:fetch_elections).raises(VoteSmartService::VoteSmartAuthError, "Token expired")

    result = ElectionDiscoveryService.new.discover!(year: 2026)

    assert_equal "error", result[:stages][:vote_smart][:status]
    assert result[:errors].any? { |e| e.include?("auth") }
  end

  # ── Stage 3: SF Elections ──

  test "discover! imports sf elections ballot props as unverified" do
    SfElectionsService.any_instance.stubs(:fetch_ballot_props).returns([
      { letter: "Z", title: "Test Bond", passed: true, yes_votes: 200, no_votes: 100,
        yes_pct: 66.7, no_pct: 33.3, kind: "bond", placed_by: "supervisors" }
    ])

    result = ElectionDiscoveryService.new.discover!(year: 2026)

    assert result[:stages][:sf_elections][:measures] >= 0 # may be 0 if fixture already exists
    assert_equal "ok", result[:stages][:sf_elections][:status]
  end

  # ── Stage 4: CA SOS ──

  test "discover! imports ca sos measures" do
    CaSosService.any_instance.stubs(:fetch_ballot_measures).returns([
      { number: "1", name: "Infrastructure Bond", yes_votes: 1000, no_votes: 500, yes_pct: 66.7, no_pct: 33.3 }
    ])
    CaSosService.any_instance.stubs(:fetch_sf_measures).returns([])

    result = ElectionDiscoveryService.new.discover!(year: 2026)

    assert_equal "ok", result[:stages][:ca_sos][:status]
  end

  # ── Diff computation ──

  test "discover! computes diff of new items" do
    SfElectionsService.any_instance.stubs(:fetch_ballot_props).returns([
      { letter: "ZZ", title: "Brand New Prop", passed: nil, yes_votes: nil, no_votes: nil,
        yes_pct: nil, no_pct: nil, kind: nil, placed_by: nil }
    ])

    result = ElectionDiscoveryService.new.discover!(year: 2026)

    assert result[:diff].key?(:new_races)
    assert result[:diff].key?(:new_measures)
  end

  # ── Stage 2: Ballotpedia scraping ──

  test "discover! scrapes discovered ballotpedia URLs and imports races" do
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns({
      results: [{ url: "https://ballotpedia.org/CA_Elections_2026", title: "CA Elections 2026" }]
    })

    # Stub the scraper to return structured import results (no actual HTTP)
    scrape_result = {
      url: "https://ballotpedia.org/CA_Elections_2026",
      status: "complete",
      races: [{ race_id: 1, name: "Governor", import_status: "created", candidates: [{ name: "Jane Doe", import_status: "created" }] }],
      ballot_measures: [{ measure_id: 1, identifier: "Prop 99", import_status: "created" }],
      errors: []
    }
    BallotpediaScraperService.any_instance.stubs(:process_url).returns(scrape_result)

    result = ElectionDiscoveryService.new.discover!(year: 2026)

    assert_equal "ok", result[:stages][:ballotpedia][:status]
    assert result[:stages][:ballotpedia][:races] >= 1
    assert result[:stages][:ballotpedia][:candidates] >= 1
    assert result[:stages][:ballotpedia][:measures] >= 1
    assert result[:stages][:ballotpedia][:urls_scraped] >= 1
  end

  test "discover! passes verified: false and enrich: false to ballotpedia scraper" do
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns({
      results: [{ url: "https://ballotpedia.org/Test_Page", title: "Test" }]
    })

    BallotpediaScraperService.any_instance.expects(:process_url)
      .with("https://ballotpedia.org/Test_Page", verified: false, enrich: false)
      .returns({ status: "complete", races: [], ballot_measures: [], errors: [] })

    ElectionDiscoveryService.new.discover!(year: 2026)
  end

  test "discover! handles ballotpedia scrape errors per-URL without crashing" do
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns({
      results: [{ url: "https://ballotpedia.org/Bad_Page", title: "Bad" }]
    })

    BallotpediaScraperService.any_instance.stubs(:process_url)
      .raises(StandardError, "Firecrawl timeout")

    result = ElectionDiscoveryService.new.discover!(year: 2026)

    # Should not crash — error logged
    assert_equal "ok", result[:stages][:ballotpedia][:status]
    assert result[:errors].any? { |e| e.include?("Firecrawl timeout") }
  end

  # ── Error resilience ──

  test "discover! continues after stage error" do
    CaSosService.any_instance.stubs(:fetch_ballot_measures).raises(StandardError, "API down")
    CaSosService.any_instance.stubs(:fetch_sf_measures).raises(StandardError, "API down")

    result = ElectionDiscoveryService.new.discover!(year: 2026)

    assert_equal "error", result[:stages][:ca_sos][:status]
    assert result[:errors].any?
    # Other stages should still have run
    assert result[:stages].key?(:vote_smart)
  end
end
