require "test_helper"

# End-to-end pipeline integration test.
#
# Validates that BallotpediaScraperService.process_url produces CLEAN output
# across three realistic scenarios:
#   1. SF 2026 general — correct place:san_francisco OCD IDs
#   2. San Mateo County 2026 — county offices get county:san_mateo (not state:ca)
#   3. Riverside 2015 historical page — zero races imported (year filter)
#
# This is the one test that proves the full pipeline produces clean data.
# Stubs FirecrawlService and AnthropicAdapter with canned responses so the
# test is fast and deterministic.
class BallotpediaDiscoveryPipelineTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @scraper = BallotpediaScraperService.new(verbose: false)
    # Use a date that isn't in any race fixtures so we see real NEW imports,
    # not re-imports matching existing fixture races.
    @test_date = "#{Date.current.year + 1}-06-02"
    @test_date_obj = Date.parse(@test_date)
  end

  # ── Scenario 1: SF 2026 general election ──

  test "SF 2026 general produces clean place:san_francisco races" do
    source_url = "https://ballotpedia.org/City_elections_in_San_Francisco,_California_(2026)"
    stub_firecrawl(source_url, "SF 2026 content")
    stub_haiku(sf_2026_general_response)

    initial_race_ids = Race.pluck(:id)
    import = BallotpediaImport.create!(user: @admin, urls: [source_url])
    @scraper.process_import!(import)

    # Assert: clean races, correct OCD IDs, no contamination patterns.
    # Only new races created during this test — excludes fixture races.
    races = Race.where.not(id: initial_race_ids).order(:id).to_a

    assert_equal 2, races.size, "Expected 2 SF races (Mayor, BOS District 3)"

    mayor = races.find { |r| r.name == "Mayor" }
    assert mayor, "Mayor race should exist with clean name"
    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", mayor.ocd_id
    assert_equal "San Francisco", mayor.jurisdiction

    bos = races.find { |r| r.name == "Board of Supervisors District 3" }
    assert bos, "BOS District 3 race should exist"
    assert_equal "ocd-division/country:us/state:ca/county:san_francisco/council_district:3", bos.ocd_id

    # No contamination patterns anywhere in pending data
    assert_no_contamination_patterns(races)
  end

  # ── Scenario 2: San Mateo County 2026 ──

  test "San Mateo County 2026 produces county:san_mateo OCD IDs not state:ca" do
    source_url = "https://ballotpedia.org/San_Mateo_County,_California,_elections,_2026"
    stub_firecrawl(source_url, "San Mateo County 2026 content")
    stub_haiku(san_mateo_county_2026_response)

    initial_race_ids = Race.pluck(:id)
    import = BallotpediaImport.create!(user: @admin, urls: [source_url])
    @scraper.process_import!(import)

    races = Race.where.not(id: initial_race_ids).order(:id).to_a
    assert_equal 2, races.size, "Expected 2 San Mateo County races"

    # CRITICAL: county offices must have county:san_mateo OCD, not state:ca
    races.each do |race|
      assert_includes race.ocd_id, "county:san_mateo",
        "Race '#{race.name}' should have county:san_mateo OCD, got: #{race.ocd_id}"
      refute_equal "ocd-division/country:us/state:ca", race.ocd_id,
        "Race '#{race.name}' must not collapse to state-level OCD"
    end

    assert_no_contamination_patterns(races)
  end

  # ── Scenario 3: Historical 2015 page (should produce zero races) ──

  test "Riverside 2015 historical page produces zero races via year filter" do
    source_url = "https://ballotpedia.org/Riverside,_California,_municipal_elections_(2015)"
    stub_firecrawl(source_url, "Riverside 2015 historical content")
    stub_haiku(riverside_2015_response)

    race_count_before = Race.count
    election_count_before = Election.count

    import = BallotpediaImport.create!(user: @admin, urls: [source_url])
    @scraper.process_import!(import)

    # Year filter in import_election returns nil, so import_extracted's
    # `next unless election` skips the race entirely. No Election, no Race created.
    assert_equal race_count_before, Race.count, "Historical page should not create any races"
    assert_equal election_count_before, Election.count, "Historical page should not create any elections"
  end

  # ── Integration smoke: all three scenarios together ──

  test "all three fixtures together produce only 2026 data with no contamination" do
    urls = [
      "https://ballotpedia.org/City_elections_in_San_Francisco,_California_(2026)",
      "https://ballotpedia.org/San_Mateo_County,_California,_elections,_2026",
      "https://ballotpedia.org/Riverside,_California,_municipal_elections_(2015)"
    ]

    # Firecrawl stub returns different content per URL
    FirecrawlService.stubs(:scrape).returns(
      { content: "SF content", title: "SF", url: urls[0] },
      { content: "San Mateo County content", title: "San Mateo", url: urls[1] },
      { content: "Riverside 2015 content", title: "Riverside 2015", url: urls[2] }
    )

    # Haiku returns different responses per invocation
    AnthropicAdapter.any_instance.stubs(:chat).returns(
      sf_2026_general_response,
      san_mateo_county_2026_response,
      riverside_2015_response
    )

    initial_race_ids = Race.pluck(:id)
    initial_election_ids = Election.pluck(:id)
    import = BallotpediaImport.create!(user: @admin, urls: urls)
    @scraper.process_import!(import)

    races = Race.where.not(id: initial_race_ids).order(:id).to_a
    # SF (2) + San Mateo (2) + Riverside 2015 (0) = 4 total
    assert_equal 4, races.size

    # No contamination anywhere
    assert_no_contamination_patterns(races)

    # No NEW elections outside current window (fixture elections from other years excluded)
    new_elections = Election.where.not(id: initial_election_ids)
    bad_new = new_elections.where("EXTRACT(YEAR FROM date) NOT BETWEEN ? AND ?",
                                  Date.current.year, Date.current.year + 1)
    assert_equal 0, bad_new.count, "No newly created elections should be out-of-window"
  end

  private

  def stub_firecrawl(url, content)
    FirecrawlService.stubs(:scrape).returns({
      content: content,
      title: url.split("/").last,
      url: url
    })
  end

  def stub_haiku(response)
    AnthropicAdapter.any_instance.stubs(:chat).returns(response)
  end

  def assert_no_contamination_patterns(races)
    races.each do |race|
      refute race.name.match?(/\(ca[_)]/), "Race name contains raw jurisdiction code: #{race.name.inspect}"
      refute race.name.include?("<UNKNOWN>"), "Race name contains <UNKNOWN>: #{race.name.inspect}"
      refute race.name.match?(/District \d+ District \d+/), "Race name doubles district: #{race.name.inspect}"
      refute_includes ["Sj", "Oak", "Lb"], race.jurisdiction, "Race jurisdiction is abbreviated: #{race.jurisdiction.inspect}"
    end
  end

  def sf_2026_general_response
    {
      content: "",
      tool_use: [{
        id: "toolu_sf",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Mayor",
              "jurisdiction_code" => "ca_sf",
              "district_number" => nil,
              "election_date" => @test_date,
              "election_type" => "general",
              "candidates" => [
                { "name" => "Jane Doe", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            },
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 3,
              "election_date" => @test_date,
              "election_type" => "general",
              "candidates" => [
                { "name" => "Bob Smith", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def san_mateo_county_2026_response
    {
      content: "",
      tool_use: [{
        id: "toolu_smc",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Superintendent of Schools",
              "jurisdiction_code" => "ca_san_mateo",
              "district_number" => nil,
              "election_date" => @test_date,
              "election_type" => "general",
              "candidates" => [
                { "name" => "Carol Supt", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            },
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_san_mateo",
              "district_number" => 2,
              "election_date" => @test_date,
              "election_type" => "general",
              "candidates" => [
                { "name" => "Dave BOS", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def riverside_2015_response
    {
      content: "",
      tool_use: [{
        id: "toolu_riv",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Mayor",
              "jurisdiction_code" => "ca_riverside",
              "district_number" => nil,
              "election_date" => "2015-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Historical Candidate", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end
end
