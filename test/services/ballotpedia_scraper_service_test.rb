require "test_helper"

class BallotpediaScraperServiceTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @import = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/City_elections_in_San_Francisco"]
    )
    @service = BallotpediaScraperService.new(verbose: false)

    # Stub FirecrawlService
    FirecrawlService.stubs(:scrape).returns({
      content: sample_markdown,
      title: "City elections in San Francisco, California (2026)",
      url: "https://ballotpedia.org/City_elections_in_San_Francisco"
    })

    # Stub AnthropicAdapter to return extracted data via tool_use
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_two_races)
  end

  # ── Happy path ──

  test "imports races and candidates from a single URL" do
    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal 1, @import.results.size

    result = @import.results.first
    assert_equal "complete", result["status"]
    assert_equal 2, result["races"].size
    assert_equal 5, result["races"].sum { |r| r["candidates_imported"] }
    assert @import.races_created >= 2
    assert @import.candidates_created >= 5
    assert @import.duration_ms.present?
  end

  # ── Office miss ──

  test "skips race with unknown office and continues" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_bad_office)

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status

    result = @import.results.first
    assert_equal "complete", result["status"]
    # One race should succeed, one should fail
    assert_equal 1, result["races"].size
    assert result["errors"].any? { |e| e.include?("Office not found") }
  end

  # ── Firecrawl failure ──

  test "marks URL as failed when scrape errors and continues" do
    @import.update!(urls: [
      "https://ballotpedia.org/bad_page",
      "https://ballotpedia.org/City_elections_in_San_Francisco"
    ])

    # First URL fails, second succeeds
    FirecrawlService.stubs(:scrape)
      .with("https://ballotpedia.org/bad_page")
      .raises(FirecrawlService::Error, "Page not found")
    FirecrawlService.stubs(:scrape)
      .with("https://ballotpedia.org/City_elections_in_San_Francisco")
      .returns({ content: sample_markdown, title: "City elections", url: "https://ballotpedia.org/City_elections_in_San_Francisco" })

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal 2, @import.results.size

    assert_equal "failed", @import.results[0]["status"]
    assert_match(/Page not found/, @import.results[0]["error"])

    assert_equal "complete", @import.results[1]["status"]
  end

  # ── Multi-election page ──

  test "handles page with races from multiple dates as separate elections" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_multi_election)

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status

    result = @import.results.first
    assert_equal 2, result["elections"].size, "Expected 2 elections (one per date)"
  end

  test "sets race_type based on extracted election type" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_multi_election)

    @service.process_import!(@import)

    # The June race is "special", the November race is "general"
    june_election = Election.find_by("date = ?", "2026-06-02")
    nov_election = Election.find_by("date = ?", "2026-11-03")

    june_race = june_election.races.first
    nov_race = nov_election.races.first

    assert_equal "special", june_race.race_type
    assert_equal "general", nov_race.race_type
  end

  # ── Idempotency ──

  test "does not create duplicate races or candidates on re-import" do
    @service.process_import!(@import)

    races_before = Race.count
    candidates_before = Candidacy.count

    # Create new import with same URL
    import2 = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/City_elections_in_San_Francisco"]
    )
    @service.process_import!(import2)

    assert_equal races_before, Race.count
    assert_equal candidates_before, Candidacy.count
  end

  # ── State transitions ──

  test "per-URL Haiku errors are captured in results without failing import" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API exploded")

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal 1, @import.results.size
    assert_equal "failed", @import.results.first["status"]
    assert_match(/API exploded/, @import.results.first["error"])
  end

  test "build_office_context queries offices from DB" do
    context = @service.send(:build_office_context)
    assert_match(/Board of Supervisors/, context)
    assert_match(/ca_sf/, context)
  end

  private

  def sample_markdown
    <<~MD
      # City elections in San Francisco, California (2026)

      ## Board of Supervisors District 2
      The following candidates are running:
      - Stephen Sherrill (Nonpartisan) - Incumbent
      - Jane Doe (Nonpartisan)
      - Bob Smith (Nonpartisan)

      ## Board of Supervisors District 4
      The following candidates are running:
      - Alice Johnson (Nonpartisan) - Incumbent
      - Charlie Brown (Nonpartisan)
    MD
  end

  def haiku_response_two_races
    {
      content: "",
      tool_use: [{
        id: "toolu_123",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 2,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Stephen Sherrill", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false },
                { "name" => "Jane Doe", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false },
                { "name" => "Bob Smith", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            },
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 4,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Alice Johnson", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false },
                { "name" => "Charlie Brown", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_with_bad_office
    {
      content: "",
      tool_use: [{
        id: "toolu_456",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 2,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Stephen Sherrill", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false }
              ]
            },
            {
              "office_title" => "Superior Court Judge",
              "jurisdiction_code" => "ca_sf",
              "district_number" => nil,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Judge Jones", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_multi_election
    {
      content: "",
      tool_use: [{
        id: "toolu_789",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 2,
              "election_date" => "2026-06-02",
              "election_type" => "special",
              "candidates" => [
                { "name" => "Stephen Sherrill", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false }
              ]
            },
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 4,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Alice Johnson", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false }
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
